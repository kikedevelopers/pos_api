import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { WhatsappConfig } from '@/config/whatsapp.config';
import { SalesAgentAccessService } from '@/modules/sales-agent-access/sales-agent-access.service';
import { todayUtcDate } from '@/modules/reports/internal/range';

import { formatOrderForOwner } from '../../internal/order-format';
import { SellerSessionStore } from '../../internal/session-store';
import type { ClosedOrder } from '../../internal/types';
import { AUDIO_NOT_UNDERSTOOD_REPLY, SalesAgentService } from '../../seller-agent.service';
import { FollowUpService } from '../../follow-up.service';
import { VOICE_NOTE_PLACEHOLDER } from '../../internal/voice-note';
import { WhatsappOutboundService } from './whatsapp-outbound.service';
import { resolveWhatsappToken } from './whatsapp-token';
import { WhatsappWindowService } from './whatsapp-window.service';
import { SalesBotConfigService } from '../../sales-bot-config.service';
import { SalesBotTakeoverService } from '../../sales-bot-takeover.service';
import { AgentChatLogService, type RecordedChatMessage } from '../../agent-chat-log.service';
import { WhatsappClient } from './whatsapp.client';
import type { WhatsappEcho, WhatsappIncomingMessage } from './whatsapp-webhook.parser';
import { phoneOrNull } from './whatsapp-recipient';
import {
  ChatReplyCoalescer,
  type BurstContext,
  type BurstOutcome,
} from '../../internal/chat-reply-coalescer';
import { burstGraceMs } from '../../internal/burst-timing';
import type { SalesBotConfigEntity } from '../../entities/sales-bot-config.entity';
import type { ProductPhoto } from '../../internal/types';
import { deliverReply, photoLogText } from '../../internal/reply-delivery';
import { PendingChatsService } from '../../pending-chats.service';
import { ProductPhotoReader } from '../../product-photo-reader.service';

const CHANNEL = 'whatsapp';

/** Un mensaje del cliente que espera respuesta dentro de una ráfaga. */
interface PendingWhatsappMessage {
  message: WhatsappIncomingMessage;
  firstOfDay: boolean;
  conversationDbId: number | null;
  /** Cuándo llegó (epoch ms), para medir la espera en cola. */
  receivedAt: number;
}

/** Comandos que reinician la conversación. */
const RESET_COMMANDS = new Set(['/reiniciar', '/start', '/nuevo', 'reiniciar']);

/** Tope de ids de mensaje recordados para no reprocesar reentregas de Meta. */
const MAX_SEEN_MESSAGES = 2000;

/** Tope de una nota de voz descargada. */
const MAX_VOICE_NOTE_BYTES = 10 * 1024 * 1024;

/**
 * Un eco que sale a los pocos segundos del mensaje del cliente es la bienvenida
 * o el mensaje de ausencia de WhatsApp Business, no una persona.
 */
export const AUTO_REPLY_WINDOW_MS = 15_000;
/** Desfase tolerado entre el reloj de Meta (segundos) y el nuestro. */
const CLOCK_SKEW_MS = 2_000;

/**
 * Procesa los mensajes entrantes de WhatsApp: rutea cada uno al negocio dueño
 * del `phone_number_id`, deja que el vendedor Place responda y envía la
 * respuesta por la Cloud API. Avisa al dueño de cada pedido cerrado.
 *
 * Multi-tenant por ruteo (un solo webhook): el negocio sale de la config por
 * `phone_number_id`. El cerebro (`SalesAgentService`) es el mismo de Telegram.
 */
@Injectable()
export class WhatsappHandlerService {
  private readonly logger = new Logger(WhatsappHandlerService.name);
  private readonly client: WhatsappClient;
  /** Ids de mensaje ya procesados (anti reentrega de Meta). Acotado por tamaño. */
  private readonly seen = new Set<string>();
  /** Negocios cuyo agente ya se precargó (datos del negocio y ajustes). */
  private readonly warmed = new Set<number>();

  constructor(
    private readonly configService: ConfigService,
    private readonly agent: SalesAgentService,
    private readonly sessions: SellerSessionStore,
    private readonly botConfig: SalesBotConfigService,
    private readonly access: SalesAgentAccessService,
    private readonly takeovers: SalesBotTakeoverService,
    private readonly chatLog: AgentChatLogService,
    private readonly coalescer: ChatReplyCoalescer,
    private readonly photos: ProductPhotoReader,
    private readonly followUps: FollowUpService,
    private readonly windows: WhatsappWindowService,
    private readonly outbound: WhatsappOutboundService,
    private readonly pending: PendingChatsService,
  ) {
    this.client = new WhatsappClient(this.config.graphApiVersion);
  }

  private get config(): WhatsappConfig {
    return this.configService.getOrThrow<WhatsappConfig>('whatsapp');
  }

  /** Procesa un lote de mensajes. Nunca lanza (lo llama el webhook sin await). */
  async process(messages: WhatsappIncomingMessage[]): Promise<void> {
    for (const message of messages) {
      try {
        await this.handle(message);
      } catch (error) {
        this.logger.error({ err: error }, 'Fallo procesando mensaje de WhatsApp');
      }
    }
  }

  /**
   * Lo que una persona escribió desde la app WhatsApp Business del teléfono:
   * el agente se calla en ese chat hasta mañana y el mensaje queda en
   * Agente → Chats. Nunca lanza.
   */
  async processEchoes(echoes: WhatsappEcho[]): Promise<void> {
    for (const echo of echoes) {
      try {
        await this.handleEcho(echo);
      } catch (error) {
        this.logger.error({ err: error }, 'Fallo procesando un mensaje enviado desde el teléfono');
      }
    }
  }

  private async handleEcho(echo: WhatsappEcho): Promise<void> {
    if (this.seen.has(echo.messageId)) {
      return;
    }
    this.remember(echo.messageId);

    const tenant = await this.botConfig.findActiveWhatsappByPhoneNumberId(echo.phoneNumberId);
    if (!tenant) {
      return;
    }
    const companyId = Number(tenant.company_id);
    if (!(await this.access.isEnabled(companyId))) {
      return;
    }
    // El saludo de seguimiento que se terminó de enviar desde el teléfono ya
    // está registrado y no debe apagar al agente: se espera la respuesta.
    if (echo.text && (await this.followUps.wasRecentlySent(companyId, echo.to, echo.text))) {
      return;
    }
    const lastInbound = (await this.windows.lastInboundAt(companyId, echo.to))?.getTime();
    const automated =
      lastInbound !== undefined &&
      echo.sentAt >= lastInbound - CLOCK_SKEW_MS &&
      echo.sentAt - lastInbound <= AUTO_REPLY_WINDOW_MS;
    if (!automated) {
      for (const chatId of [echo.to, ...(echo.toUserId ? [echo.toUserId] : [])]) {
        await this.takeovers.pause(companyId, CHANNEL, chatId);
        this.coalescer.cancel(ChatReplyCoalescer.key(companyId, CHANNEL, chatId));
      }
    }
    if (!echo.text) {
      return;
    }
    const recorded = await this.chatLog.record({
      companyId,
      channel: CHANNEL,
      chatId: echo.to,
      author: 'human',
      text: echo.text,
      externalMessageId: echo.messageId,
      customerPhone: phoneOrNull(echo.to),
    });
    if (recorded?.message_id) {
      await this.sessions.append(SellerSessionStore.key(companyId, CHANNEL, echo.to), {
        role: 'assistant',
        content: echo.text,
      });
    }
    if (recorded && !automated) {
      this.chatLog.notify(companyId, recorded.conversation_id, 'control');
    }
  }

  private async handle(message: WhatsappIncomingMessage): Promise<void> {
    if (this.seen.has(message.messageId)) {
      return;
    }
    this.remember(message.messageId);

    const tenant = await this.botConfig.findActiveWhatsappByPhoneNumberId(message.phoneNumberId);
    if (!tenant) {
      this.logger.log(
        { phoneNumberId: message.phoneNumberId },
        'Mensaje de WhatsApp sin negocio activo para ese número; ignorado.',
      );
      return;
    }
    if (!this.agent.isReady()) {
      return;
    }
    // Agente inhabilitado para el negocio (panel superadmin): no responde nada.
    if (!(await this.access.isEnabled(Number(tenant.company_id)))) {
      return;
    }

    const token = resolveWhatsappToken(tenant, this.config);
    if (!token) {
      this.logger.warn(
        { companyId: tenant.company_id },
        'WhatsApp activo pero sin token (ni propio ni compartido); no respondo.',
      );
      return;
    }

    const companyId = Number(tenant.company_id);
    const send = { phoneNumberId: message.phoneNumberId, to: message.from, token };

    // Marca leído (best-effort, no bloquea).
    void this.client.markRead({
      phoneNumberId: message.phoneNumberId,
      token,
      messageId: message.messageId,
    });

    const sessionKey = SellerSessionStore.key(companyId, CHANNEL, message.from);
    const today = todayUtcDate();
    // Callado en este chat: lo tomó una persona, o el negocio no tiene IA propia.
    const paused =
      (await this.takeovers.isPaused(companyId, CHANNEL, message.from)) ||
      !(await this.agent.hasOwnAi(companyId));
    let text = message.text;
    // En silencio o con una persona al mando no se gasta en transcribir.
    if (message.audio && !paused && !(await this.agent.isMuted(sessionKey))) {
      text = await this.transcribe(companyId, message.audio, token);
    }
    const recorded = await this.log(
      companyId,
      message,
      'customer',
      text || VOICE_NOTE_PLACEHOLDER,
      undefined,
      message.audio ? 'audio' : 'text',
    );

    // Una persona tiene este chat: el agente no responde, pero el mensaje queda
    // en su memoria para retomar con contexto.
    if (paused) {
      await this.sessions.markDay(sessionKey, today);
      if (text) {
        await this.sessions.append(sessionKey, { role: 'user', content: text });
      }
      return;
    }

    if (!text) {
      if (await this.agent.isMuted(sessionKey)) {
        return;
      }
      await this.client.sendText({ ...send, text: AUDIO_NOT_UNDERSTOOD_REPLY });
      await this.log(companyId, message, 'agent', AUDIO_NOT_UNDERSTOOD_REPLY);
      return;
    }

    if (RESET_COMMANDS.has(text.toLowerCase())) {
      // En silencio por fuera de tema, reiniciar no sirve para saltarse el filtro.
      if (await this.agent.isMuted(sessionKey)) {
        return;
      }
      this.coalescer.cancel(ChatReplyCoalescer.key(companyId, CHANNEL, message.from));
      await this.sessions.reset(sessionKey);
      const greeting = await this.agent.greeting(companyId);
      await this.sessions.markDay(sessionKey, today);
      await this.client.sendText({ ...send, text: greeting });
      await this.log(companyId, message, 'agent', greeting);
      return;
    }

    // A la memoria y a la ráfaga: el agente responde UNA vez, cuando el cliente
    // deja de escribir (Meta manda un webhook por mensaje, en paralelo).
    this.warm(companyId);
    // ¿Responde a un seguimiento que le enviamos? El agente lo toma como suyo.
    await this.followUps.attachPendingContext(sessionKey, {
      chatId: message.from,
      phone: phoneOrNull(message.from) ?? undefined,
    });
    const firstOfDay = await this.sessions.markDay(sessionKey, today);
    await this.sessions.append(sessionKey, { role: 'user', content: text });
    const conversationDbId = recorded?.conversation_id ?? null;
    this.chatLog.typing(companyId, conversationDbId, true);
    this.coalescer.submit<PendingWhatsappMessage>(
      ChatReplyCoalescer.key(companyId, CHANNEL, message.from),
      { message, firstOfDay, conversationDbId, receivedAt: Date.now() },
      (batch, context) => this.respond(tenant, token, batch, context),
      burstGraceMs(text),
    );
  }

  /** Texto de una nota de voz, o `''` si no se pudo descargar o entender. */
  private async transcribe(
    companyId: number,
    audio: { mediaId: string; mimeType: string },
    token: string,
  ): Promise<string> {
    const data = await this.client.downloadMedia({
      mediaId: audio.mediaId,
      token,
      maxBytes: MAX_VOICE_NOTE_BYTES,
    });
    if (!data) {
      return '';
    }
    const text = await this.agent.transcribeAudio({
      companyId,
      data: data.toString('base64'),
      mime_type: audio.mimeType,
    });
    return text ?? '';
  }

  /** Aviso al dueño: con la conexión directa respeta la ventana de 24 h. */
  private async notifyOwner(
    tenant: SalesBotConfigEntity,
    credentials: { phoneNumberId: string; token: string },
    to: string,
    text: string,
  ): Promise<void> {
    if (tenant.whatsapp_connected_at) {
      await this.outbound.notifyOwner(Number(tenant.company_id), credentials, to, text);
      return;
    }
    await this.client.sendText({ ...credentials, to, text });
  }

  /** Precarga el agente del negocio la primera vez (corre durante la gracia). */
  private warm(companyId: number): void {
    if (this.warmed.has(companyId)) {
      return;
    }
    this.warmed.add(companyId);
    void this.agent.warmUp(companyId);
  }

  /** Responde una ráfaga completa del cliente con un solo mensaje. */
  private async respond(
    tenant: SalesBotConfigEntity,
    token: string,
    batch: PendingWhatsappMessage[],
    context: BurstContext,
  ): Promise<BurstOutcome> {
    const message = batch[batch.length - 1].message;
    const companyId = Number(tenant.company_id);
    const send = { phoneNumberId: message.phoneNumberId, to: message.from, token };
    const sessionKey = SellerSessionStore.key(companyId, CHANNEL, message.from);
    const conversationDbId = batch.find((item) => item.conversationDbId)?.conversationDbId ?? null;
    let stillTyping = false;

    try {
      if (await this.takeovers.isPaused(companyId, CHANNEL, message.from)) {
        return 'done';
      }

      // La memoria ya tiene toda la ráfaga: el modelo la lee como un solo mensaje.
      const turns = await this.sessions.history(sessionKey);
      const result = await this.agent.handleMessage(
        {
          companyId,
          channel: CHANNEL,
          chatId: message.from,
          chatDisplayName: message.senderName,
          channelAccount: message.displayPhoneNumber,
          conversation: sessionKey,
        },
        turns,
        {
          firstMessageOfDay: batch.some((item) => item.firstOfDay),
          signal: context.signal,
          onCommit: () => context.commit(),
          receivedAt: batch[0].receivedAt,
          photosSentToday: (): Promise<Set<number>> =>
            this.chatLog.photosSentToday(companyId, CHANNEL, message.from),
        },
      );

      // Mientras la IA pensaba, una persona pudo tomar el chat: no la pisamos.
      if (await this.takeovers.isPaused(companyId, CHANNEL, message.from)) {
        return 'done';
      }

      // En silencio y el mensaje tampoco era del negocio: no se responde nada.
      if (result.silent) {
        return 'done';
      }

      // El cliente siguió escribiendo: se responde a todo junto (si no se cerró
      // un pedido en esta vuelta).
      if (result.aborted || (context.superseded() && result.orders.length === 0)) {
        stillTyping = context.superseded();
        return 'discarded';
      }
      // Desde aquí se envía: un mensaje nuevo ya no cancela esta respuesta.
      context.commit();

      await this.sessions.append(sessionKey, { role: 'assistant', content: result.reply });
      let undelivered = false;
      const delivered = await deliverReply(
        result.reply,
        result.images,
        {
          sendText: async (text) => {
            const sent = await this.client.sendText({ ...send, text });
            undelivered ||= sent === false;
          },
          sendImage: async (photo, caption) => {
            const file = await this.photos.read(photo.path);
            if (!file) {
              return false;
            }
            const mediaId = await this.client.uploadMedia({
              phoneNumberId: send.phoneNumberId,
              token,
              data: file.data,
              mimeType: file.mimeType,
              filename: file.filename,
            });
            return mediaId ? this.client.sendImage({ ...send, mediaId, caption }) : false;
          },
        },
        (photo, error) =>
          this.logger.warn(
            { err: error, productId: photo.product_id },
            'No se pudo enviar la foto.',
          ),
      );
      for (const photo of delivered.sentPhotos) {
        await this.log(companyId, message, 'agent', photoLogText(photo), photo);
      }
      await this.log(companyId, message, 'agent', result.reply);
      if (undelivered) {
        await this.pending.flagError(sessionKey, 'send_failed');
      }

      // Avisa al dueño de cada pedido cerrado (dedupe por sesión).
      const ownerChatId = tenant.owner_chat_id?.trim();
      for (const order of result.orders) {
        const signature = orderSignature(order);
        if (!(await this.sessions.rememberOrder(sessionKey, signature))) {
          continue;
        }
        if (ownerChatId) {
          await this.notifyOwner(
            tenant,
            { phoneNumberId: message.phoneNumberId, token },
            ownerChatId,
            formatOrderForOwner(order),
          );
        } else {
          this.logger.log(
            { companyId, total: order.total, lines: order.items.length },
            'Pedido cerrado por WhatsApp; el negocio no configuró número de avisos (solo log).',
          );
        }
      }
      // Avisos para el negocio (cancelación, solicitud sobre un pedido tomado).
      for (const notice of result.notices ?? []) {
        if (ownerChatId) {
          await this.notifyOwner(
            tenant,
            { phoneNumberId: message.phoneNumberId, token },
            ownerChatId,
            notice,
          );
        } else {
          this.logger.log(
            { companyId, notice },
            'Aviso al negocio sin número de avisos (solo log).',
          );
        }
      }
      return 'done';
    } catch (error) {
      if (!context.signal.aborted) {
        await this.pending.flagError(sessionKey, 'exception');
      }
      throw error;
    } finally {
      if (!stillTyping) {
        this.chatLog.typing(companyId, conversationDbId, false);
      }
    }
  }

  /** Registra un mensaje del chat en el historial (nunca lanza). */
  private log(
    companyId: number,
    message: WhatsappIncomingMessage,
    author: 'customer' | 'agent',
    text: string,
    photo?: ProductPhoto,
    kind?: 'text' | 'audio',
  ): Promise<RecordedChatMessage | null> {
    return this.chatLog.record({
      companyId,
      channel: CHANNEL,
      chatId: message.from,
      author,
      text,
      ...(kind === 'audio' ? { kind } : {}),
      externalMessageId: author === 'customer' ? message.messageId : null,
      customerDisplayName: message.senderName,
      customerPhone: phoneOrNull(message.from),
      channelAccount: message.displayPhoneNumber ?? null,
      ...(photo
        ? { kind: 'image' as const, mediaPath: photo.path, productId: photo.product_id }
        : {}),
    });
  }

  private remember(messageId: string): void {
    this.seen.add(messageId);
    if (this.seen.size > MAX_SEEN_MESSAGES) {
      // Descarta el más viejo (Set mantiene orden de inserción).
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) {
        this.seen.delete(oldest);
      }
    }
  }
}

/** Firma estable de un pedido (líneas + total) para detectar un doble cierre. */
const orderSignature = (order: ClosedOrder): string => {
  const lines = order.items
    .map((item) => `${item.name}|${item.quantity}|${item.unit_price}`)
    .sort()
    .join(';');
  return `${lines}#${order.total}`;
};

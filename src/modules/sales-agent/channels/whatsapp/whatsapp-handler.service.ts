import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { WhatsappConfig } from '@/config/whatsapp.config';
import { SalesAgentAccessService } from '@/modules/sales-agent-access/sales-agent-access.service';
import { todayUtcDate } from '@/modules/reports/internal/range';

import { formatOrderForOwner } from '../../internal/order-format';
import { SellerSessionStore } from '../../internal/session-store';
import type { ClosedOrder } from '../../internal/types';
import { SalesAgentService } from '../../seller-agent.service';
import { SalesBotConfigService } from '../../sales-bot-config.service';
import { SalesBotTakeoverService } from '../../sales-bot-takeover.service';
import { AgentChatLogService, type RecordedChatMessage } from '../../agent-chat-log.service';
import { WhatsappClient } from './whatsapp.client';
import type { WhatsappIncomingMessage } from './whatsapp-webhook.parser';
import {
  ChatReplyCoalescer,
  type BurstContext,
  type BurstOutcome,
} from '../../internal/chat-reply-coalescer';
import { burstGraceMs } from '../../internal/burst-timing';
import type { SalesBotConfigEntity } from '../../entities/sales-bot-config.entity';
import type { ProductPhoto } from '../../internal/types';
import { deliverReply, photoLogText } from '../../internal/reply-delivery';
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

    const token = tenant.whatsapp_access_token?.trim() || this.config.accessToken;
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
    const recorded = await this.log(companyId, message, 'customer', message.text);

    // Una persona tiene este chat: el agente no responde, pero el mensaje queda
    // en su memoria para retomar con contexto.
    if (await this.takeovers.isPaused(companyId, CHANNEL, message.from)) {
      await this.sessions.markDay(sessionKey, today);
      await this.sessions.append(sessionKey, { role: 'user', content: message.text });
      return;
    }

    if (RESET_COMMANDS.has(message.text.toLowerCase())) {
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
    const firstOfDay = await this.sessions.markDay(sessionKey, today);
    await this.sessions.append(sessionKey, { role: 'user', content: message.text });
    const conversationDbId = recorded?.conversation_id ?? null;
    this.chatLog.typing(companyId, conversationDbId, true);
    this.coalescer.submit<PendingWhatsappMessage>(
      ChatReplyCoalescer.key(companyId, CHANNEL, message.from),
      { message, firstOfDay, conversationDbId, receivedAt: Date.now() },
      (batch, context) => this.respond(tenant, token, batch, context),
      burstGraceMs(message.text),
    );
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
      const delivered = await deliverReply(
        result.reply,
        result.images,
        {
          sendText: (text) => this.client.sendText({ ...send, text }),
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

      // Avisa al dueño de cada pedido cerrado (dedupe por sesión).
      const ownerChatId = tenant.owner_chat_id?.trim();
      for (const order of result.orders) {
        const signature = orderSignature(order);
        if (!(await this.sessions.rememberOrder(sessionKey, signature))) {
          continue;
        }
        if (ownerChatId) {
          await this.client.sendText({
            phoneNumberId: message.phoneNumberId,
            to: ownerChatId,
            token,
            text: formatOrderForOwner(order),
          });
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
          await this.client.sendText({
            phoneNumberId: message.phoneNumberId,
            to: ownerChatId,
            token,
            text: notice,
          });
        } else {
          this.logger.log(
            { companyId, notice },
            'Aviso al negocio sin número de avisos (solo log).',
          );
        }
      }
      return 'done';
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
  ): Promise<RecordedChatMessage | null> {
    return this.chatLog.record({
      companyId,
      channel: CHANNEL,
      chatId: message.from,
      author,
      text,
      externalMessageId: author === 'customer' ? message.messageId : null,
      customerDisplayName: message.senderName,
      customerPhone: message.from,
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

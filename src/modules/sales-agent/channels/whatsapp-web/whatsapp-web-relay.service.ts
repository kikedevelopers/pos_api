import { Injectable, Logger } from '@nestjs/common';

import { todayUtcDate } from '@/modules/reports/internal/range';

import {
  SALES_BOT_CHANNELS,
  type SalesBotConfigEntity,
} from '../../entities/sales-bot-config.entity';
import { formatOrderForOwner, orderSignature } from '../../internal/order-format';
import { SellerSessionStore } from '../../internal/session-store';
import { AUDIO_NOT_UNDERSTOOD_REPLY, SalesAgentService } from '../../seller-agent.service';
import { SalesBotConfigService } from '../../sales-bot-config.service';
import { SalesBotTakeoverService } from '../../sales-bot-takeover.service';
import { SalesAgentAccessService } from '@/modules/sales-agent-access/sales-agent-access.service';
import { FollowUpService } from '../../follow-up.service';
import { AgentChatLogService, type RecordedChatMessage } from '../../agent-chat-log.service';
import { CHAT_CHANNELS } from '../../internal/chat-platform';
import { photoCaption, photoLogText } from '../../internal/reply-delivery';
import { ProductPhotoReader } from '../../product-photo-reader.service';
import {
  ChatReplyCoalescer,
  type BurstContext,
  type BurstOutcome,
} from '../../internal/chat-reply-coalescer';
import { burstGraceMs } from '../../internal/burst-timing';
import { WhatsappConnectionService } from '../whatsapp/whatsapp-connection.service';
import type { SellerReply } from '../../internal/types';

/** Canal de la TOMA de control (por historia, distinto del de la sesión). */
const CHANNEL = 'whatsapp';
/** Canal de la sesión y del historial de Agente → Chats. */
const SESSION_CHANNEL = CHAT_CHANNELS.WHATSAPP_WEB;

/** Cómo se registra una nota de voz que no se transcribió. */
export const VOICE_NOTE_PLACEHOLDER = 'Nota de voz';

/** Comandos que reinician la conversación. */
const RESET_COMMANDS = new Set(['/reiniciar', '/start', '/nuevo', 'reiniciar']);

/** Tope de ids recordados para no responder dos veces el mismo mensaje. */
const MAX_SEEN_MESSAGES = 2000;

/** Un mensaje de una ráfaga del cliente. */
export interface WhatsappWebBurstMessage {
  message_id: string;
  text?: string;
  audio_base64?: string;
  audio_mime_type?: string;
}

/** Tope de mensajes por ráfaga (el escritorio agrupa ~8 s). */
export const MAX_BURST_MESSAGES = 20;

export interface WhatsappWebIncoming {
  /** JID del chat del cliente (tal cual lo entrega WhatsApp). */
  chat_id: string;
  /**
   * Ráfaga: varios mensajes seguidos del cliente que se responden con UNA sola
   * respuesta. Si viene, reemplaza a `text`/`message_id`/`audio_*` sueltos
   * (escritorios viejos mandan un solo mensaje).
   */
  messages?: WhatsappWebBurstMessage[];
  /** Texto del cliente. Vacío si el mensaje es una nota de voz. */
  text?: string;
  sender_name?: string;
  message_id: string;
  /** Nota de voz en base64 (el escritorio la descarga de WhatsApp). */
  audio_base64?: string;
  audio_mime_type?: string;
  /** Número del WhatsApp del negocio conectado por QR (dígitos con indicativo). */
  business_phone?: string;
  /** Número del cliente que resolvió el escritorio (sirve en chats `@lid`). */
  customer_phone?: string;
}

/** Aviso que el escritorio debe enviar (p. ej. pedido cerrado → dueño). */
export interface WhatsappWebNotification {
  /** Número del destinatario (dígitos con indicativo). */
  to: string;
  text: string;
}

/** Foto de un producto que el escritorio envía con la respuesta. */
export interface WhatsappWebImage {
  /** URL firmada RELATIVA del proxy (`/product-images/serve?...`): el escritorio le antepone su API. */
  url: string;
  /** Pie cuando la foto no lleva el texto (nombre del producto). */
  caption: string;
}

export interface WhatsappWebReplyResult {
  /** Texto a responder al cliente; `null` = no responder (bot apagado, duplicado...). */
  reply: string | null;
  notifications: WhatsappWebNotification[];
  /**
   * Fotos de productos (opcional: escritorios viejos lo ignoran). Con UNA foto
   * y texto corto, el escritorio manda la foto con el texto como pie.
   */
  images?: WhatsappWebImage[];
  /**
   * El cliente siguió escribiendo y la respuesta a TODO salió en la petición de
   * un mensaje posterior: esta no envía nada.
   */
  superseded?: boolean;
}

const NO_REPLY: WhatsappWebReplyResult = { reply: null, notifications: [] };
const SUPERSEDED: WhatsappWebReplyResult = { reply: null, notifications: [], superseded: true };

/** Una petición del escritorio esperando la respuesta de su ráfaga. */
interface PendingRelayRequest {
  input: WhatsappWebIncoming;
  firstOfDay: boolean;
  conversationId: number | null;
  receivedAt: number;
  resolve: (result: WhatsappWebReplyResult) => void;
}

/**
 * Red de seguridad: una petición nunca espera más que esto (la respuesta del
 * agente tiene su propio tope de 40 s; esto cubre cualquier imprevisto).
 */
export const RELAY_REQUEST_TIMEOUT_MS = 60_000;

/** Lo que una persona escribió desde el teléfono del negocio (opcional). */
export interface WhatsappWebHumanMessage {
  text?: string;
  message_id?: string;
}

/**
 * Relay del WhatsApp conectado por QR (Baileys) en la app de ESCRITORIO.
 *
 * La sesión de WhatsApp vive en el PC del tenant; el escritorio nos pasa cada
 * mensaje entrante y nosotros devolvemos la respuesta del vendedor Place para
 * que él la envíe. El negocio sale del JWT del usuario logueado en ese PC, así
 * que no hay ruteo por número ni credenciales de Meta.
 *
 * El cerebro (`SalesAgentService`) y la memoria (`SellerSessionStore`) son los
 * mismos de Telegram / Cloud API.
 */
@Injectable()
export class WhatsappWebRelayService {
  private readonly logger = new Logger(WhatsappWebRelayService.name);
  private readonly seen = new Set<string>();
  /** Negocios cuyo agente ya se precargó (datos del negocio y ajustes). */
  private readonly warmed = new Set<number>();

  constructor(
    private readonly agent: SalesAgentService,
    private readonly sessions: SellerSessionStore,
    private readonly botConfig: SalesBotConfigService,
    private readonly takeovers: SalesBotTakeoverService,
    private readonly access: SalesAgentAccessService,
    private readonly followUps: FollowUpService,
    private readonly chatLog: AgentChatLogService,
    private readonly photos: ProductPhotoReader,
    private readonly coalescer: ChatReplyCoalescer,
    private readonly connection: WhatsappConnectionService,
  ) {}

  /**
   * Un HUMANO respondió en este chat desde el teléfono/WhatsApp Web del
   * negocio: el agente se calla en ese chat hasta el inicio del día siguiente
   * (si ya estaba tomado desde la app, sigue tomado sin vencimiento). Si llega
   * el texto, queda en el historial y en la memoria del agente, para que al
   * retomar sepa qué se le dijo al cliente.
   */
  async takeover(
    companyId: number,
    chatId: string,
    message: WhatsappWebHumanMessage = {},
  ): Promise<{ paused_until: string | null }> {
    await this.access.assertEnabled(companyId);
    // Con la conexión directa, lo que el agente envía llega a una sesión QR
    // vieja como "mensaje propio": no es una persona y no debe pausarlo.
    if (await this.connection.isConnected(companyId)) {
      return { paused_until: null };
    }
    const chat = chatId.trim();
    const result = await this.takeovers.pause(companyId, CHANNEL, chat);
    // Lo que el agente iba a responder en este chat ya no se envía.
    this.cancelBurst(companyId, chat);
    const text = message.text?.trim() ?? '';
    if (text) {
      const recorded = await this.chatLog.record({
        companyId,
        channel: SESSION_CHANNEL,
        chatId: chat,
        author: 'human',
        text,
        externalMessageId: message.message_id,
      });
      if (recorded?.message_id) {
        await this.sessions.append(SellerSessionStore.key(companyId, SESSION_CHANNEL, chat), {
          role: 'assistant',
          content: text,
        });
      }
      if (recorded) {
        this.chatLog.notify(companyId, recorded.conversation_id, 'control');
      }
    }
    return result;
  }

  async reply(companyId: number, input: WhatsappWebIncoming): Promise<WhatsappWebReplyResult> {
    const chatId = input.chat_id?.trim() ?? '';
    // Ráfaga del escritorio nuevo, o un solo mensaje (escritorios viejos).
    const incoming = burstOf(input).filter((message) => {
      if (!message.text?.trim() && !message.audio_base64?.trim()) {
        return false;
      }
      const messageKey = `${companyId}:${message.message_id}`;
      if (this.seen.has(messageKey)) {
        return false;
      }
      this.remember(messageKey);
      return true;
    });
    if (incoming.length === 0 || !chatId) {
      return NO_REPLY;
    }

    // Agente inhabilitado para el negocio (panel superadmin): no responde nada.
    if (!(await this.access.isEnabled(companyId))) {
      return NO_REPLY;
    }
    // Conectado directo con Meta: responde el webhook; el QR no debe duplicar.
    if (await this.connection.isConnected(companyId)) {
      return NO_REPLY;
    }
    const config = await this.botConfig.getEntity(companyId, SALES_BOT_CHANNELS.WHATSAPP);
    if (!config?.enabled) {
      return NO_REPLY;
    }
    if (!this.agent.isReady()) {
      return NO_REPLY;
    }
    if (!this.warmed.has(companyId)) {
      // Precarga mientras se transcribe y corre la gracia de la ráfaga.
      this.warmed.add(companyId);
      void this.agent.warmUp(companyId);
    }
    const sessionKey = SellerSessionStore.key(companyId, SESSION_CHANNEL, chatId);
    const log = (
      author: 'customer' | 'agent',
      text: string,
      kind: 'text' | 'audio' = 'text',
      messageId: string | null = null,
    ): Promise<RecordedChatMessage | null> =>
      this.chatLog.record({
        companyId,
        channel: SESSION_CHANNEL,
        chatId,
        author,
        text,
        kind,
        externalMessageId: author === 'customer' ? messageId : null,
        customerDisplayName: input.sender_name,
        customerPhone: input.customer_phone,
        channelAccount: input.business_phone?.replace(/\D/g, '') || null,
      });
    const today = todayUtcDate();

    // Una persona tiene este chat: el agente no responde, pero los mensajes
    // quedan en el historial y en su memoria (para retomar con contexto).
    // Sin IA propia el negocio tampoco responde: el mensaje solo se registra.
    if (
      (await this.takeovers.isPaused(companyId, CHANNEL, chatId)) ||
      !(await this.agent.hasOwnAi(companyId))
    ) {
      for (const message of incoming) {
        const typed = message.text?.trim() ?? '';
        await log(
          'customer',
          typed || VOICE_NOTE_PLACEHOLDER,
          typed ? 'text' : 'audio',
          message.message_id,
        );
        if (typed) {
          await this.sessions.markDay(sessionKey, today);
          await this.sessions.append(sessionKey, { role: 'user', content: typed });
        }
      }
      return NO_REPLY;
    }

    // En silencio por fuera de tema: no se gasta en transcribir notas de voz ni
    // se atiende "/reiniciar" (no es una forma de saltarse el filtro).
    const muted = await this.agent.isMuted(sessionKey);

    // Cada mensaje de la ráfaga, ya como texto (las notas de voz se transcriben).
    const texts: string[] = [];
    let conversationId: number | null = null;
    for (const message of incoming) {
      const typed = message.text?.trim() ?? '';
      const audio = message.audio_base64?.trim() ?? '';
      if (muted && (!typed || RESET_COMMANDS.has(typed.toLowerCase()))) {
        await log(
          'customer',
          typed || VOICE_NOTE_PLACEHOLDER,
          typed ? 'text' : 'audio',
          message.message_id,
        );
        continue;
      }
      const text =
        typed ||
        (audio
          ? await this.agent.transcribeAudio({
              companyId,
              data: audio,
              mime_type: message.audio_mime_type ?? '',
            })
          : null) ||
        '';
      if (!text) {
        await log('customer', VOICE_NOTE_PLACEHOLDER, 'audio', message.message_id);
        continue;
      }
      const recorded = await log('customer', text, typed ? 'text' : 'audio', message.message_id);
      conversationId = recorded?.conversation_id ?? conversationId;
      texts.push(text);
    }

    if (texts.length === 0) {
      // Solo notas de voz que no se entendieron (fuera de silencio): se le pide repetir.
      if (muted) {
        return NO_REPLY;
      }
      await log('agent', AUDIO_NOT_UNDERSTOOD_REPLY);
      return { reply: AUDIO_NOT_UNDERSTOOD_REPLY, notifications: [] };
    }

    if (texts.some((text) => RESET_COMMANDS.has(text.toLowerCase()))) {
      this.cancelBurst(companyId, chatId);
      await this.sessions.reset(sessionKey);
      const greeting = await this.agent.greeting(companyId);
      // Ya se presentó: el siguiente mensaje de hoy no repite el saludo.
      await this.sessions.markDay(sessionKey, today);
      await log('agent', greeting);
      return { reply: greeting, notifications: [] };
    }

    // ¿Responde a un seguimiento que le enviamos? El agente lo recibe como su
    // propio mensaje (y no se vuelve a presentar si fue hoy).
    await this.followUps.attachPendingContext(sessionKey, {
      chatId,
      phone: input.customer_phone,
    });

    const firstOfDay = await this.sessions.markDay(sessionKey, today);
    // A la memoria y a la ráfaga del chat: el agente arranca casi de inmediato
    // y, si el cliente sigue escribiendo, rehace la respuesta con todo. Esta
    // petición espera el desenlace: la del ÚLTIMO mensaje trae la respuesta y
    // las anteriores vuelven `superseded` (el escritorio no envía nada).
    for (const text of texts) {
      await this.sessions.append(sessionKey, { role: 'user', content: text });
    }
    this.chatLog.typing(companyId, conversationId, true);
    return new Promise<WhatsappWebReplyResult>((resolve) => {
      let settled = false;
      const safety = setTimeout(() => settle(NO_REPLY), RELAY_REQUEST_TIMEOUT_MS);
      const settle = (result: WhatsappWebReplyResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(safety);
        resolve(result);
      };
      this.coalescer.submit<PendingRelayRequest>(
        ChatReplyCoalescer.key(companyId, SESSION_CHANNEL, chatId),
        { input, firstOfDay, conversationId, receivedAt: Date.now(), resolve: settle },
        (batch, context) => this.respond(companyId, chatId, config, batch, context),
        burstGraceMs(texts[texts.length - 1]),
      );
    });
  }

  /** Responde una ráfaga completa del cliente (todas sus peticiones) una vez. */
  private async respond(
    companyId: number,
    chatId: string,
    config: SalesBotConfigEntity,
    batch: PendingRelayRequest[],
    context: BurstContext,
  ): Promise<BurstOutcome> {
    const last = batch[batch.length - 1];
    const input = last.input;
    const sessionKey = SellerSessionStore.key(companyId, SESSION_CHANNEL, chatId);
    const conversationId =
      [...batch].reverse().find((item) => item.conversationId)?.conversationId ?? null;
    // La petición del último mensaje lleva la respuesta; las demás, nada.
    const settle = (result: WhatsappWebReplyResult): void => {
      for (const item of batch) {
        item.resolve(item === last ? result : SUPERSEDED);
      }
    };
    let stillTyping = false;

    try {
      if (await this.takeovers.isPaused(companyId, CHANNEL, chatId)) {
        settle(NO_REPLY);
        return 'done';
      }
      const turns = await this.sessions.history(sessionKey);
      const result = await this.agent.handleMessage(
        {
          companyId,
          channel: CHANNEL,
          chatId,
          chatDisplayName: input.sender_name,
          channelAccount: input.business_phone?.replace(/\D/g, '') || undefined,
          chatPhone: input.customer_phone?.replace(/\D/g, '') || undefined,
          conversation: sessionKey,
        },
        turns,
        {
          firstMessageOfDay: batch.some((item) => item.firstOfDay),
          signal: context.signal,
          onCommit: () => context.commit(),
          receivedAt: batch[0].receivedAt,
          photosSentToday: (): Promise<Set<number>> =>
            this.chatLog.photosSentToday(companyId, SESSION_CHANNEL, chatId),
        },
      );

      // Si el humano intervino MIENTRAS el agente pensaba, se descarta la respuesta.
      if (await this.takeovers.isPaused(companyId, CHANNEL, chatId)) {
        settle(NO_REPLY);
        return 'done';
      }
      // En silencio y el mensaje tampoco era del negocio: no se responde nada.
      if (result.silent) {
        settle(NO_REPLY);
        return 'done';
      }
      // El cliente siguió escribiendo: se rehace con todo (las peticiones siguen
      // esperando y se resuelven con la respuesta nueva).
      if (result.aborted || (context.superseded() && result.orders.length === 0)) {
        stillTyping = context.superseded();
        if (!stillTyping) {
          settle(NO_REPLY);
        }
        return 'discarded';
      }
      // Desde aquí se entrega: un mensaje nuevo ya no cancela esta respuesta.
      context.commit();
      settle(await this.finish(companyId, chatId, config, input, result));
      return 'done';
    } catch (error) {
      this.logger.error({ err: error, companyId }, 'Falló la respuesta del agente (QR).');
      settle(NO_REPLY);
      return 'done';
    } finally {
      if (!stillTyping) {
        this.chatLog.typing(companyId, conversationId, false);
      }
    }
  }

  /** Guarda la respuesta, firma las fotos y arma los avisos para el escritorio. */
  private async finish(
    companyId: number,
    chatId: string,
    config: SalesBotConfigEntity,
    input: WhatsappWebIncoming,
    result: SellerReply,
  ): Promise<WhatsappWebReplyResult> {
    const sessionKey = SellerSessionStore.key(companyId, SESSION_CHANNEL, chatId);
    await this.sessions.append(sessionKey, { role: 'assistant', content: result.reply });
    // Fotos: el escritorio las envía (URL firmada del proxy). Se registran al
    // devolverlas; la que no se pueda firmar se omite.
    const images: WhatsappWebImage[] = [];
    for (const photo of result.images ?? []) {
      const url = await this.photos.signedUrl(photo.path, companyId);
      if (!url) {
        continue;
      }
      images.push({ url, caption: photoCaption(photo.name) });
      await this.chatLog.record({
        companyId,
        channel: SESSION_CHANNEL,
        chatId,
        author: 'agent',
        kind: 'image',
        text: photoLogText(photo),
        mediaPath: photo.path,
        productId: photo.product_id,
      });
    }
    await this.chatLog.record({
      companyId,
      channel: SESSION_CHANNEL,
      chatId,
      author: 'agent',
      text: result.reply,
      kind: 'text',
      externalMessageId: null,
      customerDisplayName: input.sender_name,
      customerPhone: input.customer_phone,
      channelAccount: input.business_phone?.replace(/\D/g, '') || null,
    });

    // Avisos al dueño por cada pedido cerrado (dedupe por sesión).
    const notifications: WhatsappWebNotification[] = [];
    const ownerNumber = config.owner_chat_id?.replace(/\D/g, '') ?? '';
    for (const order of result.orders) {
      if (!(await this.sessions.rememberOrder(sessionKey, orderSignature(order)))) {
        continue;
      }
      if (ownerNumber) {
        notifications.push({ to: ownerNumber, text: formatOrderForOwner(order) });
      } else {
        this.logger.log(
          { companyId, total: order.total, lines: order.items.length },
          'Pedido cerrado por WhatsApp (QR); el negocio no configuró número de avisos.',
        );
      }
    }
    // Avisos para el negocio (cancelación, solicitud sobre un pedido tomado).
    for (const notice of result.notices ?? []) {
      if (ownerNumber) {
        notifications.push({ to: ownerNumber, text: notice });
      } else {
        this.logger.log({ companyId, notice }, 'Aviso al negocio sin número de avisos (QR).');
      }
    }
    return images.length > 0
      ? { reply: result.reply, notifications, images }
      : { reply: result.reply, notifications };
  }

  /** Descarta la ráfaga pendiente del chat: sus peticiones no envían nada. */
  private cancelBurst(companyId: number, chatId: string): void {
    const dropped = this.coalescer.cancel<PendingRelayRequest>(
      ChatReplyCoalescer.key(companyId, SESSION_CHANNEL, chatId),
    );
    for (const item of dropped) {
      item.resolve(NO_REPLY);
    }
  }

  private remember(key: string): void {
    this.seen.add(key);
    if (this.seen.size > MAX_SEEN_MESSAGES) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) {
        this.seen.delete(oldest);
      }
    }
  }
}

/** Los mensajes que trae la petición: la ráfaga o el mensaje suelto. */
const burstOf = (input: WhatsappWebIncoming): WhatsappWebBurstMessage[] => {
  if (Array.isArray(input.messages) && input.messages.length > 0) {
    return input.messages.slice(0, MAX_BURST_MESSAGES);
  }
  return [
    {
      message_id: input.message_id,
      text: input.text,
      audio_base64: input.audio_base64,
      audio_mime_type: input.audio_mime_type,
    },
  ];
};

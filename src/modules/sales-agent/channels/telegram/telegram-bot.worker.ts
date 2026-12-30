import { Logger } from '@nestjs/common';

import { todayUtcDate } from '@/modules/reports/internal/range';

import { AUDIO_NOT_UNDERSTOOD_REPLY, type SalesAgentService } from '../../seller-agent.service';
import type { SalesBotTakeoverService } from '../../sales-bot-takeover.service';
import type { AgentChatLogService, RecordedChatMessage } from '../../agent-chat-log.service';
import type { MessageAuthor, MessageKind } from '../../entities/sales-bot-message.entity';
import { formatOrderForOwner, orderSignature } from '../../internal/order-format';
import { SellerSessionStore } from '../../internal/session-store';
import {
  ChatReplyCoalescer,
  type BurstContext,
  type BurstOutcome,
} from '../../internal/chat-reply-coalescer';
import { burstGraceMs } from '../../internal/burst-timing';
import type { ProductPhoto } from '../../internal/types';
import { deliverReply, photoLogText } from '../../internal/reply-delivery';
import type { PendingChatsService } from '../../pending-chats.service';
import type { ProductPhotoReader } from '../../product-photo-reader.service';
import { TelegramClient, type TelegramIncomingMessage } from './telegram.client';

const CHANNEL = 'telegram';

/** Cómo se registra una nota de voz que no se transcribió. */
const VOICE_NOTE_PLACEHOLDER = 'Nota de voz';

/** Comandos que el cliente puede escribir para reiniciar la conversación. */
const RESET_COMMANDS = new Set(['/reiniciar', '/start', '/nuevo']);

export interface TelegramBotWorkerParams {
  companyId: number;
  token: string;
  /** Chat del dueño al que avisar pedidos cerrados; null = solo log. */
  ownerChatId: string | null;
  /** Usuario del bot (sin @), para identificar el canal en el pedido. */
  botUsername?: string | null;
  pollIntervalMs: number;
  longPollTimeoutSec: number;
  agent: SalesAgentService;
  sessions: SellerSessionStore;
  takeovers: SalesBotTakeoverService;
  /** Historial de Agente → Chats. */
  chatLog: AgentChatLogService;
  /** Agrupa las ráfagas de mensajes de un chat en una sola respuesta. */
  coalescer: ChatReplyCoalescer;
  /** Lee las fotos de productos que el agente envía. Sin él, no envía fotos. */
  photos?: ProductPhotoReader;
  /** Agente → Pendientes (lo que no se pudo entregar). */
  pending?: PendingChatsService;
  /** Inyectable para tests; por defecto se crea con el token. */
  client?: TelegramClient;
}

/** Un mensaje del cliente que espera respuesta dentro de una ráfaga. */
interface PendingCustomerMessage {
  update: TelegramIncomingMessage;
  /** Era su primer mensaje de hoy (para el saludo). */
  firstOfDay: boolean;
  /** Id de la conversación en Agente → Chats (para "escribiendo…"). */
  conversationDbId: number | null;
  /** Cuándo llegó (epoch ms), para medir la espera en cola. */
  receivedAt: number;
}

/** Telegram borra "escribiendo…" a los 5 s: se renueva mientras se piensa. */
export const TELEGRAM_TYPING_REFRESH_MS = 4_000;

/**
 * Bot de Telegram de UN negocio. Encapsula su propio cliente, offset y bucle de
 * long-polling. El `TelegramBotManager` crea y destruye un worker por cada
 * negocio con bot configurado y activo — así el canal es multi-tenant sin
 * reescribir el cerebro del vendedor (`SalesAgentService`), que es agnóstico del
 * canal.
 *
 * No usa webhooks: funciona sin URL pública (igual que la v1 por env).
 */
export class TelegramBotWorker {
  private readonly logger = new Logger(TelegramBotWorker.name);
  private readonly client: TelegramClient;
  private running = false;
  private offset = 0;
  private loopPromise: Promise<void> | null = null;

  constructor(private readonly params: TelegramBotWorkerParams) {
    this.client = params.client ?? new TelegramClient(params.token);
  }

  /** Arranca el bucle en segundo plano (no bloquea). Idempotente. */
  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.loopPromise = this.loop();
    this.logger.log(
      { companyId: this.params.companyId },
      'Bot de Telegram del negocio ACTIVO (long-polling).',
    );
  }

  /** Detiene el bucle y espera a que termine la iteración en curso. */
  async stop(): Promise<void> {
    this.running = false;
    if (this.loopPromise) {
      await this.loopPromise.catch(() => undefined);
      this.loopPromise = null;
    }
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        const updates = await this.client.getUpdates(this.offset, this.params.longPollTimeoutSec);
        for (const update of updates) {
          // Avanza SIEMPRE el offset, incluso para lo que no atendemos (fotos,
          // stickers), para no releerlo en el siguiente ciclo.
          this.offset = Math.max(this.offset, update.updateId + 1);
          if (!this.running) {
            break;
          }
          await this.process(update);
        }
      } catch (error) {
        this.logger.error(
          { err: error, companyId: this.params.companyId },
          'Error en el bucle del bot de Telegram',
        );
      }

      if (this.running) {
        await delay(this.params.pollIntervalMs);
      }
    }
  }

  /**
   * Atiende un update ya normalizado. Público para poder probarlo sin el bucle.
   *
   * Telegram Business: el bot recibe los mensajes de AMBOS lados del chat de la
   * cuenta del dueño. Si escribe el lado del negocio y NO fue el bot, es una
   * persona tomando el control → el agente se calla en ese chat hasta mañana
   * (igual que en WhatsApp por QR).
   */
  async process(update: TelegramIncomingMessage): Promise<void> {
    const { companyId, takeovers, sessions } = this.params;
    const conversationId = conversationIdOf(update);

    if (update.fromBusinessSide) {
      if (!update.sentByBot) {
        await takeovers.pause(companyId, CHANNEL, conversationId);
        // Lo que el cliente escribió y aún esperaba respuesta ya lo atiende la persona.
        this.params.coalescer.cancel(ChatReplyCoalescer.key(companyId, CHANNEL, conversationId));
        this.logger.log(
          { companyId, chatId: conversationId },
          'Una persona del negocio respondió; el agente se pausa en este chat.',
        );
        // Queda en el historial y en la memoria: al retomar, el agente sabe
        // qué se le dijo al cliente.
        if (update.text.length > 0) {
          const recorded = await this.log(update, conversationId, 'human', update.text);
          if (recorded?.message_id) {
            await sessions.append(SellerSessionStore.key(companyId, CHANNEL, conversationId), {
              role: 'assistant',
              content: update.text,
            });
          }
        }
      }
      return;
    }

    if (update.text.length === 0 && !update.voice) {
      return;
    }
    // Una persona tiene este chat: el agente no responde, pero el mensaje queda
    // en el historial y en su memoria (para retomar con contexto).
    // Sin IA propia el negocio tampoco responde: el mensaje solo se registra.
    if (
      (await takeovers.isPaused(companyId, CHANNEL, conversationId)) ||
      !(await this.params.agent.hasOwnAi(companyId))
    ) {
      if (update.text.length > 0) {
        await this.log(update, conversationId, 'customer', update.text);
        const sessionKey = SellerSessionStore.key(companyId, CHANNEL, conversationId);
        await sessions.markDay(sessionKey, todayUtcDate());
        await sessions.append(sessionKey, { role: 'user', content: update.text });
      } else {
        await this.log(update, conversationId, 'customer', VOICE_NOTE_PLACEHOLDER, 'audio');
      }
      return;
    }

    // Nota de voz → se transcribe y se atiende como si la hubiera escrito.
    if (update.text.length === 0 && update.voice) {
      // En silencio (fuera de tema) no se gasta en transcribir.
      const sessionKey = SellerSessionStore.key(companyId, CHANNEL, conversationId);
      if (await this.params.agent.isMuted(sessionKey)) {
        await this.log(update, conversationId, 'customer', VOICE_NOTE_PLACEHOLDER, 'audio');
        return;
      }
      const text = await this.transcribe(update.voice);
      if (!text) {
        await this.log(update, conversationId, 'customer', VOICE_NOTE_PLACEHOLDER, 'audio');
        await this.client.sendMessage(
          update.chatId,
          AUDIO_NOT_UNDERSTOOD_REPLY,
          update.businessConnectionId,
        );
        await this.log(update, conversationId, 'agent', AUDIO_NOT_UNDERSTOOD_REPLY);
        return;
      }
      const recorded = await this.log(update, conversationId, 'customer', text, 'audio');
      await this.enqueue({ ...update, text }, conversationId, recorded?.conversation_id ?? null);
      return;
    }

    if (RESET_COMMANDS.has(update.text.toLowerCase())) {
      await this.log(update, conversationId, 'customer', update.text);
      await this.restart(update, conversationId);
      return;
    }

    const recorded = await this.log(update, conversationId, 'customer', update.text);
    await this.enqueue(update, conversationId, recorded?.conversation_id ?? null);
  }

  /**
   * El cliente reinicia la conversación (/reiniciar): saludo que presenta al
   * agente. Se atiende al instante, sin esperar la ráfaga.
   */
  private async restart(update: TelegramIncomingMessage, conversationId: string): Promise<void> {
    const { companyId, agent, sessions, coalescer } = this.params;
    const sessionKey = SellerSessionStore.key(companyId, CHANNEL, conversationId);
    // En silencio por fuera de tema, reiniciar no sirve para saltarse el filtro.
    if (await agent.isMuted(sessionKey)) {
      return;
    }
    coalescer.cancel(ChatReplyCoalescer.key(companyId, CHANNEL, conversationId));
    await sessions.reset(sessionKey);
    const greeting = await agent.greeting(companyId);
    await sessions.markDay(sessionKey, todayUtcDate());
    await this.client.sendMessage(update.chatId, greeting, update.businessConnectionId);
    await this.log(update, conversationId, 'agent', greeting);
  }

  /**
   * Guarda el mensaje en la memoria del agente y lo suma a la ráfaga del chat:
   * el agente responde UNA vez, cuando el cliente deja de escribir.
   */
  private async enqueue(
    update: TelegramIncomingMessage,
    conversationId: string,
    conversationDbId: number | null,
  ): Promise<void> {
    const { companyId, sessions, coalescer } = this.params;
    const sessionKey = SellerSessionStore.key(companyId, CHANNEL, conversationId);
    await this.client.sendTyping(update.chatId, update.businessConnectionId);
    const firstOfDay = await sessions.markDay(sessionKey, todayUtcDate());
    await sessions.append(sessionKey, { role: 'user', content: update.text });
    this.params.chatLog.typing(companyId, conversationDbId, true);
    coalescer.submit<PendingCustomerMessage>(
      ChatReplyCoalescer.key(companyId, CHANNEL, conversationId),
      { update, firstOfDay, conversationDbId, receivedAt: Date.now() },
      (batch, context) => this.respond(conversationId, batch, context),
      burstGraceMs(update.text),
    );
  }

  /** Registra un mensaje del chat en el historial (nunca lanza). */
  private log(
    update: TelegramIncomingMessage,
    conversationId: string,
    author: MessageAuthor,
    text: string,
    kind: MessageKind = 'text',
    photo?: ProductPhoto,
  ): Promise<RecordedChatMessage | null> {
    return this.params.chatLog.record({
      companyId: this.params.companyId,
      channel: CHANNEL,
      chatId: conversationId,
      author,
      text,
      kind,
      // Solo el mensaje entrante tiene un id propio en Telegram.
      externalMessageId:
        author === 'agent' || !update.messageId ? null : `${update.chatId}:${update.messageId}`,
      // Del lado del negocio, el remitente es la persona del negocio, no el cliente.
      customerDisplayName: author === 'customer' ? update.senderName : null,
      channelAccount: this.params.botUsername ? `@${this.params.botUsername}` : null,
      telegramBusinessConnectionId: update.businessConnectionId ?? null,
      ...(photo ? { mediaPath: photo.path, productId: photo.product_id } : {}),
    });
  }

  private async transcribe(voice: { fileId: string; mimeType: string }): Promise<string | null> {
    const file = await this.client.downloadFile(voice.fileId);
    if (!file) {
      return null;
    }
    return this.params.agent.transcribeAudio({
      companyId: this.params.companyId,
      data: file.data,
      mime_type: voice.mimeType,
    });
  }

  /** Responde una ráfaga completa del cliente con un solo mensaje. */
  private async respond(
    conversationId: string,
    batch: PendingCustomerMessage[],
    context: BurstContext,
  ): Promise<BurstOutcome> {
    const { companyId, agent, sessions, ownerChatId, takeovers, chatLog } = this.params;
    const last = batch[batch.length - 1];
    const update = last.update;
    const businessConnectionId = update.businessConnectionId;
    const conversationDbId = batch.find((item) => item.conversationDbId)?.conversationDbId ?? null;
    // La clave de sesión incluye el negocio para no cruzar conversaciones entre
    // bots distintos que compartan el proceso.
    const sessionKey = SellerSessionStore.key(companyId, CHANNEL, conversationId);
    let stillTyping = false;
    // "escribiendo…" se mantiene vivo mientras la IA piensa.
    const typingTimer = setInterval(() => {
      void this.client.sendTyping(update.chatId, businessConnectionId);
    }, TELEGRAM_TYPING_REFRESH_MS);

    try {
      // Una persona tomó el chat mientras el cliente escribía: no se responde.
      if (await takeovers.isPaused(companyId, CHANNEL, conversationId)) {
        return 'done';
      }

      await this.client.sendTyping(update.chatId, businessConnectionId);
      // La memoria ya tiene todos los mensajes de la ráfaga: el modelo los lee
      // juntos (turnos seguidos del cliente se unen en uno).
      const turns = await sessions.history(sessionKey);

      const result = await agent.handleMessage(
        {
          companyId,
          channel: CHANNEL,
          chatId: update.chatId,
          chatDisplayName: update.senderName,
          channelAccount: this.params.botUsername ? `@${this.params.botUsername}` : undefined,
          conversation: sessionKey,
        },
        turns,
        {
          firstMessageOfDay: batch.some((item) => item.firstOfDay),
          signal: context.signal,
          onCommit: () => context.commit(),
          receivedAt: batch[0].receivedAt,
          ...(this.params.photos
            ? {
                photosSentToday: (): Promise<Set<number>> =>
                  chatLog.photosSentToday(companyId, CHANNEL, conversationId),
              }
            : {}),
        },
      );

      // Mientras la IA pensaba, una persona pudo tomar el chat: no la pisamos.
      if (await takeovers.isPaused(companyId, CHANNEL, conversationId)) {
        return 'done';
      }

      // En silencio y el mensaje tampoco era del negocio: no se responde nada.
      if (result.silent) {
        return 'done';
      }

      // El cliente siguió escribiendo: se responde a TODO junto (si nada
      // irreversible pasó en esta vuelta, como cerrar un pedido).
      if (result.aborted || (context.superseded() && result.orders.length === 0)) {
        // Sigue "escribiendo…" si la respuesta a todo viene enseguida.
        stillTyping = context.superseded();
        return 'discarded';
      }
      // Desde aquí se envía: un mensaje nuevo ya no cancela esta respuesta.
      context.commit();

      await sessions.append(sessionKey, { role: 'assistant', content: result.reply });
      const photos = this.params.photos;
      let undelivered = false;
      const delivered = await deliverReply(
        result.reply,
        photos ? result.images : [],
        {
          sendText: async (text) => {
            const sent = await this.client.sendMessage(update.chatId, text, businessConnectionId);
            undelivered ||= sent === false;
          },
          sendImage: async (photo, caption) => {
            const file = await photos?.read(photo.path);
            if (!file) {
              return false;
            }
            return this.client.sendPhoto({
              chatId: update.chatId,
              photo: file,
              caption,
              businessConnectionId,
            });
          },
        },
        (photo, error) =>
          this.logger.warn(
            { err: error, productId: photo.product_id },
            'No se pudo enviar la foto.',
          ),
      );
      for (const photo of delivered.sentPhotos) {
        await this.log(update, conversationId, 'agent', photoLogText(photo), 'image', photo);
      }
      await this.log(update, conversationId, 'agent', result.reply);
      if (undelivered) {
        await this.params.pending?.flagError(sessionKey, 'send_failed');
      }

      // Avisa al dueño de cada pedido cerrado, deduplicando: si el modelo cerró el
      // mismo pedido dos veces (doble "sí"), solo se notifica una vez.
      for (const order of result.orders) {
        const signature = orderSignature(order);
        if (!(await sessions.rememberOrder(sessionKey, signature))) {
          this.logger.log({ signature }, 'Pedido duplicado (doble cierre); no se re-notifica.');
          continue;
        }
        if (ownerChatId) {
          await this.client.sendMessage(ownerChatId, formatOrderForOwner(order));
        } else {
          this.logger.log(
            { companyId, total: order.total, lines: order.items.length },
            'Pedido cerrado; el negocio no configuró chat del dueño (solo log).',
          );
        }
      }
      // Avisos para el negocio (cancelación, solicitud sobre un pedido tomado).
      for (const notice of result.notices ?? []) {
        if (ownerChatId) {
          await this.client.sendMessage(ownerChatId, notice);
        } else {
          this.logger.log({ companyId, notice }, 'Aviso al negocio sin chat del dueño (solo log).');
        }
      }
      return 'done';
    } catch (error) {
      if (!context.signal.aborted) {
        await this.params.pending?.flagError(sessionKey, 'exception');
      }
      throw error;
    } finally {
      clearInterval(typingTimer);
      if (!stillTyping) {
        chatLog.typing(companyId, conversationDbId, false);
      }
    }
  }
}

/**
 * Id de la conversación para sesión y toma de control. Los chats de la cuenta
 * Business van aparte (`b:`) de los chats directos con el bot, aunque el
 * cliente sea el mismo.
 */
export const conversationIdOf = (update: TelegramIncomingMessage): string =>
  update.businessConnectionId ? `b:${update.chatId}` : update.chatId;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

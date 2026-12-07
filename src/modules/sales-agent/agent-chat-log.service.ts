import { Injectable, Logger } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

import { RealtimeGateway } from '@/modules/realtime/realtime.gateway';

import type { MessageAuthor, MessageKind } from './entities/sales-bot-message.entity';
import { previewOf } from './internal/chat-platform';

/** Tope del texto de un mensaje registrado (los canales trocean más allá). */
export const CHAT_MESSAGE_MAX_LENGTH = 8000;

export interface RecordChatMessageInput {
  companyId: number;
  /** Canal interno de la sesión (`telegram`, `whatsapp`, `whatsapp-web`). */
  channel: string;
  /** Id del chat tal como lo guarda la sesión (`b:<id>` en Telegram Business). */
  chatId: string;
  author: MessageAuthor;
  text: string;
  kind?: MessageKind;
  /** Persona del negocio que escribió (solo `human`). */
  authorUserId?: number | null;
  authorName?: string | null;
  /** Id del mensaje en el canal: registrar dos veces el mismo no duplica. */
  externalMessageId?: string | null;
  /** Datos del cliente que trae el canal (se guardan si llegan). */
  customerDisplayName?: string | null;
  customerPhone?: string | null;
  channelAccount?: string | null;
  telegramBusinessConnectionId?: string | null;
  /** Foto enviada (solo `kind: 'image'`): ruta en el almacenamiento y producto. */
  mediaPath?: string | null;
  productId?: number | null;
}

export interface RecordedChatMessage {
  conversation_id: number;
  /** `null` si el mensaje ya estaba registrado (mismo id externo). */
  message_id: number | null;
}

/**
 * Registro de los mensajes de los chats del agente (Agente → Chats).
 *
 * Lo llaman los canales con cada mensaje del cliente, cada respuesta del
 * agente y lo que escribe una persona del negocio. Es OBSERVACIÓN: un fallo
 * aquí nunca debe cortar la atención al cliente, por eso `record` no lanza.
 *
 * Escribe con SQL propio y NO toca `updated_at` de la conversación: esa fecha
 * marca la actividad de la memoria del agente (su vencimiento a las 6 h).
 */
@Injectable()
export class AgentChatLogService {
  private readonly logger = new Logger(AgentChatLogService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly realtime: RealtimeGateway,
  ) {}

  /** Registra un mensaje. Nunca lanza: si falla, deja log y devuelve `null`. */
  async record(input: RecordChatMessageInput): Promise<RecordedChatMessage | null> {
    try {
      return await this.recordOrThrow(input);
    } catch (error) {
      this.logger.warn(
        { err: error, companyId: input.companyId, channel: input.channel },
        'No se pudo registrar el mensaje del chat del agente.',
      );
      return null;
    }
  }

  /** Igual que `record`, pero propaga el error (para el envío desde la app). */
  async recordOrThrow(input: RecordChatMessageInput): Promise<RecordedChatMessage | null> {
    const chatId = input.chatId?.trim() ?? '';
    const text = (input.text ?? '').trim().slice(0, CHAT_MESSAGE_MAX_LENGTH);
    if (!chatId || !text) {
      return null;
    }

    const recorded = await this.dataSource.transaction(async (manager) => {
      const conversationId = await this.upsertConversation(manager, input, chatId);
      const inserted = rowsOf<{ id: string; created_at: Date }>(
        await manager.query(
          `INSERT INTO sales_bot_messages
             (company_id, conversation_id, author, author_user_id, author_name, kind, text,
              external_message_id, media_path, product_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT (conversation_id, external_message_id)
             WHERE external_message_id IS NOT NULL
             DO NOTHING
           RETURNING id, created_at`,
          [
            String(input.companyId),
            String(conversationId),
            input.author,
            input.authorUserId ? String(input.authorUserId) : null,
            input.authorName?.trim().slice(0, 120) || null,
            input.kind ?? 'text',
            text,
            input.externalMessageId?.trim().slice(0, 160) || null,
            input.mediaPath?.trim().slice(0, 512) || null,
            input.productId ? String(input.productId) : null,
          ],
        ),
      )[0];
      if (!inserted) {
        return { conversation_id: conversationId, message_id: null };
      }
      // Solo avanza la vista previa: un mensaje viejo que llega tarde no la pisa.
      await manager.query(
        `UPDATE sales_bot_conversations
            SET last_message_at = $2,
                last_message_preview = $3,
                last_message_author = $4
          WHERE id = $1
            AND (last_message_at IS NULL OR last_message_at <= $2)`,
        [String(conversationId), inserted.created_at, previewOf(text), input.author],
      );
      return { conversation_id: conversationId, message_id: Number(inserted.id) };
    });

    if (recorded.message_id !== null) {
      this.notify(input.companyId, recorded.conversation_id, 'message');
    }
    return recorded;
  }

  /**
   * Productos cuya foto el agente ya envió HOY (hora Colombia) en este chat:
   * no se repiten. Nunca lanza (ante un error, no bloquea ninguna foto).
   */
  async photosSentToday(companyId: number, channel: string, chatId: string): Promise<Set<number>> {
    try {
      const rows = rowsOf<{ product_id: string }>(
        await this.dataSource.query(
          `SELECT DISTINCT m.product_id
             FROM sales_bot_messages m
             JOIN sales_bot_conversations c ON c.id = m.conversation_id
            WHERE c.company_id = $1
              AND c.channel = $2
              AND c.chat_id = $3
              AND m.kind = 'image'
              AND m.product_id IS NOT NULL
              AND m.created_at >= date_trunc('day', now() AT TIME ZONE 'America/Bogota')
                                   AT TIME ZONE 'America/Bogota'`,
          [String(companyId), channel, chatId],
        ),
      );
      return new Set(rows.map((row) => Number(row.product_id)));
    } catch (error) {
      this.logger.warn({ err: error, companyId }, 'No se pudieron leer las fotos ya enviadas.');
      return new Set();
    }
  }

  /** Avisa en tiempo real que cambió un chat (mensaje nuevo o control). */
  notify(companyId: number, conversationId: number, reason: 'message' | 'control'): void {
    try {
      this.realtime.emitAgentChatsChanged(companyId, { conversation_id: conversationId, reason });
    } catch (error) {
      this.logger.warn({ err: error, companyId }, 'No se pudo emitir agent-chats:changed.');
    }
  }

  /** Avisa en tiempo real que el agente está (o dejó de estar) escribiendo. */
  typing(companyId: number, conversationId: number | null | undefined, active: boolean): void {
    if (!conversationId) {
      return;
    }
    try {
      this.realtime.emitAgentChatsTyping(companyId, { conversation_id: conversationId, active });
    } catch (error) {
      this.logger.warn({ err: error, companyId }, 'No se pudo emitir agent-chats:typing.');
    }
  }

  /**
   * Crea la conversación si no existe (un mensaje puede llegar antes que la
   * memoria del agente, p. ej. con el chat en manos de una persona) y guarda los
   * datos del cliente que traiga el canal, sin borrar los que ya había.
   */
  private async upsertConversation(
    manager: EntityManager,
    input: RecordChatMessageInput,
    chatId: string,
  ): Promise<number> {
    const phone = input.customerPhone?.replace(/\D/g, '').slice(0, 32) || null;
    const rows = rowsOf<{ id: string }>(
      await manager.query(
        `INSERT INTO sales_bot_conversations
           (company_id, channel, chat_id, customer_display_name, customer_phone,
            channel_account, telegram_business_connection_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (company_id, channel, chat_id) DO UPDATE SET
           customer_display_name = COALESCE(EXCLUDED.customer_display_name, sales_bot_conversations.customer_display_name),
           customer_phone = COALESCE(EXCLUDED.customer_phone, sales_bot_conversations.customer_phone),
           channel_account = COALESCE(EXCLUDED.channel_account, sales_bot_conversations.channel_account),
           telegram_business_connection_id = COALESCE(
             EXCLUDED.telegram_business_connection_id,
             sales_bot_conversations.telegram_business_connection_id
           )
         RETURNING id`,
        [
          String(input.companyId),
          input.channel,
          chatId,
          input.customerDisplayName?.trim().slice(0, 160) || null,
          phone,
          input.channelAccount?.trim().slice(0, 120) || null,
          input.telegramBusinessConnectionId?.trim().slice(0, 160) || null,
        ],
      ),
    );
    const id = Number(rows[0]?.id);
    if (!Number.isFinite(id) || id <= 0) {
      throw new Error('No se pudo crear la conversación del chat.');
    }
    return id;
  }
}

/**
 * `manager.query` devuelve filas planas en un INSERT/SELECT, pero una tupla
 * `[filas, cantidad]` en UPDATE/DELETE. Normaliza a filas.
 */
export const rowsOf = <T>(result: unknown): T[] => {
  if (!Array.isArray(result)) {
    return [];
  }
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') {
    return result[0] as T[];
  }
  return result as T[];
};

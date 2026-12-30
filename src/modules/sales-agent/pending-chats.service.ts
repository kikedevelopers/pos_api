import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { AgentChatLogService, rowsOf } from './agent-chat-log.service';
import type {
  PendingChatReason,
  PendingChatStatus,
} from './entities/sales-agent-pending-chat.entity';
import { platformOfChannel, type ChatPlatform } from './internal/chat-platform';
import type { AgentFailure } from './internal/pending-chats';
import type { SessionKey } from './internal/session-store';

export const PENDING_CHATS_LIMIT = 200;

export interface PendingChatView {
  id: number;
  conversation_id: number;
  platform: ChatPlatform;
  display_name: string | null;
  phone: string | null;
  reason: PendingChatReason;
  status: PendingChatStatus;
  detail: string | null;
  send_after: string | null;
  flagged_at: string;
  last_message: string | null;
}

interface PendingRow {
  id: string;
  conversation_id: string;
  channel: string;
  chat_id: string;
  customer_display_name: string | null;
  customer_phone: string | null;
  last_message_preview: string | null;
  reason: PendingChatReason;
  status: PendingChatStatus;
  detail: string | null;
  send_after: Date | null;
  flagged_at: Date;
}

/**
 * Agente → Pendientes: qué chats quedaron sin atender. Los métodos que llama la
 * atención al cliente (`flagError`, `scheduleFollowUp`, `markAnswered`) nunca
 * lanzan: registrar un pendiente no puede cortar una respuesta.
 */
@Injectable()
export class PendingChatsService {
  private readonly logger = new Logger(PendingChatsService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly chatLog: AgentChatLogService,
  ) {}

  /** El agente falló: lo tiene que atender una persona. */
  async flagError(key: SessionKey, failure: AgentFailure): Promise<void> {
    await this.safely(key, async () =>
      this.dataSource.query(
        `INSERT INTO sales_agent_pending_chats (company_id, conversation_id, reason, status, detail)
         SELECT c.company_id, c.id, 'agent_error', 'manual', $4
           FROM sales_bot_conversations c
          WHERE c.company_id = $1 AND c.channel = $2 AND c.chat_id = $3
         ON CONFLICT (conversation_id) WHERE status IN ('scheduled', 'manual')
         DO UPDATE SET reason = 'agent_error', status = 'manual', detail = EXCLUDED.detail,
                       send_after = NULL, flagged_at = now()
         RETURNING conversation_id`,
        [String(key.companyId), key.channel, key.chatId, failure],
      ),
    );
  }

  /**
   * Quiso pedir con el negocio cerrado: se le saludará en `sendAfter`. Un chat
   * que ya espera a una persona no vuelve a manos del agente.
   */
  async scheduleFollowUp(key: SessionKey, sendAfter: Date): Promise<void> {
    await this.safely(key, async () =>
      this.dataSource.query(
        `INSERT INTO sales_agent_pending_chats
           (company_id, conversation_id, reason, status, send_after)
         SELECT c.company_id, c.id, 'after_hours', 'scheduled', $4
           FROM sales_bot_conversations c
          WHERE c.company_id = $1 AND c.channel = $2 AND c.chat_id = $3
         ON CONFLICT (conversation_id) WHERE status IN ('scheduled', 'manual')
         DO UPDATE SET send_after = EXCLUDED.send_after, flagged_at = now()
           WHERE sales_agent_pending_chats.status = 'scheduled'
         RETURNING conversation_id`,
        [String(key.companyId), key.channel, key.chatId, sendAfter],
      ),
    );
  }

  /**
   * El agente respondió bien. Cierra los fallos anteriores; con el negocio
   * abierto cierra también lo pendiente por horario (ya lo están atendiendo).
   */
  async markAnswered(key: SessionKey, options: { businessOpen: boolean }): Promise<void> {
    await this.safely(key, async () =>
      this.dataSource.query(
        `UPDATE sales_agent_pending_chats p
            SET status = 'resolved', closed_at = now()
           FROM sales_bot_conversations c
          WHERE c.id = p.conversation_id
            AND c.company_id = $1 AND c.channel = $2 AND c.chat_id = $3
            AND p.status IN ('scheduled', 'manual')
            AND ($4::boolean OR p.reason <> 'after_hours')
         RETURNING p.conversation_id`,
        [String(key.companyId), key.channel, key.chatId, options.businessOpen],
      ),
    );
  }

  async list(companyId: number): Promise<PendingChatView[]> {
    const rows = rowsOf<PendingRow>(
      await this.dataSource.query(
        `SELECT p.id, p.conversation_id, c.channel, c.chat_id, c.customer_display_name,
                c.customer_phone, c.last_message_preview, p.reason, p.status, p.detail,
                p.send_after, p.flagged_at
           FROM sales_agent_pending_chats p
           JOIN sales_bot_conversations c ON c.id = p.conversation_id
          WHERE p.company_id = $1 AND p.status IN ('scheduled', 'manual')
          ORDER BY (p.status = 'manual') DESC, p.flagged_at DESC
          LIMIT $2`,
        [String(companyId), PENDING_CHATS_LIMIT],
      ),
    );
    return rows.flatMap((row) => {
      const platform = platformOfChannel(row.channel);
      if (!platform) {
        return [];
      }
      return [
        {
          id: Number(row.id),
          conversation_id: Number(row.conversation_id),
          platform,
          display_name: row.customer_display_name,
          phone: row.customer_phone,
          reason: row.reason,
          status: row.status,
          detail: row.detail,
          send_after: row.send_after ? new Date(row.send_after).toISOString() : null,
          flagged_at: new Date(row.flagged_at).toISOString(),
          last_message: row.last_message_preview,
        },
      ];
    });
  }

  /** Los que esperan a una persona (contador del menú). */
  async manualCount(companyId: number): Promise<number> {
    const rows = rowsOf<{ count: string }>(
      await this.dataSource.query(
        `SELECT COUNT(*) AS count FROM sales_agent_pending_chats
          WHERE company_id = $1 AND status = 'manual'`,
        [String(companyId)],
      ),
    );
    return Number(rows[0]?.count ?? 0);
  }

  /** Una persona lo da por atendido (o cancela el saludo programado). */
  async resolve(companyId: number, id: number): Promise<void> {
    const rows = rowsOf<{ conversation_id: string }>(
      await this.dataSource.query(
        `UPDATE sales_agent_pending_chats
            SET status = 'resolved', closed_at = now()
          WHERE id = $1 AND company_id = $2 AND status IN ('scheduled', 'manual')
         RETURNING conversation_id`,
        [String(id), String(companyId)],
      ),
    );
    const conversationId = rows[0]?.conversation_id;
    if (!conversationId) {
      throw new NotFoundException('Ese pendiente ya no existe.');
    }
    this.chatLog.notify(companyId, Number(conversationId), 'control');
  }

  private async safely(key: SessionKey, run: () => Promise<unknown>): Promise<void> {
    try {
      for (const row of rowsOf<{ conversation_id: string }>(await run())) {
        this.chatLog.notify(key.companyId, Number(row.conversation_id), 'control');
      }
    } catch (error) {
      this.logger.warn(
        { err: error, companyId: key.companyId, channel: key.channel },
        'No se pudo actualizar el pendiente del chat.',
      );
    }
  }
}

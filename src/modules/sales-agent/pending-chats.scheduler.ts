import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource } from 'typeorm';

import { nowBogota } from '@/common/utils/dayjs';
import type { BusinessHours } from '@/modules/companies/entities/business-hours.type';
import { SalesAgentAccessService } from '@/modules/sales-agent-access/sales-agent-access.service';

import { AgentChatLogService, rowsOf } from './agent-chat-log.service';
import { AgentChatsService } from './agent-chats.service';
import { AUTO_REPLY_WINDOW_MS } from './channels/whatsapp/whatsapp-handler.service';
import { WhatsappWindowService } from './channels/whatsapp/whatsapp-window.service';
import { takeoverChannelOf } from './internal/chat-platform';
import { timeOfDayFromHour } from './internal/greeting';
import { FOLLOW_UP_DELAY_MS, followUpSendAt, openingGreeting } from './internal/pending-chats';
import { SELLER_ASSISTANT_NAME } from './internal/seller-prompt';
import { SellerSessionStore } from './internal/session-store';
import { SalesBotSettingsService } from './sales-bot-settings.service';
import { SalesBotTakeoverService } from './sales-bot-takeover.service';

/** Saludos que se envían por pasada (la siguiente corre al minuto). */
export const PENDING_SEND_BATCH = 50;
/** Un mensaje del cliente sin respuesta pasado este tiempo queda pendiente. */
export const NO_REPLY_MINUTES = 3;

interface DueRow {
  id: string;
  company_id: string;
  conversation_id: string;
  send_after: Date;
  channel: string;
  chat_id: string;
  telegram_business_connection_id: string | null;
  muted_at: Date | null;
  business_name: string | null;
  business_hours: BusinessHours | null;
}

/**
 * Cada minuto: (1) cierra lo que una persona ya contestó, (2) recoge los
 * mensajes que quedaron sin respuesta (caída, reinicio) y (3) envía los saludos
 * de "ya abrimos" que vencieron.
 */
@Injectable()
export class PendingChatsScheduler {
  private readonly logger = new Logger(PendingChatsScheduler.name);
  private running = false;

  constructor(
    private readonly dataSource: DataSource,
    private readonly chats: AgentChatsService,
    private readonly chatLog: AgentChatLogService,
    private readonly settings: SalesBotSettingsService,
    private readonly takeovers: SalesBotTakeoverService,
    private readonly windows: WhatsappWindowService,
    private readonly sessions: SellerSessionStore,
    private readonly access: SalesAgentAccessService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE, { name: 'sales-agent-pending-chats' })
  async tick(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      await this.resolveAttended();
      await this.collectUnanswered();
      await this.sendDue();
    } catch (error) {
      this.logger.error({ err: error }, 'Falló la revisión de chats pendientes.');
    } finally {
      this.running = false;
    }
  }

  /**
   * Cierra lo que ya contestó una persona. Lo que sale pegado al mensaje del
   * cliente es la bienvenida automática de WhatsApp Business, no una persona.
   */
  async resolveAttended(): Promise<void> {
    const rows = rowsOf<{ company_id: string; conversation_id: string }>(
      await this.dataSource.query(
        `UPDATE sales_agent_pending_chats p
            SET status = 'resolved', closed_at = now()
          WHERE p.status IN ('scheduled', 'manual')
            AND EXISTS (
              SELECT 1 FROM sales_bot_messages m
               WHERE m.conversation_id = p.conversation_id
                 AND m.created_at > p.flagged_at
                 AND (
                   (p.reason = 'no_reply' AND m.author = 'agent')
                   OR (m.author = 'human' AND (
                     m.author_user_id IS NOT NULL
                     OR NOT EXISTS (
                       SELECT 1 FROM sales_bot_messages q
                        WHERE q.conversation_id = m.conversation_id
                          AND q.author = 'customer'
                          AND q.created_at BETWEEN m.created_at - ($1 * interval '1 millisecond')
                                               AND m.created_at + interval '2 seconds'
                     )
                   ))
                 )
            )
         RETURNING p.company_id, p.conversation_id`,
        [AUTO_REPLY_WINDOW_MS],
      ),
    );
    this.notifyAll(rows);
  }

  /** Último mensaje del cliente sin respuesta y sin nadie al mando. */
  async collectUnanswered(): Promise<void> {
    const rows = rowsOf<{ company_id: string; conversation_id: string }>(
      await this.dataSource.query(
        `INSERT INTO sales_agent_pending_chats (company_id, conversation_id, reason, status)
         SELECT c.company_id, c.id, 'no_reply', 'manual'
           FROM sales_bot_conversations c
           JOIN companies co ON co.id = c.company_id AND co.sales_agent_enabled = true
           JOIN sales_bot_configs cfg
             ON cfg.company_id = c.company_id AND cfg.channel = c.channel AND cfg.enabled = true
          WHERE c.last_message_author = 'customer'
            AND c.last_message_at < now() - ($1 * interval '1 minute')
            AND c.last_message_at > now() - interval '24 hours'
            AND c.muted_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM sales_bot_takeovers t
               WHERE t.company_id = c.company_id AND t.channel = c.channel
                 AND t.chat_id = c.chat_id AND (t.mode = 'manual' OR t.paused_until > now())
            )
            AND NOT EXISTS (
              SELECT 1 FROM sales_agent_pending_chats p
               WHERE p.conversation_id = c.id
                 AND (p.status IN ('scheduled', 'manual') OR p.flagged_at >= c.last_message_at)
            )
         ON CONFLICT (conversation_id) WHERE status IN ('scheduled', 'manual') DO NOTHING
         RETURNING company_id, conversation_id`,
        [NO_REPLY_MINUTES],
      ),
    );
    this.notifyAll(rows);
  }

  async sendDue(now: Date = new Date()): Promise<void> {
    const due = rowsOf<DueRow>(
      await this.dataSource.query(
        `SELECT p.id, p.company_id, p.conversation_id, p.send_after, c.channel, c.chat_id,
                c.telegram_business_connection_id, c.muted_at,
                co.name AS business_name, co.business_hours
           FROM sales_agent_pending_chats p
           JOIN sales_bot_conversations c ON c.id = p.conversation_id
           JOIN companies co ON co.id = p.company_id
          WHERE p.status = 'scheduled' AND p.send_after <= $1
          ORDER BY p.send_after ASC
          LIMIT $2`,
        [now, PENDING_SEND_BATCH],
      ),
    );
    for (const row of due) {
      try {
        await this.followUp(row, now);
      } catch (error) {
        this.logger.error({ err: error, pendingId: row.id }, 'No se pudo atender un pendiente.');
        await this.move(row, 'manual', 'send_failed');
      }
    }
  }

  private async followUp(row: DueRow, now: Date): Promise<void> {
    const companyId = Number(row.company_id);
    if (!(await this.access.isEnabled(companyId))) {
      return this.move(row, 'manual', 'agent_disabled');
    }
    const settings = await this.settings.get(companyId);
    if (!settings.after_hours_follow_up_enabled) {
      return this.move(row, 'manual', 'follow_up_disabled');
    }
    // El dueño cambió el horario y ahora está cerrado: se reprograma.
    const next = followUpSendAt(row.business_hours, now);
    if (next) {
      await this.dataSource.query(
        `UPDATE sales_agent_pending_chats SET send_after = $2 WHERE id = $1`,
        [row.id, next],
      );
      return;
    }
    if (row.muted_at || (await this.wroteSince(row))) {
      return this.move(row, 'resolved', null);
    }
    const channel = takeoverChannelOf(row.channel);
    if (await this.takeovers.isPaused(companyId, channel, row.chat_id)) {
      return this.move(row, 'manual', 'taken_by_person');
    }
    if (channel === 'whatsapp' && !(await this.windows.isOpen(companyId, row.chat_id))) {
      return this.move(row, 'manual', 'window_closed');
    }

    // Se marca ANTES de enviar: dos pasadas nunca saludan dos veces.
    const claimed = rowsOf(
      await this.dataSource.query(
        `UPDATE sales_agent_pending_chats SET status = 'sent', closed_at = now()
          WHERE id = $1 AND status = 'scheduled' RETURNING id`,
        [row.id],
      ),
    );
    if (claimed.length === 0) {
      return;
    }

    const text = openingGreeting({
      businessName: row.business_name?.trim() || 'nuestro negocio',
      assistantName: settings.bot_name || SELLER_ASSISTANT_NAME,
      timeOfDay: timeOfDayFromHour(nowBogota().hour()),
    });
    await this.chats.deliverText(companyId, row, text);

    const key = SellerSessionStore.key(companyId, row.channel, row.chat_id);
    await this.sessions.markDay(key, nowBogota().format('YYYY-MM-DD'));
    await this.sessions.append(key, { role: 'assistant', content: text });
    await this.chatLog.record({
      companyId,
      channel: row.channel,
      chatId: row.chat_id,
      author: 'agent',
      text,
    });
  }

  /** ¿Escribió después de que el negocio abrió? Entonces ya lo están atendiendo. */
  private async wroteSince(row: DueRow): Promise<boolean> {
    const opening = new Date(new Date(row.send_after).getTime() - FOLLOW_UP_DELAY_MS);
    const rows = rowsOf(
      await this.dataSource.query(
        `SELECT 1 FROM sales_bot_messages
          WHERE conversation_id = $1 AND author = 'customer' AND created_at >= $2 LIMIT 1`,
        [row.conversation_id, opening],
      ),
    );
    return rows.length > 0;
  }

  private async move(
    row: DueRow,
    status: 'manual' | 'resolved',
    detail: string | null,
  ): Promise<void> {
    await this.dataSource.query(
      `UPDATE sales_agent_pending_chats
          SET status = $2, detail = $3, send_after = NULL,
              closed_at = CASE WHEN $2 = 'resolved' THEN now() END
        WHERE id = $1`,
      [row.id, status, detail],
    );
    this.notifyAll([row]);
  }

  private notifyAll(rows: Array<{ company_id: string; conversation_id: string }>): void {
    for (const row of rows) {
      this.chatLog.notify(Number(row.company_id), Number(row.conversation_id), 'control');
    }
  }
}

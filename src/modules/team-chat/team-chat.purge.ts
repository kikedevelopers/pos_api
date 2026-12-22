import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource } from 'typeorm';

import { APP_TIMEZONE } from '@/common/utils/dayjs';
import { ProductImageStorageService } from '@/modules/product-images/product-image-storage.service';

import { TEAM_CHAT_RETENTION_DAYS } from './team-chat.constants';

export const PURGE_TEAM_CHAT_CRON = '30 3 * * *';
export const PURGE_BATCH_SIZE = 500;

interface ExpiredRow {
  id: string;
  attachment_path: string | null;
}

/**
 * Borra de la base y del bucket los mensajes con más de 90 días. La fila solo
 * se borra cuando su archivo ya no está: si el bucket falla, se reintenta
 * mañana en vez de dejar un archivo huérfano.
 */
@Injectable()
export class TeamChatPurge {
  private readonly logger = new Logger(TeamChatPurge.name);
  private running = false;

  constructor(
    private readonly dataSource: DataSource,
    private readonly storage: ProductImageStorageService,
  ) {}

  @Cron(PURGE_TEAM_CHAT_CRON, { name: 'purge-team-chat', timeZone: APP_TIMEZONE })
  async handleDailyPurge(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      const purged = await this.execute();
      if (purged > 0) {
        this.logger.log(`Chats: ${purged} mensaje(s) vencidos borrados.`);
      }
    } catch (error) {
      this.logger.error({ err: error }, 'Falló la limpieza de los chats.');
    } finally {
      this.running = false;
    }
  }

  async execute(): Promise<number> {
    let total = 0;
    let lastId = '0';
    for (;;) {
      // Una respuesta vence con el mensaje que abrió su hilo, aunque sea reciente.
      const rows = await this.dataSource.query<ExpiredRow[]>(
        `SELECT m.id, m.attachment_path FROM team_messages m
          WHERE m.id > $1
            AND (m.created_at <= now() - interval '${TEAM_CHAT_RETENTION_DAYS} days'
              OR EXISTS (SELECT 1 FROM team_messages root WHERE root.id = m.thread_root_id
                   AND root.created_at <= now() - interval '${TEAM_CHAT_RETENTION_DAYS} days')
              OR (m.thread_root_id IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM team_messages root WHERE root.id = m.thread_root_id)))
          ORDER BY m.id
          LIMIT ${PURGE_BATCH_SIZE}`,
        [lastId],
      );
      if (rows.length === 0) {
        break;
      }
      lastId = rows[rows.length - 1].id;
      const removable: string[] = [];
      for (const row of rows) {
        if (row.attachment_path === null || (await this.storage.remove(row.attachment_path))) {
          removable.push(row.id);
        }
      }
      if (removable.length > 0) {
        await this.dataSource.query('DELETE FROM team_messages WHERE id = ANY($1::bigint[])', [
          removable,
        ]);
        total += removable.length;
      }
    }
    if (total > 0) {
      await this.dataSource.query(
        `DELETE FROM team_thread_reads t
          WHERE NOT EXISTS (SELECT 1 FROM team_messages m WHERE m.id = t.root_message_id)`,
      );
      await this.dataSource.query(
        `UPDATE team_conversations c SET last_message_id =
           (SELECT max(m.id) FROM team_messages m WHERE m.conversation_id = c.id)
          WHERE c.last_message_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM team_messages m WHERE m.id = c.last_message_id)`,
      );
    }
    return total;
  }
}

import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource } from 'typeorm';

const PURGE_ALL_EXPIRED_SQL = `DELETE FROM ai_attachments WHERE expires_at <= now()`;

/** Borra cada hora las fotos y PDF vencidos de TODOS los negocios. */
@Injectable()
export class AiAttachmentsScheduler {
  private readonly logger = new Logger(AiAttachmentsScheduler.name);

  constructor(private readonly dataSource: DataSource) {}

  @Cron(CronExpression.EVERY_HOUR, { name: 'purge-ai-attachments' })
  async purgeExpired(): Promise<void> {
    try {
      await this.dataSource.query(PURGE_ALL_EXPIRED_SQL);
    } catch (error) {
      this.logger.error({ err: error }, 'No se pudieron borrar los adjuntos vencidos');
    }
  }
}

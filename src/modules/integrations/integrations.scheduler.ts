import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { DataSource } from 'typeorm';

import { APP_TIMEZONE } from '@/common/utils/dayjs';
import type { IntegrationsConfig } from '@/config/integrations.config';

/** 03:20 hora Colombia, fuera de la operación de los negocios. */
const PURGE_USAGE_CRON = '20 3 * * *';

/** Borra la auditoría de uso de API keys más vieja que la retención configurada. */
@Injectable()
export class IntegrationsScheduler {
  private readonly logger = new Logger(IntegrationsScheduler.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly configService: ConfigService,
  ) {}

  @Cron(PURGE_USAGE_CRON, { name: 'purge-api-key-usage', timeZone: APP_TIMEZONE })
  async purgeOldUsage(): Promise<number> {
    const { usageRetentionDays } =
      this.configService.getOrThrow<IntegrationsConfig>('integrations');
    try {
      const result = await this.dataSource.query<[unknown[], number]>(
        `DELETE FROM api_key_usage_events WHERE created_at < now() - make_interval(days => $1)`,
        [usageRetentionDays],
      );
      const deleted = Array.isArray(result) ? Number(result[1] ?? 0) : 0;
      if (deleted > 0) {
        this.logger.log(`Auditoría de API keys: ${deleted} eventos purgados.`);
      }
      return deleted;
    } catch (error) {
      this.logger.error(
        `No se pudo purgar la auditoría de API keys: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return 0;
    }
  }
}

import { SCHEDULE_CRON_OPTIONS } from '@nestjs/schedule/dist/schedule.constants';
import type { DataSource } from 'typeorm';

import { AiAttachmentsScheduler } from '../ai-attachments.scheduler';
import { AiModule } from '../ai.module';

describe('AiAttachmentsScheduler', () => {
  it('borra solo lo vencido, sin filtrar por negocio', async () => {
    const query = jest.fn().mockResolvedValue([]);
    await new AiAttachmentsScheduler({ query } as unknown as DataSource).purgeExpired();
    expect(query).toHaveBeenCalledWith('DELETE FROM ai_attachments WHERE expires_at <= now()');
  });

  it('un fallo de la BD no tumba el proceso', async () => {
    const query = jest.fn().mockRejectedValue(new Error('sin conexión'));
    await expect(
      new AiAttachmentsScheduler({ query } as unknown as DataSource).purgeExpired(),
    ).resolves.toBeUndefined();
  });

  it('corre cada hora y está registrado en el módulo', () => {
    const options = Reflect.getMetadata(
      SCHEDULE_CRON_OPTIONS,
      AiAttachmentsScheduler.prototype.purgeExpired,
    ) as { cronTime: string };
    expect(options.cronTime).toBe('0 0-23/1 * * *');
    expect(Reflect.getMetadata('providers', AiModule)).toContain(AiAttachmentsScheduler);
  });
});

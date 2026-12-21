import type { DataSource } from 'typeorm';

import { PlatformSettingsService } from '@/modules/platform-settings/platform-settings.service';

import { tryInitDataSource } from './helpers/e2e-db';

/** E2E (BD REAL): la base de datos rechaza valores fuera de límites. */
let ds: DataSource | null = null;

beforeAll(async () => {
  ds = await tryInitDataSource();
});
afterAll(async () => {
  await ds?.destroy();
});

describe('platform_settings (BD real)', () => {
  it.each([
    'trial_days = 5000',
    'trial_days = 0',
    'monthly_price_cop = 0',
    'annual_price_cop = 0',
    'agent_monthly_price_cop = -1',
    'annual_price_cop = monthly_price_cop * 12',
    'id = 2',
  ])('rechaza SET %s', async (assignment) => {
    if (!ds) return;
    await expect(ds.query(`UPDATE platform_settings SET ${assignment}`)).rejects.toThrow(
      /chk_platform_settings/,
    );
  });

  it('cambia, deja historial y rechaza repetir la misma versión (sin persistir)', async () => {
    if (!ds) return;
    const rollback = new Error('rollback');
    await ds
      .transaction(async (manager) => {
        const dataSource = {
          manager,
          getRepository: manager.getRepository.bind(manager),
          transaction: (fn: (m: typeof manager) => unknown) => fn(manager),
        };
        const service = new PlatformSettingsService(
          dataSource as never,
          { notify: jest.fn().mockResolvedValue(undefined) } as never,
        );
        await manager.query('DELETE FROM platform_setting_changes');
        const before = await service.getCurrent();
        const input = {
          trial_days: before.trial_days === 7 ? 8 : 7,
          monthly_price_cop: before.monthly_price_cop,
          annual_price_cop: before.annual_price_cop,
          agent_monthly_price_cop: before.agent_monthly_price_cop,
          expected_version: before.version,
        };
        const after = await service.update(input, { ip_address: 'e2e' });
        expect(after.version).toBe(before.version + 1);
        expect((await service.history(1))[0]).toMatchObject({ version: after.version });
        await expect(service.update(input, { ip_address: 'e2e' })).rejects.toThrow(/cambió/);
        const past = await service.getValuesAt(new Date(Date.now() - 86_400_000), manager);
        expect(past.trial_days).toBe(before.trial_days);
        throw rollback;
      })
      .catch((e: unknown) => {
        if (e !== rollback) throw e;
      });
  });
});

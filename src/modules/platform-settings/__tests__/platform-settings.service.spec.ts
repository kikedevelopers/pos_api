import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
} from '@nestjs/common';

import { PlatformSettingChange } from '../entities/platform-setting-change.entity';
import { PLATFORM_DEFAULTS } from '../platform-settings.constants';
import { PlatformSettingsService } from '../platform-settings.service';

const stored = () => ({ id: 1, ...PLATFORM_DEFAULTS, version: 3, updated_at: new Date() });

function build(row: ReturnType<typeof stored> | null) {
  const settingsRepo = {
    findOne: jest.fn().mockResolvedValue(row),
    save: jest.fn().mockImplementation((value) => Promise.resolve(value)),
  };
  const changesRepo = { save: jest.fn(), find: jest.fn() };
  const manager = {
    getRepository: (entity: unknown) =>
      entity === PlatformSettingChange ? changesRepo : settingsRepo,
  };
  const dataSource = {
    manager,
    getRepository: manager.getRepository,
    transaction: (fn: (m: typeof manager) => unknown) => fn(manager),
  };
  const alerts = { notify: jest.fn().mockResolvedValue(undefined) };
  const service = new PlatformSettingsService(dataSource as never, alerts as never);
  return { service, settingsRepo, changesRepo, alerts };
}

const input = (patch = {}) => ({ ...PLATFORM_DEFAULTS, expected_version: 3, ...patch });
const meta = { ip_address: '10.0.0.1' };

describe('PlatformSettingsService', () => {
  it('cambia el precio, sube la versión, deja historial y avisa', async () => {
    const { service, changesRepo, alerts } = build(stored());

    const result = await service.update(input({ monthly_price_cop: 60_000 }), meta);

    expect(result).toMatchObject({ monthly_price_cop: 60_000, version: 4 });
    expect(changesRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        version: 4,
        previous_values: expect.objectContaining({ monthly_price_cop: 50_000 }),
        new_values: expect.objectContaining({ monthly_price_cop: 60_000 }),
        ip_address: '10.0.0.1',
      }),
    );
    expect(alerts.notify).toHaveBeenCalledTimes(1);
  });

  it('sin cambios no escribe ni avisa', async () => {
    const { service, settingsRepo, alerts } = build(stored());
    await expect(service.update(input(), meta)).resolves.toMatchObject({ version: 3 });
    expect(settingsRepo.save).not.toHaveBeenCalled();
    expect(alerts.notify).not.toHaveBeenCalled();
  });

  it('rechaza una versión vieja (o una petición repetida)', async () => {
    const { service, settingsRepo } = build(stored());
    await expect(
      service.update(input({ trial_days: 30, expected_version: 2 }), meta),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(settingsRepo.save).not.toHaveBeenCalled();
  });

  it.each([{ trial_days: 5000 }, { monthly_price_cop: 0 }, { agent_monthly_price_cop: 1 }])(
    'no guarda valores fuera de límites: %o',
    async (patch) => {
      const { service, settingsRepo } = build(stored());
      await expect(service.update(input(patch), meta)).rejects.toBeInstanceOf(BadRequestException);
      expect(settingsRepo.save).not.toHaveBeenCalled();
    },
  );

  it('no usa una fila alterada por fuera de los límites', async () => {
    const { service } = build({ ...stored(), monthly_price_cop: 0 });
    await expect(service.getCurrent()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('para el registro cae a 7 días si la fila es inválida o no existe', async () => {
    await expect(build(null).service.getTrialDays()).resolves.toBe(7);
    await expect(build({ ...stored(), trial_days: 5000 }).service.getTrialDays()).resolves.toBe(7);
  });

  it('para el registro usa los días configurados', async () => {
    await expect(build({ ...stored(), trial_days: 15 }).service.getTrialDays()).resolves.toBe(15);
  });
});

import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { UpdatePlatformSettingsDto } from '../update-platform-settings.dto';

const valid = {
  trial_days: 7,
  monthly_price_cop: 50_000,
  annual_price_cop: 400_000,
  agent_monthly_price_cop: 50_000,
  expected_version: 1,
};

// Mismas opciones que el ValidationPipe global.
const check = (body: object) =>
  validate(plainToInstance(UpdatePlatformSettingsDto, body, { enableImplicitConversion: true }), {
    whitelist: true,
    forbidNonWhitelisted: true,
  });

describe('UpdatePlatformSettingsDto', () => {
  it('acepta un cuerpo correcto', async () => {
    await expect(check(valid)).resolves.toHaveLength(0);
  });

  it.each([
    ['5000 días', { trial_days: 5000 }],
    ['plan en 0', { monthly_price_cop: 0 }],
    ['agente negativo', { agent_monthly_price_cop: -1 }],
    ['decimales', { annual_price_cop: 400_000.5 }],
    ['null', { trial_days: null }],
    ['texto vacío', { monthly_price_cop: '' }],
    ['campo extra', { id: 2 }],
  ])('rechaza %s', async (_case, patch) => {
    expect((await check({ ...valid, ...patch })).length).toBeGreaterThan(0);
  });

  it('exige todos los campos', async () => {
    expect((await check({})).length).toBe(5);
  });
});

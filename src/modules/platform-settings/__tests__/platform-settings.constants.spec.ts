import { PLATFORM_DEFAULTS, platformValueErrors } from '../platform-settings.constants';

const errorsFor = (patch: Record<string, unknown>) =>
  platformValueErrors({ ...PLATFORM_DEFAULTS, ...patch } as typeof PLATFORM_DEFAULTS);

describe('límites de precios y días de prueba', () => {
  it('los valores de fábrica son válidos', () => {
    expect(platformValueErrors(PLATFORM_DEFAULTS)).toEqual([]);
  });

  it.each([
    ['5000 días gratis', { trial_days: 5000 }],
    ['cero días', { trial_days: 0 }],
    ['días negativos', { trial_days: -1 }],
    ['días con decimales', { trial_days: 7.5 }],
    ['plan mensual en 0', { monthly_price_cop: 0 }],
    ['plan anual en 0', { annual_price_cop: 0 }],
    ['agente en 0', { agent_monthly_price_cop: 0 }],
    ['precio negativo', { monthly_price_cop: -50_000 }],
    ['precio como texto', { monthly_price_cop: '50000' }],
    ['precio NaN', { annual_price_cop: Number.NaN }],
    ['precio desbordado', { annual_price_cop: 10 ** 12 }],
    ['anual igual a 12 meses (ahorro 0)', { annual_price_cop: 600_000 }],
    ['anual más caro que 12 meses', { annual_price_cop: 700_000 }],
    ['anual más barato que un mes', { monthly_price_cop: 100_000, annual_price_cop: 60_000 }],
  ])('rechaza %s', (_case, patch) => {
    expect(errorsFor(patch).length).toBeGreaterThan(0);
  });

  it.each([
    { trial_days: 1 },
    { trial_days: 60 },
    { monthly_price_cop: 60_000 },
    { annual_price_cop: 599_999 },
  ])('acepta el borde %o', (patch) => {
    expect(errorsFor(patch)).toEqual([]);
  });
});

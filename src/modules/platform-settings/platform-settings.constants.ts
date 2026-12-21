/**
 * Valores comerciales del sistema que se ajustan desde kdevs-admin.
 *
 * Los LÍMITES son la defensa: aunque alguien consiguiera escribir, no puede
 * regalar 5.000 días ni dejar un plan en $0. Se validan en el DTO, en el
 * servicio (al escribir y al LEER) y con CHECK en la base de datos (ver la
 * migración, que repite estas cifras).
 */
export interface PlatformValues {
  trial_days: number;
  monthly_price_cop: number;
  annual_price_cop: number;
  agent_monthly_price_cop: number;
}

export type PlatformValueKey = keyof PlatformValues;

export const PLATFORM_LIMITS: Record<PlatformValueKey, { min: number; max: number }> = {
  trial_days: { min: 1, max: 60 },
  monthly_price_cop: { min: 10_000, max: 1_000_000 },
  annual_price_cop: { min: 50_000, max: 12_000_000 },
  agent_monthly_price_cop: { min: 10_000, max: 1_000_000 },
};

export const PLATFORM_VALUE_KEYS = Object.keys(PLATFORM_LIMITS) as PlatformValueKey[];

/** Con lo que nace la tabla. */
export const PLATFORM_DEFAULTS: PlatformValues = {
  trial_days: 7,
  monthly_price_cop: 50_000,
  annual_price_cop: 400_000,
  agent_monthly_price_cop: 50_000,
};

/** Problemas de un juego de valores; vacío = utilizable. */
export function platformValueErrors(values: PlatformValues): string[] {
  const errors = PLATFORM_VALUE_KEYS.filter((key) => {
    const value = values[key];
    const { min, max } = PLATFORM_LIMITS[key];
    return !Number.isInteger(value) || value < min || value > max;
  }).map(
    (key) =>
      `${key} debe ser un entero entre ${PLATFORM_LIMITS[key].min} y ${PLATFORM_LIMITS[key].max}`,
  );
  if (errors.length > 0) {
    return errors;
  }
  // El anual es un descuento sobre doce mensualidades: más barato que pagar
  // mes a mes, ni más barato que un solo mes (un cero de menos al teclear).
  if (values.annual_price_cop >= values.monthly_price_cop * 12) {
    errors.push('El plan anual debe costar menos que doce mensualidades');
  }
  if (values.annual_price_cop < values.monthly_price_cop) {
    errors.push('El plan anual no puede costar menos que una mensualidad');
  }
  return errors;
}

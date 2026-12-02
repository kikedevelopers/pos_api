import { registerAs } from '@nestjs/config';

/**
 * API de integraciones para terceros (módulo `integrations`).
 *
 * `apiKeyPepper` es el secreto del SERVIDOR con el que se calcula el HMAC de
 * cada API key. La BD solo guarda ese HMAC: un volcado de `api_keys` sin el
 * pepper no permite validar ni reconstruir ninguna key. Rotarlo invalida TODAS
 * las keys emitidas (es el botón de pánico).
 *
 * Sin pepper (o con uno corto) la API queda APAGADA: no se pueden emitir keys
 * y el endpoint público responde 503. Generar: `openssl rand -base64 48`.
 */
export interface IntegrationsConfig {
  enabled: boolean;
  apiKeyPepper: string;
  /** Peticiones por minuto permitidas a CADA key. */
  rateLimitPerMinute: number;
  /** Intentos fallidos de autenticación por IP antes de bloquearla. */
  maxFailedAuthPerIp: number;
  /** Ventana (y duración del bloqueo) de los intentos fallidos por IP, en ms. */
  failedAuthWindowMs: number;
  /** Días que se conservan los eventos de uso (auditoría). */
  usageRetentionDays: number;
  /** `live` en producción, `test` en el resto — va en el prefijo de la key. */
  keyEnvironment: 'live' | 'test';
}

/** Largo mínimo del pepper: por debajo la API se considera NO configurada. */
export const MIN_API_KEY_PEPPER_LENGTH = 32;

export default registerAs<IntegrationsConfig>('integrations', () => {
  const apiKeyPepper = process.env.INTEGRATIONS_API_KEY_PEPPER?.trim() ?? '';
  const toInt = (raw: string | undefined, fallback: number): number => {
    const parsed = Number.parseInt(raw ?? '', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  return {
    enabled: apiKeyPepper.length >= MIN_API_KEY_PEPPER_LENGTH,
    apiKeyPepper,
    rateLimitPerMinute: toInt(process.env.INTEGRATIONS_RATE_LIMIT_PER_MINUTE, 60),
    maxFailedAuthPerIp: toInt(process.env.INTEGRATIONS_MAX_FAILED_AUTH_PER_IP, 10),
    failedAuthWindowMs: toInt(process.env.INTEGRATIONS_FAILED_AUTH_WINDOW_MS, 15 * 60_000),
    usageRetentionDays: toInt(process.env.INTEGRATIONS_USAGE_RETENTION_DAYS, 90),
    keyEnvironment: process.env.NODE_ENV === 'production' ? 'live' : 'test',
  };
});

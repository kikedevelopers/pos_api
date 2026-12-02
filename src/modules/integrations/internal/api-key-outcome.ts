/**
 * Resultado de una petición con API key, tal como queda en la auditoría
 * (`api_key_usage_events.outcome`). Al tercero TODOS los rechazos de
 * autenticación le llegan con el mismo 401 genérico; el motivo real solo lo ve
 * el dueño en su panel.
 */
export type ApiKeyOutcome =
  | 'ok'
  | 'invalid_secret'
  | 'revoked'
  | 'expired'
  | 'insufficient_scope'
  | 'ip_not_allowed'
  | 'business_inactive'
  | 'rate_limited'
  | 'error';

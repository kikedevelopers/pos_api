/** Un día del horario de atención. `day`: 1 = lunes … 7 = domingo. */
export interface BusinessShift {
  is_open: boolean;
  /** `HH:mm`, hora de Colombia. */
  open_time: string;
  /** `HH:mm`. Menor que `open_time` = cierra al día siguiente. */
  close_time: string;
}

export interface BusinessDay extends BusinessShift {
  day: number;
}

/**
 * Horario de atención del negocio. `is_enabled: false` (o la columna en
 * `null`) = atiende 24/7; los días se conservan para cuando se reactive.
 */
export interface BusinessHours {
  is_enabled: boolean;
  days: BusinessDay[];
  /** Horario de festivos. Solo informativo: no abre ni bloquea pedidos. */
  holidays?: BusinessShift;
}

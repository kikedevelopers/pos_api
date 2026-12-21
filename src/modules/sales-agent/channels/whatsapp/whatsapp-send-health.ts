/**
 * Memoria breve de envíos que Meta rechazó porque el número aún no tiene el
 * nombre aprobado (error 131037). Meta a veces informa el nombre como
 * «disponible sin revisión» y aun así bloquea el envío: este rastro es la señal
 * fiable de que el negocio no puede responder todavía. Vive en memoria (se
 * pierde al reiniciar, y el estado real se recupera con el siguiente rechazo).
 */
export const DISPLAY_NAME_NOT_APPROVED_CODE = 131037;
/** Cuánto tiempo se considera vigente un rechazo. */
export const DISPLAY_NAME_BLOCK_WINDOW_MS = 6 * 60 * 60 * 1000;

const blocked = new Map<string, number>();

export const recordSendFailure = (
  phoneNumberId: string,
  code: number | undefined,
  now: number = Date.now(),
): void => {
  if (code === DISPLAY_NAME_NOT_APPROVED_CODE && phoneNumberId) {
    blocked.set(phoneNumberId, now);
  }
};

export const isDisplayNameBlocked = (phoneNumberId: string, now: number = Date.now()): boolean => {
  const at = blocked.get(phoneNumberId);
  if (at === undefined) {
    return false;
  }
  if (now - at > DISPLAY_NAME_BLOCK_WINDOW_MS) {
    blocked.delete(phoneNumberId);
    return false;
  }
  return true;
};

export const clearSendFailures = (phoneNumberId: string): void => {
  blocked.delete(phoneNumberId);
};

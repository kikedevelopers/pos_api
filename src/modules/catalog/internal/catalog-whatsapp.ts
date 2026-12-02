/**
 * Número de WhatsApp del botón flotante del catálogo público.
 *
 * Se persiste en formato internacional de SOLO dígitos (lo que pide `wa.me`):
 *   - Se descartan espacios, guiones, paréntesis y el "+".
 *   - Un celular colombiano de 10 dígitos (empieza por 3) recibe el indicativo
 *     57 → `3001234567` ⇒ `573001234567`.
 *   - Cualquier otro número debe traer ya su indicativo: 11 a 15 dígitos
 *     (E.164 sin "+").
 *
 * Es la fuente ÚNICA de la verdad del backend; placepos espeja la misma regla
 * para avisar en vivo. El CHECK de la migración (`^[0-9]{8,15}$`) es el
 * cinturón de seguridad en la base.
 */

export const WHATSAPP_NUMBER_PATTERN = /^[0-9]{8,15}$/;

const COLOMBIA_PREFIX = '57';

export type WhatsappNumberValidation =
  | { ok: true; number: string | null }
  | { ok: false };

/**
 * Valida y normaliza un número escrito a mano.
 *   - vacío / solo símbolos → `{ ok: true, number: null }` (intención de borrarlo).
 *   - válido → `{ ok: true, number: '57...' }`.
 *   - no parece un teléfono → `{ ok: false }`.
 */
export function validateWhatsappNumber(raw: string | null | undefined): WhatsappNumberValidation {
  const digits = (raw ?? '').replace(/\D/g, '');
  if (digits.length === 0) {
    return { ok: true, number: null };
  }
  if (digits.length === 10 && digits.startsWith('3')) {
    return { ok: true, number: `${COLOMBIA_PREFIX}${digits}` };
  }
  if (digits.length >= 11 && digits.length <= 15) {
    return { ok: true, number: digits };
  }
  return { ok: false };
}

export const WHATSAPP_NUMBER_REJECTION =
  'El número de WhatsApp no es válido. Escribe un celular de 10 dígitos o el número con su indicativo (ej. 57 300 123 4567).';

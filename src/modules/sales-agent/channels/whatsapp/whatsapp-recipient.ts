/**
 * A quién se le habla en la Cloud API. Un cliente con nombre de usuario puede
 * llegar SIN número: Meta lo identifica con un BSUID (business-scoped user ID),
 * `CO.1234…` o `CO.ENT.1234…`, que se usa como id del chat.
 */
const BSUID_PATTERN = /^[A-Z]{2}\.(ENT\.)?[A-Za-z0-9]{1,128}$/;

export const isBsuid = (id: string): boolean => BSUID_PATTERN.test(id);

/** El número del cliente, o `null` si el chat se identifica con un BSUID. */
export const phoneOrNull = (id: string): string | null => (isBsuid(id) ? null : id);

/** Meta recibe los números en `to` y los BSUID en `recipient`. */
export const recipientFields = (id: string): { to: string } | { recipient: string } =>
  isBsuid(id) ? { recipient: id } : { to: id };

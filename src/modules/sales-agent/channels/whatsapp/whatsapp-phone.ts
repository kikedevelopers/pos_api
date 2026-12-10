/**
 * Número listo para la Cloud API (dígitos con indicativo) o `null`. Mismo
 * criterio que el escritorio: un móvil colombiano de 10 dígitos recibe el 57.
 */
export const toWhatsappNumber = (raw: string | null | undefined): string | null => {
  const digits = (raw ?? '').replace(/\D/g, '');
  const withCountry = digits.length === 10 && digits.startsWith('3') ? `57${digits}` : digits;
  return withCountry.length >= 10 && withCountry.length <= 15 ? withCountry : null;
};

/** Número de un chat abierto por QR (`57…@s.whatsapp.net`); `null` si es `@lid`. */
export const phoneFromQrChatId = (chatId: string): string | null => {
  const match = /^(\d{7,20})(?::\d+)?@s\.whatsapp\.net$/.exec(chatId);
  return match ? match[1] : null;
};

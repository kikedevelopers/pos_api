/**
 * Plataformas de chat del agente. El CANAL interno separa sesiones
 * (`telegram`, `whatsapp` = Cloud API, `whatsapp-web` = QR en el escritorio);
 * la PLATAFORMA es lo que ve el usuario (WhatsApp, Telegram...). Para sumar una
 * plataforma (p. ej. Messenger) basta con registrarla aquí y añadir su emisor.
 */
export const CHAT_PLATFORMS = ['whatsapp', 'telegram', 'messenger'] as const;
export type ChatPlatform = (typeof CHAT_PLATFORMS)[number];

/** Canales internos conocidos (los de `SellerSessionStore`). */
export const CHAT_CHANNELS = {
  TELEGRAM: 'telegram',
  WHATSAPP_CLOUD: 'whatsapp',
  WHATSAPP_WEB: 'whatsapp-web',
} as const;

const PLATFORM_BY_CHANNEL: Record<string, ChatPlatform> = {
  [CHAT_CHANNELS.TELEGRAM]: 'telegram',
  [CHAT_CHANNELS.WHATSAPP_CLOUD]: 'whatsapp',
  [CHAT_CHANNELS.WHATSAPP_WEB]: 'whatsapp',
  messenger: 'messenger',
};

/** Plataforma visible de un canal; `null` si el canal no se conoce. */
export const platformOfChannel = (channel: string): ChatPlatform | null =>
  PLATFORM_BY_CHANNEL[channel] ?? null;

/** Canales internos que pertenecen a una plataforma (filtro de la lista). */
export const channelsOfPlatform = (platform: ChatPlatform): string[] =>
  Object.entries(PLATFORM_BY_CHANNEL)
    .filter(([, value]) => value === platform)
    .map(([channel]) => channel);

/**
 * Canal con el que se guarda la TOMA DE CONTROL de un chat. Por historia, el
 * WhatsApp por QR guarda la sesión como `whatsapp-web` pero la toma como
 * `whatsapp`: se unifica aquí para no migrar datos.
 */
export const takeoverChannelOf = (channel: string): string =>
  channel === CHAT_CHANNELS.WHATSAPP_WEB ? CHAT_CHANNELS.WHATSAPP_CLOUD : channel;

/** Texto corto para la vista previa de la lista (una línea, máx. 160). */
export const previewOf = (text: string, max = 160): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** Cuánto viven los mensajes y sus archivos (por ahora). */
export const TEAM_CHAT_RETENTION_DAYS = 90;

/** Tope de respuestas de un hilo: se devuelve completo, sin paginar. */
export const TEAM_THREAD_MAX_REPLIES = 500;

export const TEAM_CHAT_MAX_FILE_BYTES = 4 * 1024 * 1024;

/** Carpeta del bucket donde va todo lo que se envía por los chats. */
export const TEAM_CHAT_MEDIA_PREFIX = 'chats-media';

/** Condición SQL de "todavía dentro de la retención", sobre la columna dada. */
export const notExpired = (column: string): string =>
  `${column} > now() - interval '${TEAM_CHAT_RETENTION_DAYS} days'`;

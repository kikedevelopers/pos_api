import type { ValueTransformer } from 'typeorm';

// Ruta relativa: las entidades también las carga el CLI de migraciones.
import { decryptSecret, encryptSecret } from '../../ai-providers/internal/secret-box';

/** Prefijo del formato cifrado (`secret-box`). Un token de BotFather empieza por dígitos. */
const SEALED_PREFIX = 'v1:';

const serverSecret = (): string => process.env.AI_KEYS_ENCRYPTION_SECRET?.trim() ?? '';

export const isSealedTelegramToken = (value: string): boolean => value.startsWith(SEALED_PREFIX);

/** Lanza si el servidor no tiene secreto: nunca se guarda el token en texto. */
export const sealTelegramToken = (token: string): string => encryptSecret(token, serverSecret());

/**
 * El token en claro. Uno sin cifrar (anterior a la migración) se devuelve tal
 * cual; uno cifrado que no abre (cambió el secreto) es `null`: bot sin token.
 */
export const openTelegramToken = (stored: string): string | null =>
  isSealedTelegramToken(stored) ? decryptSecret(stored, serverSecret()) : stored;

/** Cifra al escribir y descifra al leer la columna `telegram_token`. */
export const telegramTokenTransformer: ValueTransformer = {
  to: (value: string | null | undefined) => (value ? sealTelegramToken(value) : value),
  from: (value: string | null) => (value ? openTelegramToken(value) : value),
};

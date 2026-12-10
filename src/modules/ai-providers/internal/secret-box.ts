import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * Cifrado en reposo de las API keys de IA de los negocios (AES-256-GCM).
 *
 * La llave de cifrado sale de `AI_KEYS_ENCRYPTION_SECRET` (cualquier texto
 * largo; se deriva a 32 bytes con SHA-256). Formato guardado:
 * `v1:<iv b64>:<tag b64>:<cifrado b64>`. Puro y sin estado.
 */

const VERSION = 'v1';
const IV_BYTES = 12;

/** Largo mínimo del secreto del servidor: uno corto se rechaza. */
export const MIN_SECRET_LENGTH = 32;

const deriveKey = (secret: string): Buffer => createHash('sha256').update(secret, 'utf8').digest();

export const isUsableSecret = (secret: string | null | undefined): secret is string =>
  typeof secret === 'string' && secret.trim().length >= MIN_SECRET_LENGTH;

export const encryptSecret = (plain: string, secret: string): string => {
  if (!isUsableSecret(secret)) {
    throw new Error('AI_KEYS_ENCRYPTION_SECRET no está configurado o es muy corto.');
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(secret), iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    VERSION,
    iv.toString('base64'),
    tag.toString('base64'),
    encrypted.toString('base64'),
  ].join(':');
};

/** Descifra; `null` si el formato no es válido o el secreto no corresponde. */
export const decryptSecret = (payload: string, secret: string): string | null => {
  if (!isUsableSecret(secret)) {
    return null;
  }
  const [version, iv, tag, data] = (payload ?? '').split(':');
  if (version !== VERSION || !iv || !tag || data === undefined) {
    return null;
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(secret), Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString(
      'utf8',
    );
  } catch {
    return null;
  }
};

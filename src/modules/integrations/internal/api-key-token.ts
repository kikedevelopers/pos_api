import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';

/**
 * Formato de la API key:
 *
 *     ppk_<env>_<key_id>_<secret>
 *     ppk_live_8fQ2kLmN0pR4sT6v_3xY...   (env = live | test)
 *
 *   - `ppk_` (PlacePos Key) + el ambiente: un prefijo fijo y reconocible que los
 *     escáneres de secretos (GitHub, GitGuardian) pueden detectar si se filtra,
 *     y que impide usar una key de pruebas contra producción (y al revés).
 *   - `key_id`: 16 caracteres base62 (~95 bits). PÚBLICO: sirve para buscar la
 *     fila por índice. No da acceso por sí solo.
 *   - `secret`: 43 caracteres base62 (~256 bits) de `crypto.randomInt` (CSPRNG,
 *     sin sesgo de módulo). Es lo que autentica.
 *
 * Almacenamiento: `HMAC-SHA256(pepper, key_id + "." + secret)` en hex. Con 256
 * bits de entropía no hace falta un KDF lento (Argon2): no hay diccionario que
 * probar, y el HMAC con pepper del servidor hace inútil un volcado de la BD. La
 * verificación compara en tiempo constante.
 */

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const KEY_ID_LENGTH = 16;
export const SECRET_LENGTH = 43;
export const SECRET_HINT_LENGTH = 4;
export const API_KEY_PREFIX = 'ppk';

export type ApiKeyEnvironment = 'live' | 'test';

export interface GeneratedApiKey {
  /** La key completa. Se muestra UNA vez y no se persiste. */
  token: string;
  key_id: string;
  secret: string;
  secret_hint: string;
}

export interface ParsedApiKey {
  environment: ApiKeyEnvironment;
  key_id: string;
  secret: string;
}

/** Hash ficticio con el que se compara cuando el `key_id` no existe. */
export const DUMMY_SECRET_HASH = '0'.repeat(64);

function randomBase62(length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += ALPHABET[randomInt(ALPHABET.length)];
  }
  return out;
}

const BASE62_RE = (length: number): RegExp => new RegExp(`^[0-9A-Za-z]{${length}}$`);
const KEY_ID_RE = BASE62_RE(KEY_ID_LENGTH);
const SECRET_RE = BASE62_RE(SECRET_LENGTH);

/** Largo exacto de una key bien formada (sirve para cortar entradas absurdas). */
export const API_KEY_TOKEN_LENGTH = (env: ApiKeyEnvironment): number =>
  `${API_KEY_PREFIX}_${env}_`.length + KEY_ID_LENGTH + 1 + SECRET_LENGTH;

export function generateApiKey(environment: ApiKeyEnvironment): GeneratedApiKey {
  const key_id = randomBase62(KEY_ID_LENGTH);
  const secret = randomBase62(SECRET_LENGTH);
  return {
    token: `${API_KEY_PREFIX}_${environment}_${key_id}_${secret}`,
    key_id,
    secret,
    secret_hint: secret.slice(-SECRET_HINT_LENGTH),
  };
}

/**
 * Parsea una key. Devuelve `null` ante CUALQUIER desviación del formato (largo,
 * prefijo, ambiente, alfabeto). Solo acepta el ambiente del servidor: una key
 * `test` en producción es inválida aunque exista.
 */
export function parseApiKey(raw: unknown, expectedEnv: ApiKeyEnvironment): ParsedApiKey | null {
  if (typeof raw !== 'string' || raw.length !== API_KEY_TOKEN_LENGTH(expectedEnv)) {
    return null;
  }
  const parts = raw.split('_');
  if (parts.length !== 4) {
    return null;
  }
  const [prefix, env, key_id, secret] = parts as [string, string, string, string];
  if (prefix !== API_KEY_PREFIX || env !== expectedEnv) {
    return null;
  }
  if (!KEY_ID_RE.test(key_id) || !SECRET_RE.test(secret)) {
    return null;
  }
  return { environment: expectedEnv, key_id, secret };
}

/** ¿Parece una API key nuestra? Para detectar keys pegadas en la query string. */
export function looksLikeApiKey(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(`${API_KEY_PREFIX}_`);
}

export function hashApiKeySecret(pepper: string, key_id: string, secret: string): string {
  if (!pepper) {
    throw new Error('INTEGRATIONS_API_KEY_PEPPER no está configurado');
  }
  return createHmac('sha256', pepper).update(`${key_id}.${secret}`).digest('hex');
}

/** Comparación en tiempo constante de dos hashes hex de 64 caracteres. */
export function secretHashMatches(expectedHex: string, actualHex: string): boolean {
  const expected = Buffer.from(expectedHex, 'hex');
  const actual = Buffer.from(actualHex, 'hex');
  if (expected.length !== 32 || actual.length !== 32) {
    // Igual se hace una comparación para no salir antes por la vía rápida.
    timingSafeEqual(Buffer.alloc(32), Buffer.alloc(32));
    return false;
  }
  return timingSafeEqual(expected, actual);
}

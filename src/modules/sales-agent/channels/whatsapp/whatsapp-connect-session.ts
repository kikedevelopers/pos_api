import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Pase temporal que lleva la página pública de conexión: dice qué negocio está
 * conectando su WhatsApp, sin exponer la sesión del usuario. Firmado (HMAC) y
 * con vencimiento corto. Puro.
 */
export const CONNECT_SESSION_TTL_MS = 15 * 60 * 1000;

const PURPOSE = 'whatsapp-connect';

export interface ConnectSession {
  company_id: number;
  user_id: number;
  expires_at: number;
}

const signature = (body: string, secret: string): string =>
  createHmac('sha256', secret).update(`${PURPOSE}.${body}`).digest('base64url');

export const signConnectSession = (
  input: { company_id: number; user_id: number },
  secret: string,
  now: number = Date.now(),
): { token: string; expires_at: number } => {
  const session: ConnectSession = {
    company_id: input.company_id,
    user_id: input.user_id,
    expires_at: now + CONNECT_SESSION_TTL_MS,
  };
  const body = Buffer.from(JSON.stringify(session)).toString('base64url');
  return { token: `${body}.${signature(body, secret)}`, expires_at: session.expires_at };
};

/** La sesión si el pase es auténtico y no venció; si no, `null`. */
export const readConnectSession = (
  token: string | null | undefined,
  secret: string,
  now: number = Date.now(),
): ConnectSession | null => {
  const [body, received, extra] = (token ?? '').split('.');
  if (!secret || !body || !received || extra !== undefined) {
    return null;
  }
  const expected = Buffer.from(signature(body, secret));
  const actual = Buffer.from(received);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return null;
  }
  try {
    const session = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as ConnectSession;
    const valid =
      Number.isInteger(session.company_id) &&
      session.company_id > 0 &&
      Number.isInteger(session.user_id) &&
      session.expires_at > now;
    return valid ? session : null;
  } catch {
    return null;
  }
};

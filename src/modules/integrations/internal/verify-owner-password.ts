import { ForbiddenException } from '@nestjs/common';
import * as argon2 from 'argon2';
import type { EntityManager } from 'typeorm';

/**
 * STEP-UP: emitir, rotar una key o cambiar sus IPs exige reescribir la
 * contraseña del dueño, aunque ya tenga sesión. Un JWT robado (o un equipo
 * desbloqueado) no basta para sacar una credencial nueva del negocio.
 *
 * Responde 403 (no 401) a propósito: un 401 haría que el cliente cerrara la
 * sesión, y aquí la sesión es válida; lo que falló es la confirmación.
 */
export const INVALID_PASSWORD_CODE = 'INVALID_PASSWORD';

export async function verifyOwnerPassword(
  manager: EntityManager,
  userId: number,
  password: unknown,
): Promise<void> {
  const reject = (): never => {
    throw new ForbiddenException({
      message: 'La contraseña no es correcta.',
      payload: { code: INVALID_PASSWORD_CODE },
    });
  };
  if (typeof password !== 'string' || password.length === 0 || password.length > 256) {
    reject();
  }
  const rows = await manager.query<Array<{ password: string }>>(
    `SELECT password FROM users WHERE id = $1 AND type = 'owner' LIMIT 1`,
    [String(userId)],
  );
  const hash = rows[0]?.password;
  if (!hash) {
    reject();
  }
  const valid = await argon2.verify(hash, password as string).catch(() => false);
  if (!valid) {
    reject();
  }
}

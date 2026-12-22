import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'node:crypto';

const WINDOW_MS = 6 * 60 * 60 * 1000;

/**
 * Enlaces firmados de los adjuntos. Van por el id del mensaje (no por la ruta
 * del bucket), así que un mensaje eliminado o vencido deja de servirse aunque
 * el enlace siga vigente.
 */
@Injectable()
export class ChatFileUrlSigner {
  private readonly secret: string;

  constructor(config: ConfigService) {
    this.secret = config.getOrThrow<string>('JWT_SECRET');
  }

  /**
   * El vencimiento se redondea a ventanas de 6 h: el enlace no cambia en cada
   * refresco y la imagen no vuelve a descargarse.
   */
  buildPath(messageId: number, now = Date.now()): string {
    const expires = (Math.floor(now / WINDOW_MS) + 2) * WINDOW_MS;
    return `/team-chat/files/${messageId}?e=${expires}&s=${this.sign(messageId, expires)}`;
  }

  verify(messageId: number, expires: number, signature: string, now = Date.now()): boolean {
    if (!Number.isFinite(expires) || expires < now) {
      return false;
    }
    const expected = Buffer.from(this.sign(messageId, expires));
    const provided = Buffer.from(signature);
    return expected.length === provided.length && timingSafeEqual(expected, provided);
  }

  private sign(messageId: number, expires: number): string {
    return createHmac('sha256', this.secret)
      .update(`team-chat-file:v1\n${messageId}\n${expires}`)
      .digest('base64url');
  }
}

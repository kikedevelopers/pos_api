import { Injectable, Logger } from '@nestjs/common';

import { isExternalImageUrl } from '@/modules/product-images/internal/external-image-url';
import { ProductImageStorageService } from '@/modules/product-images/product-image-storage.service';
import { ProductImagesService } from '@/modules/product-images/product-images.service';

/** Tope de una foto que se envía por chat (Telegram/WhatsApp aceptan 5 MB). */
export const MAX_CHAT_PHOTO_BYTES = 5 * 1024 * 1024;

export interface ChatPhotoFile {
  data: Buffer;
  mimeType: string;
  filename: string;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
};

/** Tipo MIME por la extensión de la ruta (por defecto JPEG). */
export const photoMimeType = (path: string): string => {
  const extension = path.split('?')[0].split('.').pop()?.toLowerCase() ?? '';
  return MIME_BY_EXTENSION[extension] ?? 'image/jpeg';
};

/**
 * Lee las fotos de productos para enviarlas por chat.
 *
 *   - Telegram y WhatsApp Cloud reciben los BYTES (no dependen de que el API
 *     tenga una URL pública alcanzable).
 *   - El escritorio (WhatsApp por QR) recibe la URL firmada relativa del proxy
 *     (`/product-images/serve?...`) y le antepone su base de API.
 */
@Injectable()
export class ProductPhotoReader {
  private readonly logger = new Logger(ProductPhotoReader.name);

  constructor(
    private readonly storage: ProductImageStorageService,
    private readonly images: ProductImagesService,
  ) {}

  /** Bytes de la foto, o `null` si no se puede leer (o pesa demasiado). */
  async read(path: string): Promise<ChatPhotoFile | null> {
    // Foto por enlace externo: el servidor no la descarga (sin SSRF); el canal
    // cae a su alternativa sin foto.
    if (isExternalImageUrl(path)) {
      return null;
    }
    try {
      const stream = this.storage.createReadStream(path);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of stream as AsyncIterable<Buffer | string>) {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        size += buffer.length;
        if (size > MAX_CHAT_PHOTO_BYTES) {
          this.logger.warn({ path, size }, 'Foto demasiado grande para enviarla por chat.');
          return null;
        }
        chunks.push(buffer);
      }
      if (size === 0) {
        return null;
      }
      return {
        data: Buffer.concat(chunks),
        mimeType: photoMimeType(path),
        filename: path.split('/').pop() || 'foto.jpg',
      };
    } catch (error) {
      this.logger.warn({ err: error, path }, 'No se pudo leer la foto del producto.');
      return null;
    }
  }

  /** URL firmada relativa del proxy, o `null`. Nunca lanza. */
  async signedUrl(path: string, companyId: number): Promise<string | null> {
    try {
      return await this.images.resolveOne(path, companyId);
    } catch (error) {
      this.logger.warn({ err: error, path }, 'No se pudo firmar la URL de la foto.');
      return null;
    }
  }
}

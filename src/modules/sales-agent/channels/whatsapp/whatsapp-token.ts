import type { WhatsappConfig } from '@/config/whatsapp.config';
import { decryptSecret, encryptSecret } from '@/modules/ai-providers/internal/secret-box';

import type { SalesBotConfigEntity } from '../../entities/sales-bot-config.entity';

/** Prefijo del formato cifrado (`secret-box`). Un token de Meta nunca empieza así. */
const SEALED_PREFIX = 'v1:';

/** Cifra el token de un negocio antes de guardarlo. */
export const sealWhatsappToken = (token: string, secret: string): string =>
  encryptSecret(token, secret);

/**
 * Token con el que se envía por la Cloud API de un negocio.
 *   - Conectado con el botón: SOLO su token (cifrado); nunca el compartido.
 *   - Configuración manual antigua: su token en texto o el compartido de la app.
 * Devuelve `''` si no hay uno utilizable.
 */
export const resolveWhatsappToken = (
  entity: SalesBotConfigEntity | null | undefined,
  config: WhatsappConfig | undefined,
): string => {
  const stored = entity?.whatsapp_access_token?.trim() ?? '';
  if (stored.startsWith(SEALED_PREFIX)) {
    return decryptSecret(stored, config?.tokenSecret ?? '') ?? '';
  }
  if (entity?.whatsapp_connected_at) {
    return stored;
  }
  return stored || (config?.accessToken ?? '');
};

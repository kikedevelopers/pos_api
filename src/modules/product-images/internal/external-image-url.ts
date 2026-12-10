/**
 * Imágenes de producto por ENLACE (URL externa).
 *
 * `products.image` guarda dos tipos de valor:
 *   - una RUTA de GCS (`inventory_items/<company>/<id>-<rnd>.<ext>`): se sirve
 *     por el proxy firmado y el servidor es dueño del archivo;
 *   - una URL `http(s)://…`: la imagen vive en otro sitio. NO se sube ni se
 *     firma nada, y NUNCA se borra nada del bucket por ella. El servidor tampoco
 *     la descarga (sin riesgo de SSRF): el cliente la pinta directamente, así
 *     que si el dueño la baja se verá el enlace roto (comportamiento normal).
 *
 * Una ruta de GCS jamás empieza por `http`, así que no hay ambigüedad.
 */

export const MAX_EXTERNAL_IMAGE_URL_LENGTH = 2048;

const EXTERNAL_URL_RE = /^https?:\/\//i;

/** ¿El valor guardado en `products.image` es una URL externa? */
export function isExternalImageUrl(value: string | null | undefined): boolean {
  return typeof value === 'string' && EXTERNAL_URL_RE.test(value);
}

/** Id de archivo de un enlace de Google Drive (`/file/d/<id>/…`, `open?id=`, `uc?id=`). */
function googleDriveFileId(url: URL): string | null {
  if (url.hostname !== 'drive.google.com' && url.hostname !== 'drive.usercontent.google.com') {
    return null;
  }
  const fromPath = /^\/file\/d\/([\w-]+)/.exec(url.pathname);
  if (fromPath) {
    return fromPath[1];
  }
  if (url.pathname === '/open' || url.pathname === '/uc' || url.pathname === '/download') {
    return url.searchParams.get('id');
  }
  return null;
}

/**
 * Valida y normaliza el enlace que escribió el usuario. Devuelve `null` si no es
 * una URL http(s) válida y razonable.
 *
 * Los enlaces de "compartir" de Google Drive apuntan a una página, no a la
 * imagen, y no se pintan en un `<img>`; se reescriben a la forma
 * `lh3.googleusercontent.com/d/<id>`. (`drive.google.com/uc?export=view` NO sirve: redirige a
 * `drive.usercontent.google.com`, que manda `Cross-Origin-Resource-Policy: same-site` y el
 * navegador bloquea incrustarla en un `<img>`.) Otros servicios (iCloud, OneDrive) no tienen una forma
 * directa estable: se guardan tal cual, como pidió el usuario.
 */
export function normalizeExternalImageUrl(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (
    !trimmed ||
    trimmed.length > MAX_EXTERNAL_IMAGE_URL_LENGTH ||
    !EXTERNAL_URL_RE.test(trimmed)
  ) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  // Sin credenciales embebidas (`https://user:pass@host`).
  if (url.username || url.password || !url.hostname.includes('.')) {
    return null;
  }
  const driveId = googleDriveFileId(url);
  if (driveId) {
    return `https://lh3.googleusercontent.com/d/${driveId}`;
  }
  return url.toString();
}

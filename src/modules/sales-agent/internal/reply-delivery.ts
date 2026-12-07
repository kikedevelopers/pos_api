import type { ProductPhoto } from './types';

/**
 * Cómo se envía una respuesta del agente con fotos, como lo haría una persona:
 *
 *   - Una foto y un texto corto → la foto con el texto como pie.
 *   - Varias fotos (o un texto largo) → cada foto con el nombre del producto
 *     como pie y, después, el texto.
 *
 * Si una foto falla, la respuesta no se pierde: el texto sale igual.
 */

/** Pie máximo para mandar el texto DENTRO de la foto (WhatsApp/Telegram: 1024). */
export const MAX_REPLY_AS_CAPTION = 1000;

export type ReplyStep =
  | { kind: 'text'; text: string }
  | {
      kind: 'image';
      photo: ProductPhoto;
      caption: string | null;
      /** Texto que la foto llevaba como pie: si la foto falla, sale solo. */
      fallbackText: string | null;
    };

/** Pie de una foto que no lleva el texto: el nombre del producto, legible. */
export const photoCaption = (name: string): string => {
  const trimmed = name.trim();
  // Los catálogos suelen venir en MAYÚSCULAS: se presentan en tipo oración.
  if (trimmed && trimmed === trimmed.toUpperCase()) {
    const lower = trimmed.toLocaleLowerCase('es-CO');
    return lower.charAt(0).toLocaleUpperCase('es-CO') + lower.slice(1);
  }
  return trimmed;
};

export const planReplyDelivery = (
  reply: string | null | undefined,
  images: readonly ProductPhoto[] = [],
): ReplyStep[] => {
  const text = reply?.trim() ?? '';
  if (images.length === 1 && text && text.length <= MAX_REPLY_AS_CAPTION) {
    return [{ kind: 'image', photo: images[0], caption: text, fallbackText: text }];
  }
  const steps: ReplyStep[] = images.map((photo) => ({
    kind: 'image',
    photo,
    caption: photoCaption(photo.name),
    fallbackText: null,
  }));
  if (text) {
    steps.push({ kind: 'text', text });
  }
  return steps;
};

export interface ReplySenders {
  sendText: (text: string) => Promise<boolean | void>;
  /** `false` (o lanzar) = la foto no salió. */
  sendImage: (photo: ProductPhoto, caption: string | null) => Promise<boolean>;
}

/** Lo que salió de verdad (para registrarlo en Agente → Chats). */
export interface DeliveryOutcome {
  sentPhotos: ProductPhoto[];
}

/** Ejecuta el plan. Nunca deja la respuesta sin enviar por culpa de una foto. */
export const deliverReply = async (
  reply: string | null | undefined,
  images: readonly ProductPhoto[] | undefined,
  senders: ReplySenders,
  onPhotoError?: (photo: ProductPhoto, error: unknown) => void,
): Promise<DeliveryOutcome> => {
  const sentPhotos: ProductPhoto[] = [];
  for (const step of planReplyDelivery(reply, images ?? [])) {
    if (step.kind === 'text') {
      await senders.sendText(step.text);
      continue;
    }
    let ok = false;
    try {
      ok = await senders.sendImage(step.photo, step.caption);
    } catch (error) {
      onPhotoError?.(step.photo, error);
    }
    if (ok) {
      sentPhotos.push(step.photo);
    } else if (step.fallbackText) {
      await senders.sendText(step.fallbackText);
    }
  }
  return { sentPhotos };
};

/** Texto con el que una foto queda en el historial de Agente → Chats. */
export const photoLogText = (photo: ProductPhoto): string => `Foto: ${photoCaption(photo.name)}`;

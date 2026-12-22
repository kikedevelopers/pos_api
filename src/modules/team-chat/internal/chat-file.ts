import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import { detectImageMime } from '@/modules/product-images/internal/image-file';

import { TEAM_CHAT_MAX_FILE_BYTES, TEAM_CHAT_MEDIA_PREFIX } from '../team-chat.constants';

export interface UploadedChatFile {
  originalname?: string;
  buffer?: Buffer;
}

export interface ValidatedChatFile {
  buffer: Buffer;
  mime: string;
  extension: string;
  name: string;
  size: number;
}

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const OLE_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

const reject = (message: string, code: string): BadRequestException =>
  new BadRequestException({ message, payload: { code } });

/**
 * El tipo sale del CONTENIDO, no del nombre ni del Content-Type que manda el
 * cliente. Solo imágenes, PDF y Excel: ni videos ni ejecutables ni HTML.
 */
function detect(buffer: Buffer, name: string): { mime: string; extension: string } | null {
  const image = detectImageMime(buffer);
  if (image) {
    return { mime: image, extension: image === 'image/jpeg' ? 'jpg' : image.split('/')[1] };
  }
  const head = buffer.toString('ascii', 0, 6);
  if (head === 'GIF87a' || head === 'GIF89a') {
    return { mime: 'image/gif', extension: 'gif' };
  }
  if (buffer.toString('ascii', 0, 5) === '%PDF-') {
    return { mime: 'application/pdf', extension: 'pdf' };
  }
  const lower = name.toLowerCase();
  // Un .xlsx es un ZIP: además de la extensión debe traer la estructura de Excel.
  if (
    lower.endsWith('.xlsx') &&
    buffer.toString('ascii', 0, 2) === 'PK' &&
    buffer.includes('xl/workbook')
  ) {
    return { mime: XLSX_MIME, extension: 'xlsx' };
  }
  if (lower.endsWith('.xls') && buffer.subarray(0, 8).equals(OLE_SIGNATURE)) {
    return { mime: 'application/vnd.ms-excel', extension: 'xls' };
  }
  return null;
}

/** Multer entrega los nombres en latin1: se recuperan tildes y eñes. */
function decodeName(raw: string): string {
  const decoded = Buffer.from(raw, 'latin1').toString('utf8');
  return decoded.includes('\uFFFD') ? raw : decoded;
}

export function safeFileName(raw: string | undefined, extension: string): string {
  const base = decodeName(raw ?? '')
    .split(/[/\\]/)
    .reverse()[0]
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f"<>|:*?]/g, '')
    .replace(/\.[^.]*$/, '')
    .trim()
    .slice(0, 150);
  return `${base || 'archivo'}.${extension}`;
}

export function validateChatFile(file: UploadedChatFile): ValidatedChatFile {
  const buffer = file.buffer;
  if (!buffer || buffer.length === 0) {
    throw reject('El archivo está vacío.', 'EMPTY_FILE');
  }
  if (buffer.length > TEAM_CHAT_MAX_FILE_BYTES) {
    throw new PayloadTooLargeException({
      message: 'El archivo supera el límite de 4 MB.',
      payload: { code: 'FILE_TOO_LARGE' },
    });
  }
  const type = detect(buffer, decodeName(file.originalname ?? ''));
  if (!type) {
    throw reject('Solo se pueden enviar imágenes, PDF o Excel.', 'FILE_TYPE_NOT_ALLOWED');
  }
  return {
    buffer,
    ...type,
    name: safeFileName(file.originalname, type.extension),
    size: buffer.length,
  };
}

/** `chats-media/<negocio>/<año-mes>/<aleatorio>.<ext>` */
export function chatObjectName(rootCompanyId: number, extension: string, now = new Date()): string {
  const month = now.toISOString().slice(0, 7);
  return `${TEAM_CHAT_MEDIA_PREFIX}/${rootCompanyId}/${month}/${randomUUID()}.${extension}`;
}

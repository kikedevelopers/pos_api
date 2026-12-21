import {
  BadRequestException,
  Injectable,
  Logger,
  PayloadTooLargeException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';

import {
  ATTACHMENT_TTL_HOURS,
  detectAttachmentMime,
  isAttachmentId,
  MAX_ATTACHMENT_BYTES,
  sanitizeAttachmentName,
  type ResolvedAttachment,
} from '../internal/attachments';
/** Archivo tal como lo entrega multer (solo lo que usamos). */
export interface UploadedAttachmentFile {
  originalname?: string;
  size?: number;
  buffer?: Buffer;
}

/** Lo que el cliente recibe y guarda en su historial (nunca el contenido). */
export interface AiAttachmentView {
  id: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  expires_at: string;
}

/** Vencimiento del adjunto: `ATTACHMENT_TTL_HOURS` desde ahora. */
export const attachmentExpiry = (now: Date): Date =>
  new Date(now.getTime() + ATTACHMENT_TTL_HOURS * 60 * 60 * 1000);

const INSERT_ATTACHMENT_SQL = `
  INSERT INTO ai_attachments
    (company_id, user_id, file_name, mime_type, size_bytes, content_base64, expires_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7)
  RETURNING id::text AS id, expires_at
`;

/** Adjuntos VIGENTES de ESTE usuario en ESTA company. Nunca los de otro. */
const RESOLVE_ATTACHMENTS_SQL = `
  SELECT id::text AS id, file_name, mime_type, size_bytes, content_base64
    FROM ai_attachments
   WHERE company_id = $1
     AND user_id = $2
     AND id = ANY($3::uuid[])
     AND expires_at > now()
     AND content_base64 IS NOT NULL
`;

/** Limpieza oportunista: las filas vencidas ya no sirven para nada. */
const PURGE_EXPIRED_SQL = `DELETE FROM ai_attachments WHERE company_id = $1 AND expires_at <= now()`;

/**
 * Adjuntos de Place: guarda la foto/PDF y a quién pertenece; luego resuelve los
 * ids que manda el chat, solo si son del mismo usuario y company y siguen
 * vigentes. No llama a ninguna IA.
 */
@Injectable()
export class AiAttachmentsAction {
  private readonly logger = new Logger(AiAttachmentsAction.name);

  constructor(private readonly dataSource: DataSource) {}

  async upload(params: {
    company_id: number;
    user_id: number;
    file: UploadedAttachmentFile | undefined;
  }): Promise<AiAttachmentView> {
    const { company_id, user_id, file } = params;
    const buffer = file?.buffer;
    if (!buffer || buffer.length === 0) {
      throw new BadRequestException('Adjunta una foto o un PDF.');
    }
    if (buffer.length > MAX_ATTACHMENT_BYTES) {
      throw new PayloadTooLargeException(
        `El archivo supera el límite de ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB.`,
      );
    }
    const mime_type = detectAttachmentMime(buffer);
    if (!mime_type) {
      throw new UnprocessableEntityException(
        'Solo puedes adjuntar fotos (JPG, PNG, WebP o HEIC) o documentos PDF.',
      );
    }
    const file_name = sanitizeAttachmentName(file?.originalname, mime_type);

    const expires_at = attachmentExpiry(new Date());
    const [row] = await this.dataSource.query<Array<{ id: string; expires_at: Date }>>(
      INSERT_ATTACHMENT_SQL,
      [
        String(company_id),
        String(user_id),
        file_name,
        mime_type,
        buffer.length,
        buffer.toString('base64'),
        expires_at,
      ],
    );

    await this.dataSource.query(PURGE_EXPIRED_SQL, [String(company_id)]).catch((error: unknown) => {
      this.logger.warn({ err: error, companyId: company_id }, 'No se pudieron purgar adjuntos');
    });

    this.logger.log({
      event: 'ai.attachment.uploaded',
      companyId: company_id,
      userId: user_id,
      mimeType: mime_type,
      sizeBytes: buffer.length,
    });

    return {
      id: row.id,
      file_name,
      mime_type,
      size_bytes: buffer.length,
      expires_at: new Date(row.expires_at).toISOString(),
    };
  }

  /** Adjuntos vigentes del usuario, por id. Los ajenos/vencidos simplemente no aparecen. */
  async resolve(
    company_id: number,
    user_id: number,
    ids: readonly string[],
  ): Promise<Map<string, ResolvedAttachment>> {
    const valid = ids.filter(isAttachmentId);
    if (valid.length === 0) {
      return new Map();
    }
    const rows = await this.dataSource.query<ResolvedAttachment[]>(RESOLVE_ATTACHMENTS_SQL, [
      String(company_id),
      String(user_id),
      valid,
    ]);
    return new Map(rows.map((row) => [row.id.toLowerCase(), row]));
  }
}

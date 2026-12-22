import { Controller, Get, Logger, Param, ParseIntPipe, Query, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { DataSource } from 'typeorm';

import { Public } from '@/common/decorators/public.decorator';
import { ProductImageStorageService } from '@/modules/product-images/product-image-storage.service';

import { ChatFileUrlSigner } from './internal/chat-file-url';
import { notExpired } from './team-chat.constants';

interface FileRow {
  attachment_path: string;
  attachment_name: string;
  attachment_mime: string;
}

/**
 * Entrega los adjuntos del chat. `@Public()` porque los carga un `<img>`, que no
 * manda Authorization: la firma del enlace es la autorización.
 */
@ApiTags('team-chat')
@Controller('team-chat/files')
export class TeamChatFilesController {
  private readonly logger = new Logger(TeamChatFilesController.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly storage: ProductImageStorageService,
    private readonly signer: ChatFileUrlSigner,
  ) {}

  @Public()
  @Get(':message_id')
  @ApiOperation({ summary: 'Descargar un adjunto (enlace firmado).' })
  async serve(
    @Param('message_id', ParseIntPipe) messageId: number,
    @Query('e') expires: string | undefined,
    @Query('s') signature: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    if (!signature || !this.signer.verify(messageId, Number(expires), signature)) {
      res.status(403).json({ success: false, error: 'Enlace inválido o vencido.' });
      return;
    }
    const [row] = await this.dataSource.query<FileRow[]>(
      `SELECT attachment_path, attachment_name, attachment_mime FROM team_messages
        WHERE id = $1 AND attachment_path IS NOT NULL AND deleted_at IS NULL
          AND ${notExpired('created_at')}`,
      [messageId],
    );
    if (!row) {
      res.status(404).json({ success: false, error: 'Archivo no disponible.' });
      return;
    }

    let stream: NodeJS.ReadableStream;
    try {
      stream = this.storage.createReadStream(row.attachment_path);
    } catch {
      res.status(404).json({ success: false, error: 'Archivo no disponible.' });
      return;
    }

    // Fotos y PDF se ven en el navegador; Excel se descarga.
    const viewable =
      row.attachment_mime.startsWith('image/') || row.attachment_mime === 'application/pdf';
    const disposition = viewable ? 'inline' : 'attachment';
    res.setHeader('Content-Type', row.attachment_mime);
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename*=UTF-8''${encodeURIComponent(row.attachment_name)}`,
    );
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    stream.on('error', (err: Error) => {
      this.logger.warn(`No se pudo leer el adjunto ${messageId}: ${err.message}`);
      if (res.headersSent) {
        res.destroy();
      } else {
        res.status(404).json({ success: false, error: 'Archivo no disponible.' });
      }
    });
    stream.pipe(res);
  }
}

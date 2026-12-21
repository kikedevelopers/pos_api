import { HttpStatus } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { AiAttachmentsAction, attachmentExpiry } from '../actions/ai-attachments.action';
import { AiChatRequestDto } from '../dto/ai-chat.dto';
import { MAX_ATTACHMENT_BYTES } from '../internal/attachments';

const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(64)]);
const ID = '11111111-1111-4111-8111-111111111111';

const build = (): { action: AiAttachmentsAction; query: jest.Mock } => {
  const query = jest.fn((sql: string, _params?: unknown[]) => {
    if (/INSERT INTO ai_attachments/.test(sql)) {
      return Promise.resolve([{ id: ID, expires_at: new Date('2026-10-29T08:00:00Z') }]);
    }
    if (/SELECT id::text AS id/.test(sql)) {
      return Promise.resolve([
        {
          id: ID.toUpperCase(),
          file_name: 'f.pdf',
          mime_type: 'application/pdf',
          size_bytes: 3,
          content_base64: 'UERG',
        },
      ]);
    }
    return Promise.resolve([]);
  });
  return { action: new AiAttachmentsAction({ query } as never), query };
};

describe('AiAttachmentsAction.upload', () => {
  it('detecta el tipo por los bytes y guarda el contenido con su dueño', async () => {
    const { action, query } = build();
    const view = await action.upload({
      company_id: 7,
      user_id: 3,
      file: { originalname: 'C:\\x\\Factura.pdf', buffer: PDF },
    });

    const [sql, params] = (query.mock.calls as Array<[string, unknown[]]>).find(([s]) =>
      /INSERT/.test(s),
    ) as [string, unknown[]];
    expect(sql).toMatch(/content_base64/);
    expect(params.slice(0, 6)).toEqual([
      '7',
      '3',
      'Factura.pdf',
      'application/pdf',
      PDF.length,
      PDF.toString('base64'),
    ]);
    expect(view).toEqual({
      id: ID,
      file_name: 'Factura.pdf',
      mime_type: 'application/pdf',
      size_bytes: PDF.length,
      expires_at: '2026-10-29T08:00:00.000Z',
    });
    // El contenido no vuelve al cliente.
    expect(JSON.stringify(view)).not.toContain(PDF.toString('base64'));
  });

  it('purga los adjuntos vencidos de la company', async () => {
    const { action, query } = build();
    await action.upload({ company_id: 7, user_id: 3, file: { buffer: PDF } });
    expect(
      (query.mock.calls as Array<[string]>).some(([sql]) => /DELETE FROM ai_attachments/.test(sql)),
    ).toBe(true);
  });

  it('sin archivo → 400', async () => {
    const { action, query } = build();
    await expect(
      action.upload({ company_id: 7, user_id: 3, file: undefined }),
    ).rejects.toMatchObject({
      status: HttpStatus.BAD_REQUEST,
    });
    await expect(
      action.upload({ company_id: 7, user_id: 3, file: { buffer: Buffer.alloc(0) } }),
    ).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST });
    expect(query).not.toHaveBeenCalled();
  });

  it('más grande que el límite → 413, sin guardar', async () => {
    const { action, query } = build();
    const big = Buffer.concat([PDF, Buffer.alloc(MAX_ATTACHMENT_BYTES)]);
    await expect(
      action.upload({ company_id: 7, user_id: 3, file: { buffer: big } }),
    ).rejects.toMatchObject({
      status: HttpStatus.PAYLOAD_TOO_LARGE,
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('un .pdf que no es PDF (HTML disfrazado) → 422, sin guardar', async () => {
    const { action, query } = build();
    const fake = Buffer.from('<html><script>alert(1)</script></html>');
    await expect(
      action.upload({ company_id: 7, user_id: 3, file: { originalname: 'f.pdf', buffer: fake } }),
    ).rejects.toMatchObject({ status: HttpStatus.UNPROCESSABLE_ENTITY });
    expect(query).not.toHaveBeenCalled();
  });
});

describe('AiAttachmentsAction.resolve', () => {
  it('filtra por company, usuario y vigencia; ignora ids inválidos', async () => {
    const { action, query } = build();
    const result = await action.resolve(7, 3, [ID, 'basura']);
    const [sql, params] = (query.mock.calls as Array<[string, unknown[]]>)[0];
    expect(sql).toMatch(/company_id = \$1/);
    expect(sql).toMatch(/user_id = \$2/);
    expect(sql).toMatch(/expires_at > now\(\)/);
    expect(params).toEqual(['7', '3', [ID]]);
    expect(result.get(ID)?.content_base64).toBe('UERG');
  });

  it('sin ids válidos no consulta la BD', async () => {
    const { action, query } = build();
    expect((await action.resolve(7, 3, ['x'])).size).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('attachmentExpiry', () => {
  it('47 horas desde que se adjuntó', () => {
    expect(attachmentExpiry(new Date('2026-10-27T10:00:00Z')).toISOString()).toBe(
      '2026-10-29T09:00:00.000Z',
    );
  });
});

describe('AiChatRequestDto con adjuntos', () => {
  const errorsOf = async (turns: unknown[]): Promise<string[]> => {
    const errors = await validate(plainToInstance(AiChatRequestDto, { turns }));
    return errors.flatMap((e) =>
      (e.children ?? []).flatMap((c) =>
        (c.children ?? []).flatMap((cc) => Object.values(cc.constraints ?? {})),
      ),
    );
  };

  it('acepta texto vacío si el turno trae archivos', async () => {
    expect(await errorsOf([{ role: 'user', content: '', attachment_ids: [ID] }])).toEqual([]);
  });

  it('rechaza texto vacío sin archivos', async () => {
    expect(await errorsOf([{ role: 'user', content: '  ' }])).toContain(
      'El mensaje no puede estar vacío',
    );
    expect(await errorsOf([{ role: 'user', content: '', attachment_ids: [] }])).toContain(
      'El mensaje no puede estar vacío',
    );
  });

  it('rechaza ids que no son uuid y más de 5 por mensaje', async () => {
    expect(
      await errorsOf([{ role: 'user', content: 'x', attachment_ids: ['files/abc'] }]),
    ).toContain('La referencia del archivo adjunto es inválida');
    const six = Array.from({ length: 6 }, (_, i) => `11111111-1111-4111-8111-11111111111${i}`);
    expect(await errorsOf([{ role: 'user', content: 'x', attachment_ids: six }])).toContain(
      'No puedes adjuntar más de 5 archivos por mensaje',
    );
  });

  it('el contenido sigue debiendo ser texto aunque traiga archivos', async () => {
    expect(await errorsOf([{ role: 'user', content: 5, attachment_ids: [ID] }])).toContain(
      'El contenido del mensaje debe ser texto',
    );
  });
});

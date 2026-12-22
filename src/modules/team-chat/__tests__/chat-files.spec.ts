import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';

import { ChatFileUrlSigner } from '../internal/chat-file-url';
import { chatObjectName, safeFileName, validateChatFile } from '../internal/chat-file';
import { TeamChatFilesController } from '../team-chat-files.controller';
import { TEAM_CHAT_MAX_FILE_BYTES } from '../team-chat.constants';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);
const XLSX = Buffer.from('PK\u0003\u0004....xl/workbook.xml');

const check = (originalname: string, buffer: Buffer) => validateChatFile({ originalname, buffer });

describe('validateChatFile', () => {
  it.each([
    ['foto.png', PNG, 'image/png'],
    ['anim.gif', Buffer.from('GIF89a......'), 'image/gif'],
    ['doc.pdf', Buffer.from('%PDF-1.4'), 'application/pdf'],
    ['lista.xlsx', XLSX, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['lista.xls', OLE, 'application/vnd.ms-excel'],
  ])('acepta %s', (name, buffer, mime) => {
    expect(check(name, buffer).mime).toBe(mime);
  });

  it.each([
    ['video.mp4', Buffer.from('....ftypisom')],
    ['pagina.html', Buffer.from('<!doctype html>')],
    ['foto.png', Buffer.from('MZ ejecutable disfrazado')],
    ['cualquier.zip', XLSX],
    ['falso.xlsx', Buffer.from('PK\u0003\u0004 un zip cualquiera')],
    ['word.doc', OLE],
  ])('rechaza %s', (name, buffer) => {
    expect(() => check(name, buffer)).toThrow(BadRequestException);
  });

  it('rechaza el archivo vacío y el que pasa de 4 MB', () => {
    expect(() => check('a.pdf', Buffer.alloc(0))).toThrow(BadRequestException);
    const big = Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(TEAM_CHAT_MAX_FILE_BYTES)]);
    expect(() => check('a.pdf', big)).toThrow(PayloadTooLargeException);
  });

  it('la extensión sale del contenido y el nombre no trae rutas', () => {
    expect(check('../../etc/foto.exe', PNG).name).toBe('foto.png');
    expect(safeFileName('', 'pdf')).toBe('archivo.pdf');
    expect(safeFileName(Buffer.from('Cotización.pdf').toString('latin1'), 'pdf')).toBe(
      'Cotización.pdf',
    );
  });

  it('guarda cada negocio en su carpeta de chats-media', () => {
    expect(chatObjectName(7, 'pdf', new Date('2026-12-21T12:00:00Z'))).toMatch(
      /^chats-media\/7\/2026-12\/[0-9a-f-]{36}\.pdf$/,
    );
  });
});

describe('enlaces de adjuntos', () => {
  const signer = new ChatFileUrlSigner({ getOrThrow: () => 'secreto' } as never);
  const parse = (path: string) => new URL(path, 'http://x').searchParams;
  const now = Date.UTC(2026, 11, 21, 10);

  it('es estable dentro de la ventana y vence', () => {
    const path = signer.buildPath(5, now);
    expect(signer.buildPath(5, now + 1000)).toBe(path);
    const q = parse(path);
    expect(signer.verify(5, Number(q.get('e')), q.get('s')!, now)).toBe(true);
    expect(signer.verify(5, Number(q.get('e')), q.get('s')!, now + 13 * 3600_000)).toBe(false);
  });

  it('no sirve para otro mensaje ni con la fecha cambiada', () => {
    const q = parse(signer.buildPath(5, now));
    expect(signer.verify(6, Number(q.get('e')), q.get('s')!, now)).toBe(false);
    expect(signer.verify(5, Number(q.get('e')) + 1, q.get('s')!, now)).toBe(false);
    expect(signer.verify(5, NaN, q.get('s')!, now)).toBe(false);
  });

  const response = () => {
    const res = {
      statusCode: 200,
      headers: {} as Record<string, string>,
      status: jest.fn(),
      json: jest.fn(),
      setHeader: jest.fn(),
    };
    res.status.mockImplementation((code: number) => {
      res.statusCode = code;
      return res;
    });
    res.setHeader.mockImplementation((key: string, value: string) => {
      res.headers[key] = value;
    });
    return res;
  };
  const stream = { on: jest.fn(), pipe: jest.fn() };
  const build = (rows: unknown[]) =>
    new TeamChatFilesController(
      { query: jest.fn().mockResolvedValue(rows) } as never,
      { createReadStream: () => stream } as never,
      signer,
    );
  const valid = () => parse(signer.buildPath(5));

  it('responde 403 sin firma válida', async () => {
    const res = response();
    await build([]).serve(5, '1', 'mala', res as never);
    expect(res.statusCode).toBe(403);
  });

  it('responde 404 si el mensaje fue eliminado o venció', async () => {
    const res = response();
    const q = valid();
    await build([]).serve(5, q.get('e')!, q.get('s')!, res as never);
    expect(res.statusCode).toBe(404);
  });

  it.each([
    ['image/png', 'inline'],
    ['application/pdf', 'inline'],
    ['application/vnd.ms-excel', 'attachment'],
  ])('entrega %s como %s', async (mime, disposition) => {
    const res = response();
    const q = valid();
    await build([
      { attachment_path: 'chats-media/1/x', attachment_name: 'ñ.bin', attachment_mime: mime },
    ]).serve(5, q.get('e')!, q.get('s')!, res as never);
    expect(res.headers['Content-Disposition']).toBe(`${disposition}; filename*=UTF-8''%C3%B1.bin`);
    expect(stream.pipe).toHaveBeenCalledWith(res);
  });
});

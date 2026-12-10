import type { WhatsappConnectionService } from '../channels/whatsapp/whatsapp-connection.service';
import type { WhatsappOutboundService } from '../channels/whatsapp/whatsapp-outbound.service';
import type { ProductPhotoReader } from '../product-photo-reader.service';
import { BadGatewayException, ConflictException, NotFoundException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';

import type { AgentChatLogService } from '../agent-chat-log.service';
import { AgentChatsService, parseCursor, phoneFromChatId } from '../agent-chats.service';
import { TelegramClient } from '../channels/telegram/telegram.client';
import { WhatsappClient } from '../channels/whatsapp/whatsapp.client';
import type { SellerSessionStore } from '../internal/session-store';
import type { SalesBotConfigService } from '../sales-bot-config.service';
import { AGENT_IN_CONTROL, type SalesBotTakeoverService } from '../sales-bot-takeover.service';

const COMPANY = 13;
const USER = { userId: 4, name: 'Enrique Pacheco' };

type Row = Record<string, unknown>;

const conversation = (overrides: Row = {}): Row => ({
  id: '3',
  channel: 'telegram',
  chat_id: '900',
  customer_display_name: 'Ana',
  customer_phone: null,
  channel_account: '@tunegocio_bot',
  telegram_business_connection_id: null,
  last_message_at: new Date('2026-12-07T13:00:00.000Z'),
  last_message_cursor: '2026-12-07 08:00:00.123456-05',
  last_message_preview: '¿Tienen almendras?',
  last_message_author: 'customer',
  control_mode: null,
  paused_until: null,
  taken_by_user_id: null,
  taken_by_name: null,
  ...overrides,
});

const humanControl = {
  mode: 'manual',
  paused_until: null,
  taken_by_user_id: 4,
  taken_by_name: 'Enrique',
};

const makeService = (options: { conversation?: Row | null; rows?: Row[] } = {}) => {
  const conv = options.conversation === undefined ? conversation() : options.conversation;
  const respond = (sql: string): unknown => {
    if (sql.includes('count(*) AS total')) {
      return [{ total: '5', human: '2', needs_reply: '1' }];
    }
    if (sql.includes('FROM sales_agent_orders')) {
      return [
        {
          id: '21',
          reference: 'P-43D82A4E',
          status: 'pending',
          total: '71700.00',
          created_at: new Date('2026-12-07T13:05:00.000Z'),
        },
      ];
    }
    if (sql.includes('FROM sales_bot_messages')) {
      return options.rows ?? [];
    }
    if (sql.includes('AND c.id = $2')) {
      return conv ? [conv] : [];
    }
    return options.rows ?? [];
  };
  const query = jest.fn((sql: string, _params?: unknown[]) => Promise.resolve(respond(sql)));
  const dataSource = { query } as unknown as DataSource;
  const configService = {
    get: jest.fn().mockReturnValue({ accessToken: 'shared-token', graphApiVersion: 'v21.0' }),
  } as unknown as ConfigService;

  const recordOrThrow = jest.fn().mockResolvedValue({ conversation_id: 3, message_id: 88 });
  const signedUrl = jest.fn(
    (path: string): Promise<string | null> => Promise.resolve(`/product-images/serve?o=${path}`),
  );
  const photos = { signedUrl } as unknown as ProductPhotoReader;
  const record = jest.fn().mockResolvedValue({ conversation_id: 3, message_id: 89 });
  const notify = jest.fn();
  const chatLog = { record, recordOrThrow, notify } as unknown as AgentChatLogService;

  const getState = jest.fn().mockResolvedValue(AGENT_IN_CONTROL);
  const takeManual = jest.fn().mockResolvedValue(humanControl);
  const release = jest.fn().mockResolvedValue(undefined);
  const takeovers = { getState, takeManual, release } as unknown as SalesBotTakeoverService;

  const append = jest.fn().mockResolvedValue([]);
  const sessions = { append } as unknown as SellerSessionStore;

  const getTelegramEntity = jest.fn().mockResolvedValue({ telegram_token: 'TG-TOKEN' });
  const getEntity = jest
    .fn()
    .mockResolvedValue({ whatsapp_phone_number_id: '111', whatsapp_access_token: null });
  const botConfig = { getTelegramEntity, getEntity } as unknown as SalesBotConfigService;

  const telegramSend = jest.spyOn(TelegramClient.prototype, 'sendMessage').mockResolvedValue(true);
  const whatsappSend = jest.spyOn(WhatsappClient.prototype, 'sendText').mockResolvedValue(true);

  const isConnected = jest.fn().mockResolvedValue(false);
  const connection = { isConnected } as unknown as WhatsappConnectionService;
  const outboundSend = jest.fn().mockResolvedValue('573001112233');
  const outbound = { sendText: outboundSend } as unknown as WhatsappOutboundService;

  const service = new AgentChatsService(
    dataSource,
    configService,
    chatLog,
    takeovers,
    sessions,
    botConfig,
    photos,
    connection,
    outbound,
  );
  const sqlCall = (fragment: string): [string, unknown[]] => {
    const call = query.mock.calls.find(([sql]) => String(sql).includes(fragment)) as
      | [string, unknown[]]
      | undefined;
    if (!call) {
      throw new Error(`No se ejecutó: ${fragment}`);
    }
    return call;
  };
  return {
    signedUrl,
    service,
    query,
    sqlCall,
    record,
    recordOrThrow,
    notify,
    getState,
    takeManual,
    release,
    append,
    getTelegramEntity,
    getEntity,
    telegramSend,
    whatsappSend,
    isConnected,
    outboundSend,
  };
};

afterEach(() => jest.restoreAllMocks());

describe('AgentChatsService.list', () => {
  const listSql = (h: ReturnType<typeof makeService>) =>
    h.query.mock.calls.find(([sql]) => String(sql).includes('ORDER BY c.last_message_at DESC')) as [
      string,
      unknown[],
    ];

  it('arma cada fila con plataforma, cliente, último mensaje y control', async () => {
    const h = makeService({ rows: [conversation()] });
    const result = await h.service.list(COMPANY, {});

    expect(result.items).toEqual([
      {
        id: 3,
        platform: 'telegram',
        channel: 'telegram',
        chat_id: '900',
        display_name: 'Ana',
        phone: null,
        channel_account: '@tunegocio_bot',
        last_message: {
          preview: '¿Tienen almendras?',
          author: 'customer',
          at: '2026-12-07T13:00:00.000Z',
        },
        control: AGENT_IN_CONTROL,
        needs_reply: false,
      },
    ]);
    expect(result.summary).toEqual({ total: 5, human: 2, needs_reply: 1 });
    expect(result.next_cursor).toBeNull();
  });

  it('solo trae chats del negocio con mensajes registrados, del más reciente al más viejo', async () => {
    const h = makeService({ rows: [] });
    await h.service.list(COMPANY, {});
    const [sql, params] = listSql(h);
    expect(sql).toMatch(/c\.company_id = \$1 AND c\.last_message_at IS NOT NULL/);
    expect(sql).toMatch(/ORDER BY c\.last_message_at DESC, c\.id DESC/);
    expect(params[0]).toBe('13');
  });

  it('la toma solo cuenta si está vigente (manual o automática sin vencer) y une el canal del QR', async () => {
    const h = makeService({ rows: [] });
    await h.service.list(COMPANY, {});
    const [sql] = listSql(h);
    expect(sql).toMatch(/t\.mode = 'manual' OR t\.paused_until > now\(\)/);
    expect(sql).toMatch(/WHEN c\.channel = 'whatsapp-web'\s+THEN 'whatsapp'/);
  });

  it('en manos de una persona con el último mensaje del cliente: espera respuesta', async () => {
    const h = makeService({
      rows: [
        conversation({ control_mode: 'manual', taken_by_user_id: '4', taken_by_name: 'Enrique' }),
      ],
    });
    const [row] = (await h.service.list(COMPANY, {})).items;
    expect(row.needs_reply).toBe(true);
    expect(row.control).toEqual({
      mode: 'manual',
      paused_until: null,
      taken_by_user_id: 4,
      taken_by_name: 'Enrique',
    });
  });

  it('filtra por plataforma con todos sus canales (WhatsApp = Cloud + QR)', async () => {
    const h = makeService({ rows: [] });
    await h.service.list(COMPANY, { platform: 'whatsapp' });
    const [sql, params] = listSql(h);
    expect(sql).toMatch(/c\.channel = ANY\(\$2::text\[\]\)/);
    expect((params[1] as string[]).sort()).toEqual(['whatsapp', 'whatsapp-web']);
  });

  it.each([
    ['human', /t\.id IS NOT NULL/],
    ['agent', /t\.id IS NULL/],
  ] as const)('filtra por quién atiende: %s', async (control, pattern) => {
    const h = makeService({ rows: [] });
    await h.service.list(COMPANY, { control });
    expect(listSql(h)[0]).toMatch(pattern);
  });

  it('busca por nombre y, con 3+ dígitos, también por teléfono o chat', async () => {
    const h = makeService({ rows: [] });
    await h.service.list(COMPANY, { search: '+57 311 732' });
    const [sql, params] = listSql(h);
    expect(sql).toMatch(/customer_display_name ILIKE \$2/);
    expect(sql).toMatch(/customer_phone LIKE \$3/);
    expect(params.slice(1, 3)).toEqual(['%+57 311 732%', '%57311732%']);
  });

  it('una búsqueda de texto escapa los comodines de LIKE', async () => {
    const h = makeService({ rows: [] });
    await h.service.list(COMPANY, { search: '50%_off' });
    const [sql, params] = listSql(h);
    expect(sql).not.toMatch(/customer_phone LIKE/);
    expect(params[1]).toBe('%50\\%\\_off%');
  });

  it('pagina con cursor: trae uno de más para saber si hay otra página', async () => {
    const rows = [conversation({ id: '9' }), conversation({ id: '8' }), conversation({ id: '7' })];
    const h = makeService({ rows });
    const result = await h.service.list(COMPANY, { limit: 2 });
    expect(result.items.map((item) => item.id)).toEqual([9, 8]);
    expect(result.next_cursor).toBe('2026-12-07 08:00:00.123456-05~8');
    expect(listSql(h)[1].at(-1)).toBe(3);
  });

  it('con cursor continúa después del último visto', async () => {
    const h = makeService({ rows: [] });
    await h.service.list(COMPANY, { cursor: '2026-12-07 08:00:00.123456-05~8' });
    const [sql, params] = listSql(h);
    expect(sql).toMatch(/\(c\.last_message_at, c\.id\) < \(\$2::timestamptz, \$3::bigint\)/);
    expect(params.slice(1, 3)).toEqual(['2026-12-07 08:00:00.123456-05', '8']);
  });

  it('un cursor inválido se ignora (no llega al SQL)', async () => {
    const h = makeService({ rows: [] });
    await h.service.list(COMPANY, { cursor: "'; DROP TABLE x;--~1" });
    expect(listSql(h)[0]).not.toMatch(/::timestamptz/);
  });

  it('oculta chats de un canal desconocido', async () => {
    const h = makeService({ rows: [conversation({ channel: 'fax' })] });
    expect((await h.service.list(COMPANY, {})).items).toEqual([]);
  });

  it('en WhatsApp deduce el teléfono del chat si el canal no lo dio (no de un @lid)', async () => {
    const h = makeService({
      rows: [
        conversation({ id: '1', channel: 'whatsapp-web', chat_id: '573001112233@s.whatsapp.net' }),
        conversation({ id: '2', channel: 'whatsapp-web', chat_id: '12345678901234@lid' }),
      ],
    });
    const items = (await h.service.list(COMPANY, {})).items;
    expect(items.map((item) => item.phone)).toEqual(['573001112233', null]);
    expect(items.map((item) => item.platform)).toEqual(['whatsapp', 'whatsapp']);
  });
});

describe('AgentChatsService.attentionCount', () => {
  it('cuenta los chats en manos de una persona que esperan respuesta', async () => {
    const h = makeService();
    await expect(h.service.attentionCount(COMPANY)).resolves.toBe(1);
  });
});

describe('AgentChatsService.findOne', () => {
  it('trae el chat con sus pedidos (sin el prefijo b: de Telegram Business)', async () => {
    const h = makeService({ conversation: conversation({ chat_id: 'b:900' }) });
    const detail = await h.service.findOne(COMPANY, 3);
    expect(detail.send_via).toBe('server');
    expect(detail.orders).toEqual([
      {
        id: 21,
        reference: 'P-43D82A4E',
        status: 'pending',
        total: 71700,
        created_at: '2026-12-07T13:05:00.000Z',
      },
    ]);
    expect(h.sqlCall('FROM sales_agent_orders')[1]).toEqual(['13', 'telegram', '900']);
  });

  it('un chat de WhatsApp por QR se responde desde el escritorio', async () => {
    const h = makeService({
      conversation: conversation({ channel: 'whatsapp-web', chat_id: '5730@s.whatsapp.net' }),
    });
    const detail = await h.service.findOne(COMPANY, 3);
    expect(detail.send_via).toBe('desktop');
    // Los pedidos del QR se guardan con el canal "whatsapp".
    expect(h.sqlCall('FROM sales_agent_orders')[1][1]).toBe('whatsapp');
  });

  it('un chat de otro negocio (o inexistente) da 404', async () => {
    const h = makeService({ conversation: null });
    await expect(h.service.findOne(COMPANY, 3)).rejects.toBeInstanceOf(NotFoundException);
    expect(h.sqlCall('AND c.id = $2')[1]).toEqual(['13', '3']);
  });

  it('un id inválido da 404 sin consultar', async () => {
    const h = makeService();
    await expect(h.service.findOne(COMPANY, 0)).rejects.toBeInstanceOf(NotFoundException);
    expect(h.query).not.toHaveBeenCalled();
  });
});

describe('AgentChatsService.messages', () => {
  const message = (id: number) => ({
    id: String(id),
    author: 'customer',
    author_user_id: null,
    author_name: null,
    kind: 'text',
    text: `m${id}`,
    created_at: new Date('2026-12-07T13:00:00.000Z'),
  });

  it('devuelve la página en orden cronológico y el cursor para los anteriores', async () => {
    const h = makeService({ rows: [message(10), message(9), message(8)] });
    const page = await h.service.messages(COMPANY, 3, { limit: 2 });
    expect(page.items.map((item) => item.id)).toEqual([9, 10]);
    expect(page.next_before).toBe(9);
  });

  it('las fotos traen su URL firmada (una sola firma por ruta) y su producto', async () => {
    const image = (id: number) => ({
      ...message(id),
      author: 'agent',
      kind: 'image',
      text: 'Foto: Jamaica',
      media_path: 'p/55.webp',
      product_id: '55',
    });
    const h = makeService({ rows: [image(3), image(2), message(1)] });
    const page = await h.service.messages(COMPANY, 3, {});
    expect(page.items[1]).toMatchObject({
      kind: 'image',
      media_url: '/product-images/serve?o=p/55.webp',
      product_id: 55,
    });
    expect(page.items[0]).not.toHaveProperty('media_url');
    expect(h.signedUrl).toHaveBeenCalledTimes(1);
    expect(h.signedUrl).toHaveBeenCalledWith('p/55.webp', COMPANY);
    expect(String(h.sqlCall('FROM sales_bot_messages')[0])).toMatch(/m\.media_path, m\.product_id/);
  });

  it('una foto que no se puede firmar llega con media_url null', async () => {
    const h = makeService({
      rows: [{ ...message(1), kind: 'image', media_path: 'p/1.webp', product_id: null }],
    });
    h.signedUrl.mockResolvedValue(null);
    const page = await h.service.messages(COMPANY, 3, {});
    expect(page.items[0]).toMatchObject({ media_url: null, product_id: null });
  });

  it('sin más mensajes no da cursor', async () => {
    const h = makeService({ rows: [message(2), message(1)] });
    const page = await h.service.messages(COMPANY, 3, {});
    expect(page.items.map((item) => item.id)).toEqual([1, 2]);
    expect(page.next_before).toBeNull();
  });

  it('con before trae solo los anteriores, siempre del mismo negocio y chat', async () => {
    const h = makeService({ rows: [] });
    await h.service.messages(COMPANY, 3, { before: 50, limit: 20 });
    const [sql, params] = h.sqlCall('FROM sales_bot_messages');
    expect(sql).toMatch(/m\.company_id = \$1 AND m\.conversation_id = \$2 AND m\.id < \$3/);
    expect(params).toEqual(['13', '3', '50', 21]);
  });

  it('el límite se acota', async () => {
    const h = makeService({ rows: [] });
    await h.service.messages(COMPANY, 3, { limit: 5000 });
    expect(h.sqlCall('FROM sales_bot_messages')[1].at(-1)).toBe(201);
  });

  it('chat ajeno: 404', async () => {
    const h = makeService({ conversation: null });
    await expect(h.service.messages(COMPANY, 3, {})).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('AgentChatsService.takeover / release', () => {
  it('tomar el control: toma manual en el canal de la toma, aviso en el hilo y tiempo real', async () => {
    const h = makeService({
      conversation: conversation({ channel: 'whatsapp-web', chat_id: '5730@s.whatsapp.net' }),
    });
    await h.service.takeover(COMPANY, 3, USER);
    expect(h.takeManual).toHaveBeenCalledWith(COMPANY, 'whatsapp', '5730@s.whatsapp.net', USER);
    expect(h.record).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'whatsapp-web',
        author: 'system',
        kind: 'notice',
        text: 'Enrique Pacheco tomó el control del chat',
      }),
    );
    expect(h.notify).toHaveBeenCalledWith(COMPANY, 3, 'control');
  });

  it('tomar de nuevo un chat que ya es mío no repite el aviso', async () => {
    const h = makeService();
    h.getState.mockResolvedValue({ ...humanControl, taken_by_user_id: 4 });
    await h.service.takeover(COMPANY, 3, USER);
    expect(h.takeManual).toHaveBeenCalled();
    expect(h.record).not.toHaveBeenCalled();
  });

  it('tomar un chat que tenía otra persona sí deja el aviso', async () => {
    const h = makeService();
    h.getState.mockResolvedValue({ ...humanControl, taken_by_user_id: 99 });
    await h.service.takeover(COMPANY, 3, USER);
    expect(h.record).toHaveBeenCalled();
  });

  it('devolver al agente: quita la toma y deja el aviso', async () => {
    const h = makeService();
    h.getState.mockResolvedValue(humanControl);
    await h.service.release(COMPANY, 3, USER);
    expect(h.release).toHaveBeenCalledWith(COMPANY, 'telegram', '900');
    expect(h.record).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Enrique Pacheco devolvió el chat al agente' }),
    );
    expect(h.notify).toHaveBeenCalledWith(COMPANY, 3, 'control');
  });

  it('devolver un chat que ya atendía el agente es idempotente (sin aviso)', async () => {
    const h = makeService();
    await h.service.release(COMPANY, 3, USER);
    expect(h.release).toHaveBeenCalled();
    expect(h.record).not.toHaveBeenCalled();
  });

  it('sin nombre, el aviso dice "Una persona"', async () => {
    const h = makeService();
    await h.service.takeover(COMPANY, 3, { userId: 4, name: null });
    expect(h.record).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Una persona tomó el control del chat' }),
    );
  });

  it('chat ajeno: 404 sin tocar la toma', async () => {
    const h = makeService({ conversation: null });
    await expect(h.service.takeover(COMPANY, 3, USER)).rejects.toBeInstanceOf(NotFoundException);
    expect(h.takeManual).not.toHaveBeenCalled();
  });
});

describe('AgentChatsService.send', () => {
  const expectCode = async (promise: Promise<unknown>, type: unknown, code: string) => {
    const error = await promise.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(type as never);
    expect((error as { getResponse: () => { code: string } }).getResponse().code).toBe(code);
  };

  it('sin el control del chat no se puede responder (409)', async () => {
    const h = makeService();
    await expectCode(
      h.service.send(COMPANY, 3, USER, { text: 'hola' }),
      ConflictException,
      'AGENT_CHAT_NOT_IN_HUMAN_CONTROL',
    );
    expect(h.telegramSend).not.toHaveBeenCalled();
    expect(h.recordOrThrow).not.toHaveBeenCalled();
  });

  it('Telegram directo: envía desde el servidor, registra y lo pone en la memoria del agente', async () => {
    const h = makeService();
    h.getState.mockResolvedValue(humanControl);
    const view = await h.service.send(COMPANY, 3, USER, { text: '  Hola Ana, te atiendo yo  ' });

    expect(h.telegramSend).toHaveBeenCalledWith('900', 'Hola Ana, te atiendo yo', undefined);
    expect(h.recordOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'telegram',
        chatId: '900',
        author: 'human',
        authorUserId: 4,
        authorName: 'Enrique Pacheco',
        text: 'Hola Ana, te atiendo yo',
      }),
    );
    expect(h.append).toHaveBeenCalledWith(
      { companyId: COMPANY, channel: 'telegram', chatId: '900' },
      { role: 'assistant', content: 'Hola Ana, te atiendo yo' },
    );
    expect(view).toMatchObject({ id: 88, author: 'human', text: 'Hola Ana, te atiendo yo' });
  });

  it('una pausa automática (respondió desde el teléfono) también permite responder', async () => {
    const h = makeService();
    h.getState.mockResolvedValue({
      mode: 'auto',
      paused_until: '2026-12-08T05:00:00.000Z',
      taken_by_user_id: null,
      taken_by_name: null,
    });
    await h.service.send(COMPANY, 3, USER, { text: 'hola' });
    expect(h.telegramSend).toHaveBeenCalled();
  });

  it('Telegram Business: responde al chat sin el prefijo y con la conexión guardada', async () => {
    const h = makeService({
      conversation: conversation({ chat_id: 'b:900', telegram_business_connection_id: 'BC-1' }),
    });
    h.getState.mockResolvedValue(humanControl);
    await h.service.send(COMPANY, 3, USER, { text: 'hola' });
    expect(h.telegramSend).toHaveBeenCalledWith('900', 'hola', 'BC-1');
  });

  it('Telegram Business sin conexión guardada: 409 sin enviar', async () => {
    const h = makeService({ conversation: conversation({ chat_id: 'b:900' }) });
    h.getState.mockResolvedValue(humanControl);
    await expectCode(
      h.service.send(COMPANY, 3, USER, { text: 'hola' }),
      ConflictException,
      'AGENT_CHAT_CHANNEL_UNAVAILABLE',
    );
    expect(h.telegramSend).not.toHaveBeenCalled();
  });

  it('Telegram sin token configurado: 409', async () => {
    const h = makeService();
    h.getState.mockResolvedValue(humanControl);
    h.getTelegramEntity.mockResolvedValue({ telegram_token: null });
    await expectCode(
      h.service.send(COMPANY, 3, USER, { text: 'hola' }),
      ConflictException,
      'AGENT_CHAT_CHANNEL_UNAVAILABLE',
    );
  });

  it('si Telegram no entrega el mensaje: 502 y NO se registra ni se guarda en la memoria', async () => {
    const h = makeService();
    h.getState.mockResolvedValue(humanControl);
    h.telegramSend.mockResolvedValue(false);
    await expectCode(
      h.service.send(COMPANY, 3, USER, { text: 'hola' }),
      BadGatewayException,
      'AGENT_CHAT_SEND_FAILED',
    );
    expect(h.recordOrThrow).not.toHaveBeenCalled();
    expect(h.append).not.toHaveBeenCalled();
  });

  it('WhatsApp Cloud: envía con el número del negocio y el token compartido si no tiene propio', async () => {
    const h = makeService({
      conversation: conversation({ channel: 'whatsapp', chat_id: '573001112233' }),
    });
    h.getState.mockResolvedValue(humanControl);
    await h.service.send(COMPANY, 3, USER, { text: 'hola' });
    expect(h.whatsappSend).toHaveBeenCalledWith({
      phoneNumberId: '111',
      to: '573001112233',
      text: 'hola',
      token: 'shared-token',
    });
    expect(h.getState).toHaveBeenCalledWith(COMPANY, 'whatsapp', '573001112233');
  });

  it('WhatsApp Cloud sin número configurado: 409', async () => {
    const h = makeService({ conversation: conversation({ channel: 'whatsapp', chat_id: '5730' }) });
    h.getState.mockResolvedValue(humanControl);
    h.getEntity.mockResolvedValue(null);
    await expectCode(
      h.service.send(COMPANY, 3, USER, { text: 'hola' }),
      ConflictException,
      'AGENT_CHAT_CHANNEL_UNAVAILABLE',
    );
  });

  it('WhatsApp Cloud que falla: 502', async () => {
    const h = makeService({ conversation: conversation({ channel: 'whatsapp', chat_id: '5730' }) });
    h.getState.mockResolvedValue(humanControl);
    h.whatsappSend.mockResolvedValue(false);
    await expect(h.service.send(COMPANY, 3, USER, { text: 'hola' })).rejects.toBeInstanceOf(
      BadGatewayException,
    );
    expect(h.recordOrThrow).not.toHaveBeenCalled();
  });

  it('WhatsApp por QR: el servidor no envía; exige que el escritorio ya lo haya enviado (409)', async () => {
    const h = makeService({
      conversation: conversation({ channel: 'whatsapp-web', chat_id: '5730@s.whatsapp.net' }),
    });
    h.getState.mockResolvedValue(humanControl);
    await expectCode(
      h.service.send(COMPANY, 3, USER, { text: 'hola' }),
      ConflictException,
      'AGENT_CHAT_SEND_VIA_DESKTOP',
    );
    expect(h.recordOrThrow).not.toHaveBeenCalled();
  });

  it('WhatsApp por QR ya enviado por el escritorio: solo se registra (con su id) y va a la memoria', async () => {
    const h = makeService({
      conversation: conversation({ channel: 'whatsapp-web', chat_id: '5730@s.whatsapp.net' }),
    });
    h.getState.mockResolvedValue(humanControl);
    await h.service.send(COMPANY, 3, USER, {
      text: 'hola',
      delivered_externally: true,
      external_message_id: 'OUT-1',
    });
    expect(h.telegramSend).not.toHaveBeenCalled();
    expect(h.whatsappSend).not.toHaveBeenCalled();
    expect(h.recordOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'whatsapp-web', externalMessageId: 'OUT-1' }),
    );
    expect(h.append).toHaveBeenCalledWith(
      { companyId: COMPANY, channel: 'whatsapp-web', chatId: '5730@s.whatsapp.net' },
      { role: 'assistant', content: 'hola' },
    );
  });

  it('un mensaje ya registrado (reintento del escritorio) no se duplica en la memoria', async () => {
    const h = makeService({
      conversation: conversation({ channel: 'whatsapp-web', chat_id: '5730@s.whatsapp.net' }),
    });
    h.getState.mockResolvedValue(humanControl);
    h.recordOrThrow.mockResolvedValue({ conversation_id: 3, message_id: null });
    await h.service.send(COMPANY, 3, USER, { text: 'hola', delivered_externally: true });
    expect(h.append).not.toHaveBeenCalled();
  });

  it('una plataforma sin emisor todavía (Messenger): 409', async () => {
    const h = makeService({ conversation: conversation({ channel: 'messenger', chat_id: 'm1' }) });
    h.getState.mockResolvedValue(humanControl);
    await expectCode(
      h.service.send(COMPANY, 3, USER, { text: 'hola' }),
      ConflictException,
      'AGENT_CHAT_CHANNEL_UNAVAILABLE',
    );
  });

  it.each([
    ['vacío', '   '],
    ['demasiado largo', 'a'.repeat(4001)],
  ])('un mensaje %s se rechaza sin enviar', async (_label, text) => {
    const h = makeService();
    h.getState.mockResolvedValue(humanControl);
    await expectCode(
      h.service.send(COMPANY, 3, USER, { text }),
      ConflictException,
      'AGENT_CHAT_INVALID_MESSAGE',
    );
    expect(h.telegramSend).not.toHaveBeenCalled();
  });

  it('chat ajeno: 404', async () => {
    const h = makeService({ conversation: null });
    await expect(h.service.send(COMPANY, 3, USER, { text: 'hola' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('parseCursor', () => {
  it.each([
    ['2026-12-07 08:00:00.123456-05~8', { at: '2026-12-07 08:00:00.123456-05', id: '8' }],
    ['2026-12-07 13:00:00+00~12', { at: '2026-12-07 13:00:00+00', id: '12' }],
    ['2026-12-07T13:00:00.5Z~3', { at: '2026-12-07T13:00:00.5Z', id: '3' }],
  ])('acepta %s', (cursor, expected) => {
    expect(parseCursor(cursor)).toEqual(expected);
  });

  it.each([undefined, '', 'sin-separador', '~8', '2026-12-07~x', 'ayer~8', "1' OR 1=1~8"])(
    'rechaza %p',
    (cursor) => {
      expect(parseCursor(cursor)).toBeNull();
    },
  );
});

describe('phoneFromChatId', () => {
  it.each([
    ['573001112233', 'whatsapp', '573001112233'],
    ['573001112233@s.whatsapp.net', 'whatsapp-web', '573001112233'],
    ['573001112233:12@s.whatsapp.net', 'whatsapp-web', '573001112233'],
    ['12345678901234@lid', 'whatsapp-web', null],
    ['900', 'telegram', null],
  ])('%s (%s) → %p', (chatId, channel, expected) => {
    expect(phoneFromChatId(chatId, channel)).toBe(expected);
  });
});

describe('AgentChatsService · negocio conectado directo con Meta', () => {
  const qrChat = conversation({
    channel: 'whatsapp-web',
    chat_id: '573001112233@s.whatsapp.net',
    control_mode: 'manual',
  });

  it('un chat abierto por QR pasa a responderse desde el servidor', async () => {
    const h = makeService({ conversation: qrChat });
    h.isConnected.mockResolvedValue(true);
    await expect(h.service.findOne(COMPANY, 3)).resolves.toMatchObject({ send_via: 'server' });
  });

  it('sin conexión directa sigue saliendo por el escritorio', async () => {
    const h = makeService({ conversation: qrChat });
    await expect(h.service.findOne(COMPANY, 3)).resolves.toMatchObject({ send_via: 'desktop' });
  });

  it('un chat con identidad oculta (@lid, sin número) no se puede mandar por Meta', async () => {
    const h = makeService({
      conversation: conversation({ channel: 'whatsapp-web', chat_id: '999@lid' }),
    });
    h.isConnected.mockResolvedValue(true);
    await expect(h.service.findOne(COMPANY, 3)).resolves.toMatchObject({ send_via: 'desktop' });
  });

  it('responde ese chat por Meta al número del cliente y lo registra', async () => {
    const h = makeService({ conversation: qrChat });
    h.isConnected.mockResolvedValue(true);
    h.getState.mockResolvedValue(humanControl);
    await h.service.send(COMPANY, 3, USER, { text: 'Hola' });
    expect(h.outboundSend).toHaveBeenCalledWith(COMPANY, '573001112233', 'Hola');
    expect(h.recordOrThrow).toHaveBeenCalled();
  });

  it('un chat de la Cloud API conectada usa el envío con ventana de 24 h', async () => {
    const h = makeService({
      conversation: conversation({ channel: 'whatsapp', chat_id: '573001112233' }),
    });
    h.getState.mockResolvedValue(humanControl);
    h.getEntity.mockResolvedValue({ whatsapp_connected_at: new Date() });
    await h.service.send(COMPANY, 3, USER, { text: 'Hola' });
    expect(h.outboundSend).toHaveBeenCalledWith(COMPANY, '573001112233', 'Hola');
    expect(h.whatsappSend).not.toHaveBeenCalled();
  });

  it('con la ventana cerrada propaga el motivo y no registra el mensaje', async () => {
    const h = makeService({ conversation: qrChat });
    h.isConnected.mockResolvedValue(true);
    h.getState.mockResolvedValue(humanControl);
    h.outboundSend.mockRejectedValue(new Error('WHATSAPP_WINDOW_CLOSED'));
    await expect(h.service.send(COMPANY, 3, USER, { text: 'Hola' })).rejects.toThrow(
      'WHATSAPP_WINDOW_CLOSED',
    );
    expect(h.recordOrThrow).not.toHaveBeenCalled();
  });
});

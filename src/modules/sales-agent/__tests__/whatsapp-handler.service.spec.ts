import type { PendingChatsService } from '../pending-chats.service';
import type { FollowUpService } from '../follow-up.service';
import type { WhatsappWindowService } from '../channels/whatsapp/whatsapp-window.service';
import type { WhatsappOutboundService } from '../channels/whatsapp/whatsapp-outbound.service';
import type { ProductPhotoReader } from '../product-photo-reader.service';
import type { ConfigService } from '@nestjs/config';

import type { WhatsappConfig } from '@/config/whatsapp.config';

import { WhatsappHandlerService } from '../channels/whatsapp/whatsapp-handler.service';
import { WhatsappClient } from '../channels/whatsapp/whatsapp.client';
import type { WhatsappIncomingMessage } from '../channels/whatsapp/whatsapp-webhook.parser';
import type { SalesAgentService } from '../seller-agent.service';
import type { SalesBotConfigService } from '../sales-bot-config.service';
import type { SalesBotTakeoverService } from '../sales-bot-takeover.service';
import type { AgentChatLogService } from '../agent-chat-log.service';
import { SellerSessionStore } from '../internal/session-store';
import { ChatReplyCoalescer } from '../internal/chat-reply-coalescer';
import type { SalesBotConfigEntity } from '../entities/sales-bot-config.entity';
import type { SalesAgentAccessService } from '@/modules/sales-agent-access/sales-agent-access.service';

const waConfig: WhatsappConfig = {
  appSecret: 'secret',
  verifyToken: 'verify',
  accessToken: 'shared-token',
  graphApiVersion: 'v21.0',
};

const message = (overrides?: Partial<WhatsappIncomingMessage>): WhatsappIncomingMessage => ({
  phoneNumberId: '111',
  from: '573001112233',
  text: 'Hola, ¿tienes arroz?',
  senderName: 'María',
  messageId: 'wamid.1',
  ...overrides,
});

const tenant = (overrides?: Partial<SalesBotConfigEntity>): SalesBotConfigEntity =>
  ({
    company_id: '7',
    channel: 'whatsapp',
    enabled: true,
    whatsapp_phone_number_id: '111',
    whatsapp_access_token: null,
    owner_chat_id: null,
    ...overrides,
  }) as SalesBotConfigEntity;

interface Harness {
  handler: WhatsappHandlerService;
  warmUp: jest.Mock;
  handleMessage: jest.Mock;
  findTenant: jest.Mock;
  sendText: jest.SpyInstance;
  sessionReset: jest.Mock;
  isEnabled: jest.Mock;
  isPaused: jest.Mock;
  record: jest.Mock;
  append: jest.Mock;
  typing: jest.Mock;
  readPhoto: jest.Mock;
  uploadMedia: jest.SpyInstance;
  sendImage: jest.SpyInstance;
  coalescer: ChatReplyCoalescer;
  agent: SalesAgentService;
  pause: jest.Mock;
  notify: jest.Mock;
  attachPendingContext: jest.Mock;
  wasRecentlySent: jest.Mock;
  lastInboundAt: jest.Mock;
  notifyOwner: jest.Mock;
  downloadMedia: jest.SpyInstance;
  flagError: jest.Mock;
  /** Procesa y espera a que la respuesta agrupada (si la hay) salga. */
  run: (messages: WhatsappIncomingMessage[]) => Promise<void>;
}

const makeHandler = (tenantRow: SalesBotConfigEntity | null): Harness => {
  const configService = {
    getOrThrow: jest.fn().mockReturnValue(waConfig),
  } as unknown as ConfigService;

  const handleMessage = jest
    .fn()
    .mockResolvedValue({ reply: 'Claro, ¿cuánto llevas?', orders: [] });
  const warmUp = jest.fn().mockResolvedValue(undefined);
  const agent = {
    hasOwnAi: jest.fn().mockResolvedValue(true),
    isReady: jest.fn().mockReturnValue(true),
    isMuted: jest.fn().mockResolvedValue(false),
    transcribeAudio: jest.fn().mockResolvedValue('¿tienes uva pasa?'),
    warmUp,
    handleMessage,
    greeting: jest
      .fn()
      .mockResolvedValue('Buenos días, soy Diana de Granero La 21. ¿Qué necesitas?'),
  } as unknown as SalesAgentService;

  const sessionReset = jest.fn();
  const memory: unknown[] = [];
  const append = jest.fn((_key: string, turn: unknown) => {
    memory.push(turn);
    return [...memory];
  });
  const sessions = {
    append,
    history: jest.fn(() => Promise.resolve([...memory])),
    reset: sessionReset,
    markDay: jest.fn().mockReturnValue(true),
    rememberOrder: jest.fn().mockReturnValue(true),
    pruneExpired: jest.fn(),
  } as unknown as SellerSessionStore;

  const findTenant = jest.fn().mockResolvedValue(tenantRow);
  const botConfig = {
    findActiveWhatsappByPhoneNumberId: findTenant,
  } as unknown as SalesBotConfigService;

  const sendText = jest.spyOn(WhatsappClient.prototype, 'sendText').mockResolvedValue(true);
  jest.spyOn(WhatsappClient.prototype, 'markRead').mockResolvedValue(undefined);

  const isEnabled = jest.fn().mockResolvedValue(true);
  const access = { isEnabled } as unknown as SalesAgentAccessService;

  const isPaused = jest.fn().mockResolvedValue(false);
  const pause = jest.fn().mockResolvedValue({ paused_until: null });
  const takeovers = { isPaused, pause } as unknown as SalesBotTakeoverService;
  const record = jest.fn().mockResolvedValue({ conversation_id: 3, message_id: 1 });
  const notify = jest.fn();
  const typing = jest.fn();
  const photosSentToday = jest.fn().mockResolvedValue(new Set());
  const chatLog = { record, typing, notify, photosSentToday } as unknown as AgentChatLogService;
  const readPhoto = jest.fn().mockResolvedValue({
    data: Buffer.from('img'),
    mimeType: 'image/webp',
    filename: 'jamaica.webp',
  });
  const photos = { read: readPhoto } as unknown as ProductPhotoReader;
  const uploadMedia = jest
    .spyOn(WhatsappClient.prototype, 'uploadMedia')
    .mockResolvedValue('MEDIA-1');
  const sendImage = jest.spyOn(WhatsappClient.prototype, 'sendImage').mockResolvedValue(true);
  const coalescer = new ChatReplyCoalescer({ graceMs: 0, maxWaitMs: 0 });

  const attachPendingContext = jest.fn().mockResolvedValue(false);
  const wasRecentlySent = jest.fn().mockResolvedValue(false);
  const followUps = { attachPendingContext, wasRecentlySent } as unknown as FollowUpService;
  const lastInboundAt = jest.fn().mockResolvedValue(null);
  const windows = { lastInboundAt } as unknown as WhatsappWindowService;
  const notifyOwner = jest.fn().mockResolvedValue(true);
  const outbound = { notifyOwner } as unknown as WhatsappOutboundService;
  const downloadMedia = jest
    .spyOn(WhatsappClient.prototype, 'downloadMedia')
    .mockResolvedValue(Buffer.from('audio'));

  const flagError = jest.fn().mockResolvedValue(undefined);
  const handler = new WhatsappHandlerService(
    configService,
    agent,
    sessions,
    botConfig,
    access,
    takeovers,
    chatLog,
    coalescer,
    photos,
    followUps,
    windows,
    outbound,
    { flagError } as unknown as PendingChatsService,
  );
  const run = async (messages: WhatsappIncomingMessage[]) => {
    await handler.process(messages);
    await coalescer.whenIdle();
  };
  return {
    warmUp,
    handler,
    handleMessage,
    findTenant,
    sendText,
    sessionReset,
    isEnabled,
    isPaused,
    record,
    append,
    typing,
    coalescer,
    run,
    readPhoto,
    uploadMedia,
    sendImage,
    agent,
    pause,
    notify,
    attachPendingContext,
    wasRecentlySent,
    lastInboundAt,
    notifyOwner,
    downloadMedia,
    flagError,
  };
};

afterEach(() => jest.restoreAllMocks());

describe('WhatsappHandlerService.process', () => {
  it('con el agente inhabilitado desde el panel no responde ni llama a la IA', async () => {
    const h = makeHandler(tenant());
    h.isEnabled.mockResolvedValue(false);
    await h.run([message()]);
    expect(h.handleMessage).not.toHaveBeenCalled();
    expect(h.sendText).not.toHaveBeenCalled();
  });

  it('ignora un mensaje cuyo número no pertenece a ningún negocio activo', async () => {
    const h = makeHandler(null);
    await h.run([message()]);
    expect(h.handleMessage).not.toHaveBeenCalled();
    expect(h.sendText).not.toHaveBeenCalled();
  });

  it('rutea al negocio y responde con el texto del vendedor', async () => {
    const h = makeHandler(tenant());
    await h.run([message()]);

    expect(h.handleMessage).toHaveBeenCalledTimes(1);
    const [ctx] = h.handleMessage.mock.calls[0];
    expect(ctx).toMatchObject({ companyId: 7, channel: 'whatsapp', chatId: '573001112233' });

    expect(h.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        phoneNumberId: '111',
        to: '573001112233',
        text: 'Claro, ¿cuánto llevas?',
        token: 'shared-token',
      }),
    );
  });

  it('usa el token propio del negocio si lo tiene', async () => {
    const h = makeHandler(tenant({ whatsapp_access_token: 'propio-token' }));
    await h.run([message()]);
    expect(h.sendText).toHaveBeenCalledWith(expect.objectContaining({ token: 'propio-token' }));
  });

  it('no reprocesa una reentrega con el mismo messageId', async () => {
    const h = makeHandler(tenant());
    await h.run([message()]);
    await h.run([message()]); // misma id
    expect(h.handleMessage).toHaveBeenCalledTimes(1);
  });

  it('un comando de reinicio resetea la sesión y envía el saludo del bot, sin IA', async () => {
    const h = makeHandler(tenant());
    await h.run([message({ text: '/start', messageId: 'wamid.reset' })]);
    expect(h.sessionReset).toHaveBeenCalledTimes(1);
    expect(h.handleMessage).not.toHaveBeenCalled();
    expect(h.sendText).toHaveBeenCalledTimes(1);
    expect(h.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Buenos días, soy Diana de Granero La 21. ¿Qué necesitas?',
      }),
    );
  });

  it('pasa al agente la marca de primer mensaje del día', async () => {
    const h = makeHandler(tenant());
    await h.run([message()]);
    expect(h.handleMessage.mock.calls[0][2]).toMatchObject({ firstMessageOfDay: true });
  });

  it('no responde si no hay token (ni propio ni compartido)', async () => {
    const configService = {
      getOrThrow: jest.fn().mockReturnValue({ ...waConfig, accessToken: '' }),
    } as unknown as ConfigService;
    const handleMessage = jest.fn();
    const agent = {
      isReady: () => true,
      warmUp: jest.fn().mockResolvedValue(undefined),
      handleMessage,
    } as unknown as SalesAgentService;
    const sessions = {
      append: jest.fn(),
      reset: jest.fn(),
      rememberOrder: jest.fn(),
      pruneExpired: jest.fn(),
    } as unknown as SellerSessionStore;
    const botConfig = {
      findActiveWhatsappByPhoneNumberId: jest.fn().mockResolvedValue(tenant()),
    } as unknown as SalesBotConfigService;
    const sendText = jest.spyOn(WhatsappClient.prototype, 'sendText').mockResolvedValue(true);
    jest.spyOn(WhatsappClient.prototype, 'markRead').mockResolvedValue(undefined);

    const access = {
      isEnabled: jest.fn().mockResolvedValue(true),
    } as unknown as SalesAgentAccessService;
    const handler = new WhatsappHandlerService(
      configService,
      agent,
      sessions,
      botConfig,
      access,
      { isPaused: jest.fn().mockResolvedValue(false) } as unknown as SalesBotTakeoverService,
      { record: jest.fn(), typing: jest.fn() } as unknown as AgentChatLogService,
      new ChatReplyCoalescer({ graceMs: 0, maxWaitMs: 0 }),
      { read: jest.fn() } as unknown as ProductPhotoReader,
      {} as unknown as FollowUpService,
      {} as unknown as WhatsappWindowService,
      {} as unknown as WhatsappOutboundService,
      {} as unknown as PendingChatsService,
    );
    await handler.process([message()]);

    expect(handleMessage).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });
});

describe('WhatsappHandlerService · filtro de mensajes fuera de tema', () => {
  it('silent: no envía nada', async () => {
    const h = makeHandler(tenant());
    h.handleMessage.mockResolvedValue({ reply: '', orders: [], silent: true });
    await h.run([message({ messageId: 'wamid.silent' })]);
    expect(h.sendText).not.toHaveBeenCalled();
  });
});

describe('WhatsappHandlerService · toma de control e historial (Agente → Chats)', () => {
  it('registra el mensaje del cliente y la respuesta del agente', async () => {
    const h = makeHandler(tenant());
    await h.run([message({ displayPhoneNumber: '+57 316 138 4577' })]);

    expect(h.record.mock.calls.map(([input]) => input)).toEqual([
      expect.objectContaining({
        companyId: 7,
        channel: 'whatsapp',
        chatId: '573001112233',
        author: 'customer',
        text: 'Hola, ¿tienes arroz?',
        externalMessageId: 'wamid.1',
        customerDisplayName: 'María',
        customerPhone: '573001112233',
        channelAccount: '+57 316 138 4577',
      }),
      expect.objectContaining({
        author: 'agent',
        text: 'Claro, ¿cuánto llevas?',
        externalMessageId: null,
      }),
    ]);
  });

  it('sin cuenta de IA propia: registra el mensaje y no responde', async () => {
    const h = makeHandler(tenant());
    (h.agent.hasOwnAi as jest.Mock).mockResolvedValue(false);
    await h.run([message()]);
    expect(h.record).toHaveBeenCalledTimes(1);
    expect(h.handleMessage).not.toHaveBeenCalled();
    expect(h.sendText).not.toHaveBeenCalled();
    expect(h.downloadMedia).not.toHaveBeenCalled();
  });

  it('con el chat en manos de una persona NO responde, pero guarda el mensaje en la memoria', async () => {
    const h = makeHandler(tenant());
    h.isPaused.mockResolvedValue(true);
    await h.run([message()]);

    expect(h.isPaused).toHaveBeenCalledWith(7, 'whatsapp', '573001112233');
    expect(h.handleMessage).not.toHaveBeenCalled();
    expect(h.sendText).not.toHaveBeenCalled();
    expect(h.append).toHaveBeenCalledWith(
      { companyId: 7, channel: 'whatsapp', chatId: '573001112233' },
      { role: 'user', content: 'Hola, ¿tienes arroz?' },
    );
    expect(h.record).toHaveBeenCalledTimes(1);
  });

  it('con el chat tomado tampoco responde a "reiniciar"', async () => {
    const h = makeHandler(tenant());
    h.isPaused.mockResolvedValue(true);
    await h.run([message({ text: 'reiniciar' })]);
    expect(h.sessionReset).not.toHaveBeenCalled();
    expect(h.sendText).not.toHaveBeenCalled();
  });

  it('si una persona toma el chat mientras la IA piensa, descarta la respuesta', async () => {
    const h = makeHandler(tenant());
    h.isPaused
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    await h.run([message()]);
    expect(h.handleMessage).toHaveBeenCalled();
    expect(h.sendText).not.toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Claro, ¿cuánto llevas?' }),
    );
    expect(h.record).toHaveBeenCalledTimes(1);
  });

  it('el saludo de "reiniciar" queda en el historial', async () => {
    const h = makeHandler(tenant());
    await h.run([message({ text: 'reiniciar' })]);
    expect(h.record.mock.calls.map(([input]) => (input as { author: string }).author)).toEqual([
      'customer',
      'agent',
    ]);
  });

  it('con el agente inhabilitado no registra nada', async () => {
    const h = makeHandler(tenant());
    h.isEnabled.mockResolvedValue(false);
    await h.run([message()]);
    expect(h.record).not.toHaveBeenCalled();
  });
});

describe('WhatsappHandlerService — ráfagas (un webhook por mensaje)', () => {
  it('4 webhooks en paralelo del mismo cliente → UNA respuesta que lee todo', async () => {
    const h = makeHandler(tenant());
    const texts = ['Hola', 'Tienes flor de jamaica y', 'Arandanos??', '???'];
    await Promise.all(
      texts.map((text, index) =>
        h.handler.process([message({ messageId: `wamid.${index}`, text })]),
      ),
    );
    await h.coalescer.whenIdle();

    expect(h.handleMessage).toHaveBeenCalledTimes(1);
    const turns = h.handleMessage.mock.calls[0][1] as Array<{ content: string }>;
    expect(turns.map((turn) => turn.content)).toEqual(texts);
    expect(h.sendText).toHaveBeenCalledTimes(1);
  });

  it('avisa "escribiendo…" y lo apaga al responder', async () => {
    const h = makeHandler(tenant());
    await h.run([message()]);
    expect(h.typing).toHaveBeenNthCalledWith(1, 7, 3, true);
    expect(h.typing).toHaveBeenLastCalledWith(7, 3, false);
  });
});

describe('WhatsappHandlerService — fotos de productos', () => {
  const photo = (id: number, name: string) => ({ product_id: id, path: `p/${id}.webp`, name });

  it('una foto + texto corto → sube la imagen y la envía con el texto como pie', async () => {
    const h = makeHandler(tenant());
    h.handleMessage.mockResolvedValue({
      reply: 'Sí, a $8.000',
      orders: [],
      images: [photo(55, 'JAMAICA')],
    });
    await h.run([message({ text: 'jamaica?' })]);
    expect(h.uploadMedia).toHaveBeenCalledWith(
      expect.objectContaining({ phoneNumberId: '111', mimeType: 'image/webp' }),
    );
    expect(h.sendImage).toHaveBeenCalledWith(
      expect.objectContaining({ to: '573001112233', mediaId: 'MEDIA-1', caption: 'Sí, a $8.000' }),
    );
    expect(h.sendText).not.toHaveBeenCalled();
    expect(h.record).toHaveBeenCalledWith(
      expect.objectContaining({
        author: 'agent',
        kind: 'image',
        productId: 55,
        text: 'Foto: Jamaica',
      }),
    );
  });

  it('varias fotos → cada una con su nombre y después el texto', async () => {
    const h = makeHandler(tenant());
    h.handleMessage.mockResolvedValue({
      reply: 'Tengo ambas',
      orders: [],
      images: [photo(1, 'JAMAICA'), photo(2, 'ARÁNDANOS')],
    });
    await h.run([message()]);
    expect(h.sendImage.mock.calls.map(([args]) => (args as { caption: string }).caption)).toEqual([
      'Jamaica',
      'Arándanos',
    ]);
    expect(h.sendText).toHaveBeenCalledWith(expect.objectContaining({ text: 'Tengo ambas' }));
  });

  it('si WhatsApp rechaza la subida, el texto sale igual', async () => {
    const h = makeHandler(tenant());
    h.uploadMedia.mockResolvedValue(null);
    h.handleMessage.mockResolvedValue({
      reply: 'Sí, a $8.000',
      orders: [],
      images: [photo(55, 'JAMAICA')],
    });
    await h.run([message()]);
    expect(h.sendImage).not.toHaveBeenCalled();
    expect(h.sendText).toHaveBeenCalledWith(expect.objectContaining({ text: 'Sí, a $8.000' }));
  });
});

describe('WhatsappHandlerService · cancelación de la respuesta en curso', () => {
  it('un mensaje nuevo aborta la respuesta en curso y se responde UNA vez a todo', async () => {
    const h = makeHandler(tenant());
    let firstSignal: AbortSignal | undefined;
    h.handleMessage
      .mockImplementationOnce(
        (_ctx: unknown, _turns: unknown, options: { signal: AbortSignal }) =>
          new Promise((resolve) => {
            firstSignal = options.signal;
            options.signal.addEventListener('abort', () =>
              resolve({ reply: '', orders: [], aborted: true }),
            );
          }),
      )
      .mockResolvedValueOnce({ reply: 'Sí, tengo arroz y frijol', orders: [] });

    await h.handler.process([message({ messageId: 'wamid.a', text: 'Hola' })]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await h.handler.process([message({ messageId: 'wamid.b', text: 'arroz y frijol?' })]);
    await h.coalescer.whenIdle();

    expect(firstSignal?.aborted).toBe(true);
    expect(h.handleMessage).toHaveBeenCalledTimes(2);
    expect(h.sendText).toHaveBeenCalledTimes(1);
    expect(h.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Sí, tengo arroz y frijol' }),
    );
    expect(h.typing.mock.calls.filter((call) => call[2] === false)).toHaveLength(1);
  });

  it('pasa señal, commit y hora de llegada al agente', async () => {
    const h = makeHandler(tenant());
    await h.run([message()]);
    expect(h.handleMessage.mock.calls[0][2]).toMatchObject({
      signal: expect.any(AbortSignal),
      onCommit: expect.any(Function),
      receivedAt: expect.any(Number),
    });
  });

  it('una respuesta abortada sin nada nuevo no se envía', async () => {
    const h = makeHandler(tenant());
    h.handleMessage.mockResolvedValueOnce({ reply: '', orders: [], aborted: true });
    await h.run([message()]);
    expect(h.sendText).not.toHaveBeenCalled();
    expect(h.typing).toHaveBeenLastCalledWith(7, 3, false);
  });
});

describe('WhatsappHandlerService · precarga del agente', () => {
  it('precarga el agente del negocio UNA vez (en el primer mensaje)', async () => {
    const h = makeHandler(tenant());
    await h.run([message({ messageId: 'wamid.w1' })]);
    await h.run([message({ messageId: 'wamid.w2', text: 'y frijol?' })]);
    expect(h.warmUp).toHaveBeenCalledTimes(1);
    expect(h.warmUp).toHaveBeenCalledWith(7);
  });
});

describe('WhatsappHandlerService · notas de voz', () => {
  const voice = message({
    text: '',
    messageId: 'wamid.voice',
    audio: { mediaId: 'MEDIA-9', mimeType: 'audio/ogg' },
  });

  it('descarga, transcribe y responde como a un texto', async () => {
    const h = makeHandler(tenant());
    await h.run([voice]);
    expect(h.downloadMedia).toHaveBeenCalledWith(
      expect.objectContaining({ mediaId: 'MEDIA-9', token: 'shared-token' }),
    );
    expect(h.record).toHaveBeenCalledWith(
      expect.objectContaining({ author: 'customer', text: '¿tienes uva pasa?', kind: 'audio' }),
    );
    expect(h.handleMessage).toHaveBeenCalledTimes(1);
  });

  it('si no se entiende, pide repetir sin llamar al vendedor', async () => {
    const h = makeHandler(tenant());
    h.downloadMedia.mockResolvedValue(null);
    await h.run([voice]);
    expect(h.handleMessage).not.toHaveBeenCalled();
    expect(h.sendText).toHaveBeenCalledTimes(1);
    expect(h.record).toHaveBeenCalledWith(
      expect.objectContaining({ author: 'customer', text: 'Nota de voz' }),
    );
  });

  it('con una persona al mando no gasta en transcribir ni responde', async () => {
    const h = makeHandler(tenant());
    h.isPaused.mockResolvedValue(true);
    await h.run([voice]);
    expect(h.downloadMedia).not.toHaveBeenCalled();
    expect(h.sendText).not.toHaveBeenCalled();
    expect(h.append).not.toHaveBeenCalled();
  });

  it('en silencio por fuera de tema no transcribe ni contesta', async () => {
    const h = makeHandler(tenant());
    (h.agent.isMuted as jest.Mock).mockResolvedValue(true);
    await h.run([voice]);
    expect(h.downloadMedia).not.toHaveBeenCalled();
    expect(h.sendText).not.toHaveBeenCalled();
  });
});

describe('WhatsappHandlerService · lo que se escribe desde el teléfono (coexistencia)', () => {
  const echo = {
    phoneNumberId: '111',
    to: '573001112233',
    text: 'Ya te lo envío',
    messageId: 'wamid.echo',
    sentAt: Date.parse('2026-12-10T15:00:00Z'),
  };

  it('pausa al agente en ese chat y guarda el mensaje como persona', async () => {
    const h = makeHandler(tenant());
    await h.handler.processEchoes([echo]);
    expect(h.pause).toHaveBeenCalledWith(7, 'whatsapp', '573001112233');
    expect(h.record).toHaveBeenCalledWith(
      expect.objectContaining({ author: 'human', text: 'Ya te lo envío' }),
    );
    expect(h.append).toHaveBeenCalledWith(expect.anything(), {
      role: 'assistant',
      content: 'Ya te lo envío',
    });
    expect(h.notify).toHaveBeenCalledWith(7, 3, 'control');
  });

  it('una foto o sticker (sin texto) igual pausa, sin registrar mensaje', async () => {
    const h = makeHandler(tenant());
    await h.handler.processEchoes([{ ...echo, text: '' }]);
    expect(h.pause).toHaveBeenCalled();
    expect(h.record).not.toHaveBeenCalled();
  });

  it('la bienvenida automática (segundos después del cliente) no pausa', async () => {
    const h = makeHandler(tenant());
    h.lastInboundAt.mockResolvedValue(new Date(echo.sentAt - 3_000));
    await h.handler.processEchoes([echo]);
    expect(h.pause).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('una respuesta minutos después del cliente sí es de una persona', async () => {
    const h = makeHandler(tenant());
    h.lastInboundAt.mockResolvedValue(new Date(echo.sentAt - 5 * 60_000));
    await h.handler.processEchoes([echo]);
    expect(h.pause).toHaveBeenCalled();
  });

  it('un saludo de seguimiento enviado desde el teléfono no apaga al agente', async () => {
    const h = makeHandler(tenant());
    h.wasRecentlySent.mockResolvedValue(true);
    await h.handler.processEchoes([echo]);
    expect(h.pause).not.toHaveBeenCalled();
    expect(h.record).not.toHaveBeenCalled();
  });

  it('no procesa dos veces la misma reentrega', async () => {
    const h = makeHandler(tenant());
    await h.handler.processEchoes([echo]);
    await h.handler.processEchoes([echo]);
    expect(h.pause).toHaveBeenCalledTimes(1);
  });

  it('sin negocio activo o con el agente inhabilitado no hace nada', async () => {
    const none = makeHandler(null);
    await none.handler.processEchoes([echo]);
    expect(none.pause).not.toHaveBeenCalled();

    const disabled = makeHandler(tenant());
    disabled.isEnabled.mockResolvedValue(false);
    await disabled.handler.processEchoes([echo]);
    expect(disabled.pause).not.toHaveBeenCalled();
  });

  it('un fallo interno no se propaga al webhook', async () => {
    const h = makeHandler(tenant());
    h.pause.mockRejectedValue(new Error('bd caída'));
    await expect(h.handler.processEchoes([echo])).resolves.toBeUndefined();
  });
});

describe('WhatsappHandlerService · clientes sin número (nombre de usuario)', () => {
  const BSUID = 'CO.13491208655302741918';

  it('le responde a su BSUID y no inventa un teléfono en el historial', async () => {
    const h = makeHandler(tenant());
    await h.run([message({ from: BSUID, senderName: '@maritorres' })]);
    expect(h.sendText).toHaveBeenCalledWith(expect.objectContaining({ to: BSUID }));
    expect(h.record).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: BSUID, customerPhone: null }),
    );
    expect(h.attachPendingContext).toHaveBeenCalledWith(expect.anything(), {
      chatId: BSUID,
      phone: undefined,
    });
  });

  it('respeta la toma de control de ese chat', async () => {
    const h = makeHandler(tenant());
    h.isPaused.mockResolvedValue(true);
    await h.run([message({ from: BSUID })]);
    expect(h.sendText).not.toHaveBeenCalled();
  });

  it('si el dueño responde desde el teléfono, pausa por número y por BSUID', async () => {
    const h = makeHandler(tenant());
    await h.handler.processEchoes([
      {
        phoneNumberId: '111',
        to: '573001112233',
        toUserId: BSUID,
        text: 'Ya te atiendo',
        messageId: 'wamid.echo.bsuid',
        sentAt: Date.now(),
      },
    ]);
    expect(h.pause).toHaveBeenCalledWith(7, 'whatsapp', '573001112233');
    expect(h.pause).toHaveBeenCalledWith(7, 'whatsapp', BSUID);
  });
});

describe('WhatsappHandlerService · aviso al dueño', () => {
  it('con la conexión directa usa el envío que respeta la ventana de 24 h', async () => {
    const h = makeHandler(
      tenant({
        owner_chat_id: '573009990000',
        whatsapp_connected_at: new Date(),
        whatsapp_access_token: 'propio',
      }),
    );
    h.handleMessage.mockResolvedValue({ reply: 'Listo', orders: [], notices: ['Cancelaron'] });
    await h.run([message({ messageId: 'wamid.owner' })]);
    expect(h.notifyOwner).toHaveBeenCalledWith(
      7,
      { phoneNumberId: '111', token: 'propio' },
      '573009990000',
      'Cancelaron',
    );
  });

  it('con la configuración antigua sigue enviando texto directo', async () => {
    const h = makeHandler(tenant({ owner_chat_id: '573009990000' }));
    h.handleMessage.mockResolvedValue({ reply: 'Listo', orders: [], notices: ['Cancelaron'] });
    await h.run([message({ messageId: 'wamid.owner2' })]);
    expect(h.notifyOwner).not.toHaveBeenCalled();
    expect(h.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ to: '573009990000', text: 'Cancelaron' }),
    );
  });
});

describe('WhatsappHandlerService · Agente → Pendientes', () => {
  const key = { companyId: 7, channel: 'whatsapp', chatId: '573001112233' };

  it('si WhatsApp no entrega la respuesta, queda pendiente', async () => {
    const { run, sendText, flagError } = makeHandler(tenant());
    sendText.mockResolvedValue(false);
    await run([message()]);
    expect(flagError).toHaveBeenCalledWith(key, 'send_failed');
  });

  it('si la respuesta revienta, queda pendiente', async () => {
    const { run, handleMessage, flagError } = makeHandler(tenant());
    handleMessage.mockRejectedValue(new Error('boom'));
    await run([message()]);
    expect(flagError).toHaveBeenCalledWith(key, 'exception');
  });

  it('entregada: no marca nada', async () => {
    const { run, flagError } = makeHandler(tenant());
    await run([message()]);
    expect(flagError).not.toHaveBeenCalled();
  });
});

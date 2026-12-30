import type { PendingChatsService } from '../pending-chats.service';
import type { ProductPhotoReader } from '../product-photo-reader.service';
import {
  conversationIdOf,
  TELEGRAM_TYPING_REFRESH_MS,
  TelegramBotWorker,
} from '../channels/telegram/telegram-bot.worker';
import type { TelegramClient, TelegramIncomingMessage } from '../channels/telegram/telegram.client';
import { AUDIO_NOT_UNDERSTOOD_REPLY, type SalesAgentService } from '../seller-agent.service';
import type { SalesBotTakeoverService } from '../sales-bot-takeover.service';
import type { AgentChatLogService } from '../agent-chat-log.service';
import type { SellerSessionStore } from '../internal/session-store';
import type { ClosedOrder } from '../internal/types';
import { ChatReplyCoalescer } from '../internal/chat-reply-coalescer';

const COMPANY_ID = 7;

const order: ClosedOrder = {
  items: [{ name: 'Arroz x 500g', quantity: 2, unit_price: 3000, line_total: 6000 }],
  total: 6000,
  channel: 'telegram',
  chat_id: '900',
};

const clientMessage = (
  overrides: Partial<TelegramIncomingMessage> = {},
): TelegramIncomingMessage => ({
  updateId: 1,
  chatId: '900',
  text: 'Hola, ¿tienes arroz?',
  senderName: 'Ana',
  ...overrides,
});

const businessMessage = (
  overrides: Partial<TelegramIncomingMessage> = {},
): TelegramIncomingMessage =>
  clientMessage({
    businessConnectionId: 'BC-1',
    fromBusinessSide: false,
    sentByBot: false,
    ...overrides,
  });

const makeWorker = (ownerChatId: string | null = '111') => {
  const sendMessage = jest.fn().mockResolvedValue(undefined);
  const sendTyping = jest.fn().mockResolvedValue(undefined);
  const downloadFile = jest.fn().mockResolvedValue({ data: 'T2dnUw==' });
  const sendPhoto = jest.fn().mockResolvedValue(true);
  const client = { sendMessage, sendTyping, downloadFile, sendPhoto } as unknown as TelegramClient;
  const readPhoto = jest.fn().mockResolvedValue({
    data: Buffer.from('img'),
    mimeType: 'image/webp',
    filename: 'jamaica.webp',
  });
  const photos = { read: readPhoto } as unknown as ProductPhotoReader;

  const handleMessage = jest.fn().mockResolvedValue({ reply: 'Claro, ¿cuánto?', orders: [] });
  const greeting = jest.fn().mockResolvedValue('¡Hola! Soy Diana.');
  const transcribeAudio = jest.fn().mockResolvedValue('¿tienes maní dulce?');
  const isMuted = jest.fn().mockResolvedValue(false);
  const hasOwnAi = jest.fn().mockResolvedValue(true);
  const agent = {
    handleMessage,
    greeting,
    transcribeAudio,
    isMuted,
    hasOwnAi,
  } as unknown as SalesAgentService;

  const reset = jest.fn();
  const markDay = jest.fn().mockReturnValue(true);
  // Memoria en vivo: `history` devuelve lo que se fue agregando.
  const memory: unknown[] = [];
  const append = jest.fn((_key: string, turn: unknown) => {
    memory.push(turn);
    return [...memory];
  });
  const history = jest.fn(() => Promise.resolve([...memory]));
  const rememberOrder = jest.fn().mockReturnValue(true);
  const sessions = {
    reset,
    markDay,
    append,
    history,
    rememberOrder,
  } as unknown as SellerSessionStore;

  const isPaused = jest.fn().mockResolvedValue(false);
  const pause = jest.fn().mockResolvedValue({ paused_until: '2026-10-31T05:00:00.000Z' });
  const takeovers = { isPaused, pause } as unknown as SalesBotTakeoverService;

  const record = jest.fn().mockResolvedValue({ conversation_id: 3, message_id: 1 });
  const typing = jest.fn();
  const photosSentToday = jest.fn().mockResolvedValue(new Set());
  const chatLog = { record, typing, photosSentToday } as unknown as AgentChatLogService;
  // Sin espera en los tests: la ráfaga se responde en el siguiente tick.
  const coalescer = new ChatReplyCoalescer({ graceMs: 0, maxWaitMs: 0 });

  const flagError = jest.fn().mockResolvedValue(undefined);
  const worker = new TelegramBotWorker({
    companyId: COMPANY_ID,
    token: 'token',
    ownerChatId,
    pollIntervalMs: 0,
    longPollTimeoutSec: 0,
    agent,
    sessions,
    takeovers,
    chatLog,
    coalescer,
    photos,
    client,
    pending: { flagError } as unknown as PendingChatsService,
  });

  /** Procesa un update y espera a que la respuesta (si la hay) salga. */
  const run = async (update: TelegramIncomingMessage) => {
    await worker.process(update);
    await coalescer.whenIdle();
  };

  return {
    sendPhoto,
    readPhoto,
    photosSentToday,
    worker,
    run,
    coalescer,
    history,
    typing,
    memory,
    isMuted,
    hasOwnAi,
    downloadFile,
    transcribeAudio,
    sendMessage,
    sendTyping,
    handleMessage,
    greeting,
    reset,
    markDay,
    append,
    rememberOrder,
    isPaused,
    pause,
    record,
    flagError,
  };
};

describe('conversationIdOf', () => {
  it('un chat directo con el bot usa el chat id tal cual', () => {
    expect(conversationIdOf(clientMessage())).toBe('900');
  });

  it('un chat de la cuenta Business va aparte con prefijo b:', () => {
    expect(conversationIdOf(businessMessage())).toBe('b:900');
  });
});

describe('TelegramBotWorker.process — chat directo', () => {
  it('responde al cliente y guarda los turnos', async () => {
    const h = makeWorker();
    await h.run(clientMessage());

    expect(h.sendTyping).toHaveBeenCalledWith('900', undefined);
    expect(h.handleMessage).toHaveBeenCalledWith(
      {
        companyId: COMPANY_ID,
        channel: 'telegram',
        chatId: '900',
        chatDisplayName: 'Ana',
        conversation: { companyId: COMPANY_ID, channel: 'telegram', chatId: '900' },
      },
      expect.any(Array),
      expect.objectContaining({ firstMessageOfDay: true }),
    );
    expect(h.sendMessage).toHaveBeenCalledWith('900', 'Claro, ¿cuánto?', undefined);
    expect(h.append).toHaveBeenCalledTimes(2);
  });

  it('ignora updates sin texto (fotos, stickers)', async () => {
    const h = makeWorker();
    await h.run(clientMessage({ text: '' }));
    expect(h.handleMessage).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it('/start reinicia la sesión y saluda sin llamar a la IA de conversación', async () => {
    const h = makeWorker();
    await h.run(clientMessage({ text: '/start' }));
    expect(h.reset).toHaveBeenCalled();
    expect(h.greeting).toHaveBeenCalledWith(COMPANY_ID);
    expect(h.sendMessage).toHaveBeenCalledWith('900', '¡Hola! Soy Diana.', undefined);
    expect(h.handleMessage).not.toHaveBeenCalled();
  });

  it('avisa al dueño de un pedido cerrado una sola vez', async () => {
    const h = makeWorker();
    h.handleMessage.mockResolvedValue({ reply: 'Listo', orders: [order] });
    h.rememberOrder.mockReturnValueOnce(true).mockReturnValueOnce(false);

    await h.run(clientMessage());
    await h.run(clientMessage());

    const ownerCalls = h.sendMessage.mock.calls.filter(([chat]) => chat === '111');
    expect(ownerCalls).toHaveLength(1);
  });

  it('sin chat del dueño no intenta avisar', async () => {
    const h = makeWorker(null);
    h.handleMessage.mockResolvedValue({ reply: 'Listo', orders: [order] });
    await h.run(clientMessage());
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('envía al dueño los avisos del negocio (cliente canceló / pide cambio)', async () => {
    const h = makeWorker();
    h.handleMessage.mockResolvedValue({
      reply: 'Listo',
      orders: [],
      notices: ['❌ EL CLIENTE CANCELÓ EL PEDIDO P-1'],
    });
    await h.run(clientMessage());
    expect(h.sendMessage).toHaveBeenCalledWith('111', '❌ EL CLIENTE CANCELÓ EL PEDIDO P-1');
  });

  it('sin chat del dueño, los avisos no se envían', async () => {
    const h = makeWorker(null);
    h.handleMessage.mockResolvedValue({ reply: 'Listo', orders: [], notices: ['aviso'] });
    await h.run(clientMessage());
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe('TelegramBotWorker.process — Telegram Business y toma de control', () => {
  it('responde por la conexión Business y usa la conversación b:', async () => {
    const h = makeWorker();
    await h.run(businessMessage());

    expect(h.isPaused).toHaveBeenCalledWith(COMPANY_ID, 'telegram', 'b:900');
    expect(h.sendTyping).toHaveBeenCalledWith('900', 'BC-1');
    expect(h.sendMessage).toHaveBeenCalledWith('900', 'Claro, ¿cuánto?', 'BC-1');
    expect(h.markDay).toHaveBeenCalledWith(
      { companyId: COMPANY_ID, channel: 'telegram', chatId: 'b:900' },
      expect.any(String),
    );
  });

  it('si el dueño escribe en el chat, pausa el agente y no responde', async () => {
    const h = makeWorker();
    await h.run(businessMessage({ fromBusinessSide: true, text: 'yo le atiendo' }));

    expect(h.pause).toHaveBeenCalledWith(COMPANY_ID, 'telegram', 'b:900');
    expect(h.handleMessage).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it('una foto del dueño (sin texto) también toma el control', async () => {
    const h = makeWorker();
    await h.run(businessMessage({ fromBusinessSide: true, text: '' }));
    expect(h.pause).toHaveBeenCalledWith(COMPANY_ID, 'telegram', 'b:900');
  });

  it('los mensajes que envió el propio bot NO cuentan como toma de control', async () => {
    const h = makeWorker();
    await h.run(businessMessage({ fromBusinessSide: true, sentByBot: true }));
    expect(h.pause).not.toHaveBeenCalled();
    expect(h.handleMessage).not.toHaveBeenCalled();
  });

  it('sin cuenta de IA propia: registra el mensaje y no responde ni transcribe', async () => {
    const h = makeWorker();
    h.hasOwnAi.mockResolvedValue(false);
    await h.run(businessMessage());
    expect(h.record).toHaveBeenCalled();
    expect(h.handleMessage).not.toHaveBeenCalled();
    expect(h.transcribeAudio).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it('con el chat pausado no responde al cliente', async () => {
    const h = makeWorker();
    h.isPaused.mockResolvedValue(true);
    await h.run(businessMessage());
    expect(h.handleMessage).not.toHaveBeenCalled();
    expect(h.sendTyping).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it('con el chat pausado tampoco responde a /start', async () => {
    const h = makeWorker();
    h.isPaused.mockResolvedValue(true);
    await h.run(businessMessage({ text: '/start' }));
    expect(h.greeting).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it('si una persona toma el chat mientras la IA piensa, descarta la respuesta', async () => {
    const h = makeWorker();
    // Libre al llegar y al empezar a responder; tomado cuando la IA termina.
    h.isPaused
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    h.handleMessage.mockResolvedValue({ reply: 'Listo', orders: [order] });

    await h.run(businessMessage());

    expect(h.handleMessage).toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect(h.append).toHaveBeenCalledTimes(1);
  });
});

describe('TelegramBotWorker.process — notas de voz', () => {
  const voiceMessage = (overrides: Partial<TelegramIncomingMessage> = {}) =>
    clientMessage({ text: '', voice: { fileId: 'F1', mimeType: 'audio/ogg' }, ...overrides });

  it('descarga y transcribe la nota de voz, y la atiende como texto', async () => {
    const h = makeWorker();
    await h.run(voiceMessage());

    expect(h.downloadFile).toHaveBeenCalledWith('F1');
    expect(h.transcribeAudio).toHaveBeenCalledWith({
      companyId: COMPANY_ID,
      data: 'T2dnUw==',
      mime_type: 'audio/ogg',
    });
    const [, turns] = h.handleMessage.mock.calls[0];
    expect(turns[turns.length - 1]).toEqual({ role: 'user', content: '¿tienes maní dulce?' });
    expect(h.sendMessage).toHaveBeenCalledWith('900', 'Claro, ¿cuánto?', undefined);
  });

  it('si no se entiende, pide que lo escriba (por la conexión Business si aplica)', async () => {
    const h = makeWorker();
    h.transcribeAudio.mockResolvedValue(null);
    await h.run(voiceMessage({ businessConnectionId: 'BC-1', fromBusinessSide: false }));
    expect(h.sendMessage).toHaveBeenCalledWith('900', AUDIO_NOT_UNDERSTOOD_REPLY, 'BC-1');
    expect(h.handleMessage).not.toHaveBeenCalled();
  });

  it('si la descarga falla, no transcribe y pide que lo escriba', async () => {
    const h = makeWorker();
    h.downloadFile.mockResolvedValue(null);
    await h.run(voiceMessage());
    expect(h.transcribeAudio).not.toHaveBeenCalled();
    expect(h.sendMessage).toHaveBeenCalledWith('900', AUDIO_NOT_UNDERSTOOD_REPLY, undefined);
  });

  it('con el chat pausado no descarga ni transcribe', async () => {
    const h = makeWorker();
    h.isPaused.mockResolvedValue(true);
    await h.run(voiceMessage({ businessConnectionId: 'BC-1' }));
    expect(h.downloadFile).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it('una nota de voz del DUEÑO en un chat Business toma el control (no se transcribe)', async () => {
    const h = makeWorker();
    await h.run(
      voiceMessage({ businessConnectionId: 'BC-1', fromBusinessSide: true, sentByBot: false }),
    );
    expect(h.pause).toHaveBeenCalled();
    expect(h.downloadFile).not.toHaveBeenCalled();
  });
});

describe('TelegramBotWorker.process — filtro de mensajes fuera de tema', () => {
  it('silent: no responde ni guarda la respuesta', async () => {
    const h = makeWorker();
    h.handleMessage.mockResolvedValue({ reply: '', orders: [], silent: true });
    await h.run(clientMessage());
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect(h.append).toHaveBeenCalledTimes(1); // solo el mensaje del cliente
  });

  it('en silencio: /start no reinicia ni saluda; la nota de voz no se transcribe', async () => {
    const h = makeWorker();
    h.isMuted.mockResolvedValue(true);
    await h.run(clientMessage({ text: '/start' }));
    await h.run(clientMessage({ text: '', voice: { fileId: 'F1', mimeType: 'audio/ogg' } }));
    expect(h.reset).not.toHaveBeenCalled();
    expect(h.greeting).not.toHaveBeenCalled();
    expect(h.downloadFile).not.toHaveBeenCalled();
    expect(h.sendMessage).not.toHaveBeenCalled();
  });
});

describe('TelegramBotWorker.process — historial de Agente → Chats', () => {
  const recorded = (h: ReturnType<typeof makeWorker>) =>
    h.record.mock.calls.map(([input]) => input as Record<string, unknown>);

  it('registra el mensaje del cliente (con su id) y la respuesta del agente', async () => {
    const h = makeWorker();
    await h.run(clientMessage({ messageId: 55 }));

    expect(recorded(h)).toEqual([
      expect.objectContaining({
        companyId: COMPANY_ID,
        channel: 'telegram',
        chatId: '900',
        author: 'customer',
        text: 'Hola, ¿tienes arroz?',
        kind: 'text',
        externalMessageId: '900:55',
        customerDisplayName: 'Ana',
      }),
      expect.objectContaining({
        author: 'agent',
        text: 'Claro, ¿cuánto?',
        externalMessageId: null,
        customerDisplayName: null,
      }),
    ]);
  });

  it('en Telegram Business guarda la conexión para poder responder desde la app', async () => {
    const h = makeWorker();
    await h.run(businessMessage());
    expect(recorded(h)[0]).toMatchObject({
      chatId: 'b:900',
      telegramBusinessConnectionId: 'BC-1',
    });
  });

  it('el saludo de /start también queda en el historial', async () => {
    const h = makeWorker();
    await h.run(clientMessage({ text: '/start' }));
    expect(recorded(h).map((m) => [m.author, m.text])).toEqual([
      ['customer', '/start'],
      ['agent', '¡Hola! Soy Diana.'],
    ]);
  });

  it('con el chat en manos de una persona: registra al cliente y lo guarda en la memoria, sin responder', async () => {
    const h = makeWorker();
    h.isPaused.mockResolvedValue(true);
    await h.run(businessMessage({ text: '¿ya salió mi pedido?' }));

    expect(recorded(h)).toEqual([
      expect.objectContaining({ author: 'customer', text: '¿ya salió mi pedido?' }),
    ]);
    expect(h.append).toHaveBeenCalledWith(
      { companyId: COMPANY_ID, channel: 'telegram', chatId: 'b:900' },
      { role: 'user', content: '¿ya salió mi pedido?' },
    );
    expect(h.markDay).toHaveBeenCalled();
    expect(h.handleMessage).not.toHaveBeenCalled();
  });

  it('con el chat en manos de una persona, una nota de voz queda como "Nota de voz" sin transcribir', async () => {
    const h = makeWorker();
    h.isPaused.mockResolvedValue(true);
    await h.run(businessMessage({ text: '', voice: { fileId: 'F1', mimeType: 'audio/ogg' } }));
    expect(recorded(h)).toEqual([
      expect.objectContaining({ author: 'customer', text: 'Nota de voz', kind: 'audio' }),
    ]);
    expect(h.transcribeAudio).not.toHaveBeenCalled();
    expect(h.append).not.toHaveBeenCalled();
  });

  it('lo que escribe una persona desde la cuenta Business queda como mensaje humano y en la memoria', async () => {
    const h = makeWorker();
    await h.run(
      businessMessage({ fromBusinessSide: true, text: 'Hola Ana, ya te lo envío', messageId: 8 }),
    );
    expect(recorded(h)).toEqual([
      expect.objectContaining({
        author: 'human',
        text: 'Hola Ana, ya te lo envío',
        externalMessageId: '900:8',
        customerDisplayName: null,
      }),
    ]);
    expect(h.append).toHaveBeenCalledWith(
      { companyId: COMPANY_ID, channel: 'telegram', chatId: 'b:900' },
      { role: 'assistant', content: 'Hola Ana, ya te lo envío' },
    );
  });

  it('si el mensaje humano ya estaba registrado, no se duplica en la memoria', async () => {
    const h = makeWorker();
    h.record.mockResolvedValue({ conversation_id: 3, message_id: null });
    await h.run(businessMessage({ fromBusinessSide: true, text: 'ya voy' }));
    expect(h.append).not.toHaveBeenCalled();
  });

  it('lo que envió el propio bot por la cuenta Business no se registra dos veces', async () => {
    const h = makeWorker();
    await h.run(businessMessage({ fromBusinessSide: true, sentByBot: true }));
    expect(h.record).not.toHaveBeenCalled();
  });

  it('la nota de voz transcrita queda como audio con su texto', async () => {
    const h = makeWorker();
    await h.run(clientMessage({ text: '', voice: { fileId: 'F1', mimeType: 'audio/ogg' } }));
    expect(recorded(h)[0]).toMatchObject({
      author: 'customer',
      text: '¿tienes maní dulce?',
      kind: 'audio',
    });
  });

  it('si la IA no entiende el audio, registra la nota y la respuesta de "escríbelo"', async () => {
    const h = makeWorker();
    h.transcribeAudio.mockResolvedValue(null);
    await h.run(clientMessage({ text: '', voice: { fileId: 'F1', mimeType: 'audio/ogg' } }));
    expect(recorded(h).map((m) => [m.author, m.kind ?? 'text'])).toEqual([
      ['customer', 'audio'],
      ['agent', 'text'],
    ]);
  });

  it('si una persona toma el chat mientras la IA piensa, la respuesta descartada no se registra', async () => {
    const h = makeWorker();
    // Libre al llegar y al empezar a responder; tomado cuando la IA termina.
    h.isPaused
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    await h.run(clientMessage());
    expect(recorded(h).map((m) => m.author)).toEqual(['customer']);
  });
});

describe('TelegramBotWorker — ráfagas de mensajes', () => {
  const burst = ['Hola', 'Tienes flor de jamaica y', 'Arandanos??', '???'];

  it('4 mensajes seguidos → UNA sola respuesta que lee todos', async () => {
    const h = makeWorker();
    for (const [index, text] of burst.entries()) {
      await h.worker.process(clientMessage({ updateId: index + 1, messageId: index + 1, text }));
    }
    await h.coalescer.whenIdle();

    expect(h.handleMessage).toHaveBeenCalledTimes(1);
    const turns = h.handleMessage.mock.calls[0][1] as Array<{ role: string; content: string }>;
    expect(turns.map((turn) => turn.content)).toEqual(burst);
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    // Los 4 quedan en el historial de Agente → Chats, más la respuesta.
    expect(h.record.mock.calls.map(([input]) => (input as { author: string }).author)).toEqual([
      'customer',
      'customer',
      'customer',
      'customer',
      'agent',
    ]);
  });

  it('saluda si CUALQUIER mensaje de la ráfaga fue el primero del día', async () => {
    const h = makeWorker();
    h.markDay.mockReturnValueOnce(true).mockReturnValue(false);
    await h.worker.process(clientMessage({ text: 'Hola' }));
    await h.worker.process(clientMessage({ text: 'tienes café?' }));
    await h.coalescer.whenIdle();
    expect(h.handleMessage.mock.calls[0][2]).toMatchObject({ firstMessageOfDay: true });
  });

  it('si el cliente sigue escribiendo mientras la IA piensa, descarta y responde a todo junto', async () => {
    const h = makeWorker();
    let release: () => void = () => undefined;
    h.handleMessage
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ reply: 'Hola, ¿en qué te ayudo?', orders: [] });
          }),
      )
      .mockResolvedValueOnce({ reply: 'Sí tengo jamaica y arándanos', orders: [] });

    await h.worker.process(clientMessage({ text: 'Hola' }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await h.worker.process(clientMessage({ text: 'tienes jamaica y arándanos?' }));
    release();
    await h.coalescer.whenIdle();

    expect(h.handleMessage).toHaveBeenCalledTimes(2);
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.sendMessage).toHaveBeenCalledWith('900', 'Sí tengo jamaica y arándanos', undefined);
  });

  it('una respuesta que cerró un pedido NO se descarta aunque lleguen más mensajes', async () => {
    const h = makeWorker();
    let release: () => void = () => undefined;
    h.handleMessage
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ reply: 'Pedido confirmado', orders: [order] });
          }),
      )
      .mockResolvedValueOnce({ reply: 'Con gusto', orders: [] });

    await h.worker.process(clientMessage({ text: 'sí, confirmo' }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await h.worker.process(clientMessage({ text: 'gracias' }));
    release();
    await h.coalescer.whenIdle();

    expect(h.sendMessage).toHaveBeenCalledWith('900', 'Pedido confirmado', undefined);
    expect(h.sendMessage).toHaveBeenCalledWith('900', 'Con gusto', undefined);
  });

  it('el mensaje nuevo ABORTA la respuesta en curso (señal real) y se responde una vez', async () => {
    const h = makeWorker();
    let firstSignal: AbortSignal | undefined;
    h.handleMessage
      .mockImplementationOnce(
        (_ctx: unknown, _turns: unknown, options: { signal: AbortSignal }) =>
          new Promise((resolve) => {
            firstSignal = options.signal;
            // Como el vendedor real: al abortarse devuelve `aborted`.
            options.signal.addEventListener('abort', () =>
              resolve({ reply: '', orders: [], aborted: true }),
            );
          }),
      )
      .mockResolvedValueOnce({ reply: 'Sí tengo jamaica', orders: [] });

    await h.worker.process(clientMessage({ text: 'Hola' }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await h.worker.process(clientMessage({ text: 'tienes jamaica?' }));
    await h.coalescer.whenIdle();

    expect(firstSignal?.aborted).toBe(true);
    expect(h.handleMessage).toHaveBeenCalledTimes(2);
    const turns = h.handleMessage.mock.calls[1][1] as Array<{ content: string }>;
    expect(turns.map((turn) => turn.content)).toEqual(['Hola', 'tienes jamaica?']);
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.sendMessage).toHaveBeenCalledWith('900', 'Sí tengo jamaica', undefined);
    // Sigue "escribiendo…" entre la corrida abortada y la buena; se apaga al final.
    expect(h.typing).toHaveBeenLastCalledWith(COMPANY_ID, 3, false);
    expect(h.typing.mock.calls.filter((call) => call[2] === false)).toHaveLength(1);
  });

  it('pasa la señal, el commit y la hora de llegada al agente', async () => {
    const h = makeWorker();
    await h.run(clientMessage({ text: 'tienes café?' }));
    const options = h.handleMessage.mock.calls[0][2] as {
      signal: AbortSignal;
      onCommit: () => void;
      receivedAt: number;
    };
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(typeof options.onCommit).toBe('function');
    expect(options.receivedAt).toBeGreaterThan(0);
  });

  it('una respuesta abortada sin mensajes nuevos (se tomó el control) no envía nada', async () => {
    const h = makeWorker();
    h.handleMessage.mockResolvedValueOnce({ reply: '', orders: [], aborted: true });
    await h.run(clientMessage({ text: 'hola' }));
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect(h.typing).toHaveBeenLastCalledWith(COMPANY_ID, 3, false);
  });

  it('renueva "escribiendo…" en Telegram mientras la IA piensa', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const h = makeWorker();
      let release: () => void = () => undefined;
      h.handleMessage.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ reply: 'Listo', orders: [] });
          }),
      );
      await h.worker.process(clientMessage({ text: 'tienes café?' }));
      await jest.advanceTimersByTimeAsync(10);
      const before = h.sendTyping.mock.calls.length;
      await jest.advanceTimersByTimeAsync(TELEGRAM_TYPING_REFRESH_MS * 2 + 10);
      expect(h.sendTyping.mock.calls.length).toBe(before + 2);
      release();
      await jest.advanceTimersByTimeAsync(10);
      const after = h.sendTyping.mock.calls.length;
      await jest.advanceTimersByTimeAsync(TELEGRAM_TYPING_REFRESH_MS * 3);
      expect(h.sendTyping.mock.calls.length).toBe(after);
    } finally {
      jest.useRealTimers();
    }
  });

  it('avisa "escribiendo…" en Agente → Chats y lo apaga al responder', async () => {
    const h = makeWorker();
    await h.run(clientMessage());
    expect(h.typing).toHaveBeenNthCalledWith(1, COMPANY_ID, 3, true);
    expect(h.typing).toHaveBeenLastCalledWith(COMPANY_ID, 3, false);
  });

  it('si una persona del negocio escribe, la ráfaga pendiente ya no se responde', async () => {
    const h = makeWorker();
    const cancel = jest.spyOn(h.coalescer, 'cancel');
    await h.worker.process(businessMessage({ text: 'hola' }));
    await h.worker.process(businessMessage({ fromBusinessSide: true, text: 'Ya te atiendo yo' }));
    expect(cancel).toHaveBeenCalledWith(`${COMPANY_ID}:telegram:b:900`);
    await h.coalescer.whenIdle();
    expect(h.handleMessage).not.toHaveBeenCalled();
  });

  it('/reiniciar se atiende al instante y descarta lo pendiente', async () => {
    const h = makeWorker();
    await h.worker.process(clientMessage({ text: 'hola' }));
    await h.worker.process(clientMessage({ text: '/reiniciar' }));
    await h.coalescer.whenIdle();
    expect(h.handleMessage).not.toHaveBeenCalled();
    expect(h.sendMessage).toHaveBeenCalledWith('900', '¡Hola! Soy Diana.', undefined);
  });
});

describe('TelegramBotWorker — fotos de productos', () => {
  const jamaica = {
    product_id: 55,
    path: 'inventory_items/7/jamaica.webp',
    name: 'FLOR DE JAMAICA',
  };

  it('una foto + texto corto → la foto con el texto como pie, y queda en el historial', async () => {
    const h = makeWorker();
    h.handleMessage.mockResolvedValue({
      reply: 'Sí, a $8.000 la libra',
      orders: [],
      images: [jamaica],
    });
    await h.run(clientMessage({ text: 'tienes jamaica?' }));

    expect(h.readPhoto).toHaveBeenCalledWith('inventory_items/7/jamaica.webp');
    expect(h.sendPhoto).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: '900', caption: 'Sí, a $8.000 la libra' }),
    );
    expect(h.sendMessage).not.toHaveBeenCalled();
    const kinds = h.record.mock.calls
      .map(([input]) => input as { author: string; kind?: string; productId?: number })
      .filter((input) => input.author === 'agent');
    expect(kinds[0]).toMatchObject({ kind: 'image', productId: 55 });
    // El agente recibió cómo consultar las fotos ya enviadas hoy.
    const options = h.handleMessage.mock.calls[0][2] as { photosSentToday?: () => unknown };
    await options.photosSentToday?.();
    expect(h.photosSentToday).toHaveBeenCalledWith(7, 'telegram', '900');
  });

  it('si la foto no se puede leer, el texto sale igual', async () => {
    const h = makeWorker();
    h.readPhoto.mockResolvedValue(null);
    h.handleMessage.mockResolvedValue({ reply: 'Sí, a $8.000', orders: [], images: [jamaica] });
    await h.run(clientMessage({ text: 'jamaica?' }));
    expect(h.sendPhoto).not.toHaveBeenCalled();
    expect(h.sendMessage).toHaveBeenCalledWith('900', 'Sí, a $8.000', undefined);
  });
});

describe('TelegramBotWorker · Agente → Pendientes', () => {
  it('si Telegram no entrega la respuesta, queda pendiente', async () => {
    const { run, sendMessage, flagError } = makeWorker();
    sendMessage.mockResolvedValue(false);
    await run(clientMessage());
    expect(flagError).toHaveBeenCalledWith(
      { companyId: 7, channel: 'telegram', chatId: '900' },
      'send_failed',
    );
  });

  it('si la respuesta revienta, queda pendiente', async () => {
    const { run, handleMessage, flagError } = makeWorker();
    handleMessage.mockRejectedValue(new Error('boom'));
    await run(clientMessage());
    expect(flagError).toHaveBeenCalledWith(expect.anything(), 'exception');
  });
});

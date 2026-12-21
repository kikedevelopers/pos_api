import type { WhatsappConnectionService } from '../channels/whatsapp/whatsapp-connection.service';
import type { ProductPhotoReader } from '../product-photo-reader.service';
import {
  RELAY_REQUEST_TIMEOUT_MS,
  WhatsappWebRelayService,
} from '../channels/whatsapp-web/whatsapp-web-relay.service';
import type { WhatsappWebIncoming } from '../channels/whatsapp-web/whatsapp-web-relay.service';
import { AUDIO_NOT_UNDERSTOOD_REPLY, type SalesAgentService } from '../seller-agent.service';
import type { SalesBotConfigService } from '../sales-bot-config.service';
import type { SalesBotTakeoverService } from '../sales-bot-takeover.service';
import type { SalesAgentAccessService } from '@/modules/sales-agent-access/sales-agent-access.service';
import type { SellerSessionStore } from '../internal/session-store';
import type { SalesBotConfigEntity } from '../entities/sales-bot-config.entity';
import type { ClosedOrder } from '../internal/types';
import type { FollowUpService } from '../follow-up.service';
import type { AgentChatLogService } from '../agent-chat-log.service';
import { ChatReplyCoalescer } from '../internal/chat-reply-coalescer';

const incoming = (overrides: Partial<WhatsappWebIncoming> = {}): WhatsappWebIncoming => ({
  chat_id: '573001112233@s.whatsapp.net',
  text: 'Hola, ¿tienes arroz?',
  sender_name: 'María',
  message_id: 'MSG-1',
  ...overrides,
});

const order: ClosedOrder = {
  items: [{ name: 'Arroz x 500g', quantity: 2, unit_price: 3000, line_total: 6000 }],
  total: 6000,
  channel: 'whatsapp',
  chat_id: '573001112233@s.whatsapp.net',
};

interface Harness {
  isConnected: jest.Mock;
  isMuted: jest.Mock;
  hasOwnAi: jest.Mock;
  relay: WhatsappWebRelayService;
  accessEnabled: jest.Mock;
  assertEnabled: jest.Mock;
  transcribeAudio: jest.Mock;
  handleMessage: jest.Mock;
  greeting: jest.Mock;
  getEntity: jest.Mock;
  isReady: jest.Mock;
  reset: jest.Mock;
  markDay: jest.Mock;
  rememberOrder: jest.Mock;
  isPaused: jest.Mock;
  pause: jest.Mock;
  attachPendingContext: jest.Mock;
  record: jest.Mock;
  notify: jest.Mock;
  append: jest.Mock;
  typing: jest.Mock;
  signedUrl: jest.Mock;
  coalescer: ChatReplyCoalescer;
  memory: unknown[];
  warmUp: jest.Mock;
}

const GREETING = '¡Buenos días! 😊 Soy Diana, de Granero La 21. ¿En qué te puedo ayudar hoy?';

const makeRelay = (config: Partial<SalesBotConfigEntity> | null): Harness => {
  const handleMessage = jest.fn().mockResolvedValue({ reply: 'Claro, ¿cuánto?', orders: [] });
  const greeting = jest.fn().mockResolvedValue(GREETING);
  const isReady = jest.fn().mockReturnValue(true);
  const transcribeAudio = jest.fn().mockResolvedValue('¿tienes uva pasa?');
  const isMuted = jest.fn().mockResolvedValue(false);
  const warmUp = jest.fn().mockResolvedValue(undefined);
  const hasOwnAi = jest.fn().mockResolvedValue(true);
  const agent = {
    isReady,
    warmUp,
    handleMessage,
    greeting,
    transcribeAudio,
    isMuted,
    hasOwnAi,
  } as unknown as SalesAgentService;

  const reset = jest.fn();
  const markDay = jest.fn().mockReturnValue(true);
  const rememberOrder = jest.fn().mockReturnValue(true);
  const memory: unknown[] = [];
  const append = jest.fn((_key: string, turn: unknown) => {
    memory.push(turn);
    return [...memory];
  });
  const history = jest.fn(() => Promise.resolve([...memory]));
  const sessions = {
    append,
    history,
    reset,
    markDay,
    rememberOrder,
    pruneExpired: jest.fn(),
  } as unknown as SellerSessionStore;

  const getEntity = jest.fn().mockResolvedValue(config);
  const botConfig = { getEntity } as unknown as SalesBotConfigService;

  const isPaused = jest.fn().mockResolvedValue(false);
  const pause = jest.fn().mockResolvedValue({ paused_until: '2026-10-31T05:00:00.000Z' });
  const takeovers = { isPaused, pause } as unknown as SalesBotTakeoverService;

  const accessEnabled = jest.fn().mockResolvedValue(true);
  const assertEnabled = jest.fn().mockResolvedValue(undefined);
  const access = { isEnabled: accessEnabled, assertEnabled } as unknown as SalesAgentAccessService;

  const attachPendingContext = jest.fn().mockResolvedValue(false);
  const followUps = { attachPendingContext } as unknown as FollowUpService;

  const record = jest.fn().mockResolvedValue({ conversation_id: 3, message_id: 1 });
  const notify = jest.fn();
  const typing = jest.fn();
  const photosSentToday = jest.fn().mockResolvedValue(new Set());
  const chatLog = { record, notify, typing, photosSentToday } as unknown as AgentChatLogService;
  const signedUrl = jest.fn((path: string) => Promise.resolve(`/product-images/serve?o=${path}`));
  const photos = { signedUrl } as unknown as ProductPhotoReader;

  // Sin espera en los tests: la ráfaga arranca en el siguiente tick.
  const coalescer = new ChatReplyCoalescer({ graceMs: 0, maxWaitMs: 0 });
  const isConnected = jest.fn().mockResolvedValue(false);
  const connection = { isConnected } as unknown as WhatsappConnectionService;
  const relay = new WhatsappWebRelayService(
    agent,
    sessions,
    botConfig,
    takeovers,
    access,
    followUps,
    chatLog,
    photos,
    coalescer,
    connection,
  );
  return {
    isConnected,
    warmUp,
    coalescer,
    memory,
    signedUrl,
    typing,
    record,
    notify,
    append,
    attachPendingContext,
    relay,
    isMuted,
    hasOwnAi,
    accessEnabled,
    assertEnabled,
    transcribeAudio,
    handleMessage,
    greeting,
    getEntity,
    isReady,
    reset,
    markDay,
    rememberOrder,
    isPaused,
    pause,
  };
};

const enabled = (overrides: Partial<SalesBotConfigEntity> = {}) =>
  ({
    channel: 'whatsapp',
    enabled: true,
    owner_chat_id: null,
    ...overrides,
  }) as Partial<SalesBotConfigEntity>;

describe('WhatsappWebRelayService.reply', () => {
  it('responde con el texto del vendedor y usa el negocio del token', async () => {
    const h = makeRelay(enabled());
    const result = await h.relay.reply(7, incoming());

    expect(result).toEqual({ reply: 'Claro, ¿cuánto?', notifications: [] });
    expect(h.getEntity).toHaveBeenCalledWith(7, 'whatsapp');
    const [ctx] = h.handleMessage.mock.calls[0];
    expect(ctx).toMatchObject({
      companyId: 7,
      channel: 'whatsapp',
      chatId: '573001112233@s.whatsapp.net',
      chatDisplayName: 'María',
    });
  });

  it('chat @lid: pasa el número del cliente y el del negocio que resolvió el escritorio', async () => {
    const h = makeRelay(enabled());
    await h.relay.reply(
      7,
      incoming({
        chat_id: '16660832456755@lid',
        customer_phone: '+57 316 138 4577',
        business_phone: '573110000000',
      }),
    );
    const [ctx] = h.handleMessage.mock.calls[0];
    expect(ctx).toMatchObject({
      chatId: '16660832456755@lid',
      chatPhone: '573161384577',
      channelAccount: '573110000000',
    });
  });

  it('adjunta el seguimiento pendiente (por chat y número) ANTES de marcar el día y atender', async () => {
    const h = makeRelay(enabled());
    h.attachPendingContext.mockResolvedValue(true);
    await h.relay.reply(
      7,
      incoming({ chat_id: '16660832456755@lid', customer_phone: '573161384577' }),
    );
    expect(h.attachPendingContext).toHaveBeenCalledWith(
      { companyId: 7, channel: 'whatsapp-web', chatId: '16660832456755@lid' },
      { chatId: '16660832456755@lid', phone: '573161384577' },
    );
    const attachOrder = h.attachPendingContext.mock.invocationCallOrder[0];
    expect(attachOrder).toBeLessThan(h.markDay.mock.invocationCallOrder[0]);
    expect(attachOrder).toBeLessThan(h.handleMessage.mock.invocationCallOrder[0]);
  });

  it('no busca seguimientos si el agente no va a responder (apagado)', async () => {
    const h = makeRelay(enabled({ enabled: false }));
    await h.relay.reply(7, incoming());
    expect(h.attachPendingContext).not.toHaveBeenCalled();
  });

  it('sin número del cliente, no inventa uno', async () => {
    const h = makeRelay(enabled());
    await h.relay.reply(7, incoming({ chat_id: '1@lid' }));
    expect(h.handleMessage.mock.calls[0][0].chatPhone).toBeUndefined();
  });

  it('no responde si el asistente de WhatsApp está apagado', async () => {
    const h = makeRelay(enabled({ enabled: false }));
    await expect(h.relay.reply(7, incoming())).resolves.toEqual({
      reply: null,
      notifications: [],
    });
    expect(h.handleMessage).not.toHaveBeenCalled();
  });

  it('no responde si el negocio no tiene config de WhatsApp', async () => {
    const h = makeRelay(null);
    await expect(h.relay.reply(7, incoming())).resolves.toEqual({
      reply: null,
      notifications: [],
    });
  });

  it('no responde si la IA no está lista', async () => {
    const h = makeRelay(enabled());
    h.isReady.mockReturnValue(false);
    await expect(h.relay.reply(7, incoming())).resolves.toEqual({
      reply: null,
      notifications: [],
    });
    expect(h.handleMessage).not.toHaveBeenCalled();
  });

  it('ignora texto vacío o chat vacío', async () => {
    const h = makeRelay(enabled());
    await expect(h.relay.reply(7, incoming({ text: '   ' }))).resolves.toEqual({
      reply: null,
      notifications: [],
    });
    await expect(h.relay.reply(7, incoming({ chat_id: '' }))).resolves.toEqual({
      reply: null,
      notifications: [],
    });
    expect(h.handleMessage).not.toHaveBeenCalled();
  });

  it('no responde dos veces el mismo message_id del mismo negocio', async () => {
    const h = makeRelay(enabled());
    await h.relay.reply(7, incoming());
    const second = await h.relay.reply(7, incoming());
    expect(second.reply).toBeNull();
    expect(h.handleMessage).toHaveBeenCalledTimes(1);
  });

  it('el mismo message_id en OTRO negocio sí se procesa', async () => {
    const h = makeRelay(enabled());
    await h.relay.reply(7, incoming());
    await h.relay.reply(8, incoming());
    expect(h.handleMessage).toHaveBeenCalledTimes(2);
  });

  it('un reinicio resetea la sesión y responde con el saludo del bot (sin IA)', async () => {
    const h = makeRelay(enabled());
    const result = await h.relay.reply(7, incoming({ text: '/start', message_id: 'R1' }));
    expect(h.reset).toHaveBeenCalledTimes(1);
    expect(h.greeting).toHaveBeenCalledWith(7);
    expect(result.reply).toBe(GREETING);
    // Marca el día: el siguiente mensaje de hoy no vuelve a presentarse.
    expect(h.markDay).toHaveBeenCalledTimes(1);
    expect(h.handleMessage).not.toHaveBeenCalled();
  });

  it('le dice al agente si es el primer mensaje del día', async () => {
    const h = makeRelay(enabled());
    h.markDay.mockReturnValueOnce(true).mockReturnValueOnce(false);

    await h.relay.reply(7, incoming({ message_id: 'A' }));
    await h.relay.reply(7, incoming({ message_id: 'B' }));

    expect(h.handleMessage.mock.calls[0][2]).toMatchObject({ firstMessageOfDay: true });
    expect(h.handleMessage.mock.calls[1][2]).toMatchObject({ firstMessageOfDay: false });
    // El día se marca con la fecha de hoy (YYYY-MM-DD).
    expect(h.markDay.mock.calls[0][1]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('pedido cerrado → aviso al número del dueño (solo dígitos)', async () => {
    const h = makeRelay(enabled({ owner_chat_id: '+57 300 999 8877' }));
    h.handleMessage.mockResolvedValue({ reply: 'Listo', orders: [order] });

    const result = await h.relay.reply(7, incoming());

    expect(result.notifications).toHaveLength(1);
    expect(result.notifications[0].to).toBe('573009998877');
    expect(result.notifications[0].text).toMatch(/NUEVO PEDIDO/);
  });

  it('pedido cerrado sin número de avisos → no hay notificaciones', async () => {
    const h = makeRelay(enabled({ owner_chat_id: null }));
    h.handleMessage.mockResolvedValue({ reply: 'Listo', orders: [order] });
    const result = await h.relay.reply(7, incoming());
    expect(result.notifications).toEqual([]);
  });

  it('un doble cierre del mismo pedido no se notifica dos veces', async () => {
    const h = makeRelay(enabled({ owner_chat_id: '573009998877' }));
    h.handleMessage.mockResolvedValue({ reply: 'Listo', orders: [order] });
    h.rememberOrder.mockReturnValue(false);
    const result = await h.relay.reply(7, incoming());
    expect(result.notifications).toEqual([]);
  });
});

describe('WhatsappWebRelayService — toma de control humana', () => {
  it('takeover pausa el chat en el canal whatsapp', async () => {
    const h = makeRelay(enabled());
    const result = await h.relay.takeover(7, '  573001112233@s.whatsapp.net ');
    expect(h.pause).toHaveBeenCalledWith(7, 'whatsapp', '573001112233@s.whatsapp.net');
    expect(result.paused_until).toBe('2026-10-31T05:00:00.000Z');
  });

  it('sin cuenta de IA propia no responde ni llama a la IA', async () => {
    const h = makeRelay(enabled());
    h.hasOwnAi.mockResolvedValue(false);
    await expect(h.relay.reply(7, incoming())).resolves.toEqual({
      reply: null,
      notifications: [],
    });
    expect(h.handleMessage).not.toHaveBeenCalled();
    expect(h.record).toHaveBeenCalled();
  });

  it('si un humano tomó el chat, el agente no responde ni llama a la IA', async () => {
    const h = makeRelay(enabled());
    h.isPaused.mockResolvedValue(true);
    await expect(h.relay.reply(7, incoming())).resolves.toEqual({
      reply: null,
      notifications: [],
    });
    expect(h.handleMessage).not.toHaveBeenCalled();
    expect(h.isPaused).toHaveBeenCalledWith(7, 'whatsapp', '573001112233@s.whatsapp.net');
  });

  it('pausado: tampoco responde a un /start', async () => {
    const h = makeRelay(enabled());
    h.isPaused.mockResolvedValue(true);
    const result = await h.relay.reply(7, incoming({ text: '/start', message_id: 'R9' }));
    expect(result.reply).toBeNull();
    expect(h.greeting).not.toHaveBeenCalled();
  });

  it('si el humano interviene MIENTRAS el agente piensa, se descarta la respuesta', async () => {
    const h = makeRelay(enabled({ owner_chat_id: '573009998877' }));
    // Al llegar y al arrancar la IA está libre; al terminar ya lo tomó una persona.
    h.isPaused
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    h.handleMessage.mockResolvedValue({ reply: 'Listo', orders: [order] });

    const result = await h.relay.reply(7, incoming());

    expect(h.handleMessage).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ reply: null, notifications: [] });
  });
});

describe('WhatsappWebRelayService — notas de voz', () => {
  const voice = (overrides: Record<string, string> = {}) =>
    incoming({
      text: '',
      audio_base64: 'T2dnUw==',
      audio_mime_type: 'audio/ogg; codecs=opus',
      ...overrides,
    });

  it('transcribe la nota de voz y la atiende como texto', async () => {
    const h = makeRelay(enabled());
    const result = await h.relay.reply(7, voice());

    expect(h.transcribeAudio).toHaveBeenCalledWith({
      companyId: 7,
      data: 'T2dnUw==',
      mime_type: 'audio/ogg; codecs=opus',
    });
    const [, turns] = h.handleMessage.mock.calls[0];
    expect(turns[turns.length - 1]).toEqual({ role: 'user', content: '¿tienes uva pasa?' });
    expect(result.reply).toBe('Claro, ¿cuánto?');
  });

  it('si no se entiende el audio, pide que lo escriba (sin llamar al vendedor)', async () => {
    const h = makeRelay(enabled());
    h.transcribeAudio.mockResolvedValue(null);
    const result = await h.relay.reply(7, voice());
    expect(result).toEqual({ reply: AUDIO_NOT_UNDERSTOOD_REPLY, notifications: [] });
    expect(h.handleMessage).not.toHaveBeenCalled();
  });

  it('con texto escrito no transcribe nada', async () => {
    const h = makeRelay(enabled());
    await h.relay.reply(7, incoming({ audio_base64: 'T2dnUw==' }));
    expect(h.transcribeAudio).not.toHaveBeenCalled();
  });

  it('sin texto ni audio no responde', async () => {
    const h = makeRelay(enabled());
    await expect(h.relay.reply(7, incoming({ text: '' }))).resolves.toEqual({
      reply: null,
      notifications: [],
    });
  });

  it('con el chat pausado no gasta IA transcribiendo', async () => {
    const h = makeRelay(enabled());
    h.isPaused.mockResolvedValue(true);
    await h.relay.reply(7, voice());
    expect(h.transcribeAudio).not.toHaveBeenCalled();
  });

  it('asistente apagado: no transcribe', async () => {
    const h = makeRelay(enabled({ enabled: false }));
    await h.relay.reply(7, voice());
    expect(h.transcribeAudio).not.toHaveBeenCalled();
  });
});

describe('WhatsappWebRelayService — agente inhabilitado desde el panel', () => {
  it('no responde ni transcribe ni llama a la IA', async () => {
    const h = makeRelay(enabled());
    h.accessEnabled.mockResolvedValue(false);
    const result = await h.relay.reply(
      7,
      incoming({ text: '', audio_base64: 'T2dnUw==', audio_mime_type: 'audio/ogg' }),
    );
    expect(result).toEqual({ reply: null, notifications: [] });
    expect(h.accessEnabled).toHaveBeenCalledWith(7);
    expect(h.transcribeAudio).not.toHaveBeenCalled();
    expect(h.handleMessage).not.toHaveBeenCalled();
  });

  it('la toma de control también queda bloqueada (403)', async () => {
    const h = makeRelay(enabled());
    h.assertEnabled.mockRejectedValue(new Error('SALES_AGENT_NOT_ENABLED'));
    await expect(h.relay.takeover(7, 'chat@s.whatsapp.net')).rejects.toThrow(
      'SALES_AGENT_NOT_ENABLED',
    );
    expect(h.pause).not.toHaveBeenCalled();
  });

  it('envía al número de avisos los avisos del negocio (cancelaciones, solicitudes)', async () => {
    const h = makeRelay(enabled({ owner_chat_id: '+57 300 111 2233' }));
    h.handleMessage.mockResolvedValue({
      reply: 'Listo, cancelado.',
      orders: [],
      notices: ['❌ EL CLIENTE CANCELÓ EL PEDIDO P-1'],
    });
    const result = await h.relay.reply(7, incoming({ message_id: 'N1' }));
    expect(result.notifications).toEqual([
      { to: '573001112233', text: '❌ EL CLIENTE CANCELÓ EL PEDIDO P-1' },
    ]);
  });
});

describe('WhatsappWebRelayService · filtro de mensajes fuera de tema', () => {
  it('conversación en silencio: el agente decide (silent) y no se responde ni se guarda', async () => {
    const h = makeRelay(enabled());
    h.handleMessage.mockResolvedValue({ reply: '', orders: [], silent: true });
    await expect(h.relay.reply(7, incoming({ message_id: 'S1' }))).resolves.toEqual({
      reply: null,
      notifications: [],
    });
  });

  it('en silencio NO transcribe notas de voz (no gasta) ni atiende "/reiniciar"', async () => {
    const h = makeRelay(enabled());
    h.isMuted.mockResolvedValue(true);
    await expect(
      h.relay.reply(7, {
        chat_id: '573001112233@s.whatsapp.net',
        message_id: 'V1',
        audio_base64: 'T2dn',
      }),
    ).resolves.toEqual({ reply: null, notifications: [] });
    await expect(
      h.relay.reply(7, incoming({ text: '/reiniciar', message_id: 'R9' })),
    ).resolves.toEqual({
      reply: null,
      notifications: [],
    });
    expect(h.transcribeAudio).not.toHaveBeenCalled();
    expect(h.reset).not.toHaveBeenCalled();
    expect(h.handleMessage).not.toHaveBeenCalled();
  });

  it('en silencio, un texto normal sí llega al agente (él lo clasifica)', async () => {
    const h = makeRelay(enabled());
    h.isMuted.mockResolvedValue(true);
    await h.relay.reply(7, incoming({ text: '¿tienes canela?', message_id: 'T1' }));
    expect(h.handleMessage).toHaveBeenCalled();
  });
});

describe('WhatsappWebRelayService · historial de Agente → Chats', () => {
  const recorded = (h: Harness) =>
    h.record.mock.calls.map(([input]) => input as Record<string, unknown>);

  it('registra al cliente (en el canal de la sesión) y la respuesta del agente', async () => {
    const h = makeRelay(enabled());
    await h.relay.reply(13, {
      ...incoming(),
      customer_phone: '+57 300 111 2233',
      business_phone: '573161384577',
    });

    expect(recorded(h)).toEqual([
      expect.objectContaining({
        companyId: 13,
        channel: 'whatsapp-web',
        chatId: '573001112233@s.whatsapp.net',
        author: 'customer',
        text: 'Hola, ¿tienes arroz?',
        kind: 'text',
        externalMessageId: 'MSG-1',
        customerDisplayName: 'María',
        customerPhone: '+57 300 111 2233',
        channelAccount: '573161384577',
      }),
      expect.objectContaining({
        author: 'agent',
        text: 'Claro, ¿cuánto?',
        externalMessageId: null,
      }),
    ]);
  });

  it('con el chat en manos de una persona: registra y guarda en la memoria, sin IA', async () => {
    const h = makeRelay(enabled());
    h.isPaused.mockResolvedValue(true);
    const result = await h.relay.reply(13, incoming({ text: '¿me lo mandan hoy?' }));

    expect(result.reply).toBeNull();
    expect(h.handleMessage).not.toHaveBeenCalled();
    expect(recorded(h)).toEqual([
      expect.objectContaining({ author: 'customer', text: '¿me lo mandan hoy?' }),
    ]);
    expect(h.append).toHaveBeenCalledWith(
      { companyId: 13, channel: 'whatsapp-web', chatId: '573001112233@s.whatsapp.net' },
      { role: 'user', content: '¿me lo mandan hoy?' },
    );
  });

  it('con el chat tomado, una nota de voz se registra como "Nota de voz" sin transcribir', async () => {
    const h = makeRelay(enabled());
    h.isPaused.mockResolvedValue(true);
    await h.relay.reply(13, incoming({ text: '', audio_base64: 'T2dnUw==' }));
    expect(h.transcribeAudio).not.toHaveBeenCalled();
    expect(recorded(h)).toEqual([
      expect.objectContaining({ author: 'customer', text: 'Nota de voz', kind: 'audio' }),
    ]);
    expect(h.append).not.toHaveBeenCalled();
  });

  it('la nota de voz transcrita queda como audio con su texto', async () => {
    const h = makeRelay(enabled());
    await h.relay.reply(13, incoming({ text: '', audio_base64: 'T2dnUw==' }));
    expect(recorded(h)[0]).toMatchObject({
      author: 'customer',
      text: '¿tienes uva pasa?',
      kind: 'audio',
    });
  });

  it('el saludo del reinicio queda en el historial', async () => {
    const h = makeRelay(enabled());
    await h.relay.reply(13, incoming({ text: '/reiniciar' }));
    expect(recorded(h).map((m) => [m.author, m.text])).toEqual([
      ['customer', '/reiniciar'],
      ['agent', GREETING],
    ]);
  });

  it('con el agente apagado no registra nada', async () => {
    const h = makeRelay(enabled({ enabled: false }));
    await h.relay.reply(13, incoming());
    expect(h.record).not.toHaveBeenCalled();
  });

  it('takeover con texto: lo registra como humano, lo pone en la memoria y avisa el cambio', async () => {
    const h = makeRelay(enabled());
    await h.relay.takeover(13, ' 573001112233@s.whatsapp.net ', {
      text: 'Hola María, te escribo yo',
      message_id: 'OUT-1',
    });
    expect(h.pause).toHaveBeenCalledWith(13, 'whatsapp', '573001112233@s.whatsapp.net');
    expect(recorded(h)).toEqual([
      expect.objectContaining({
        channel: 'whatsapp-web',
        chatId: '573001112233@s.whatsapp.net',
        author: 'human',
        text: 'Hola María, te escribo yo',
        externalMessageId: 'OUT-1',
      }),
    ]);
    expect(h.append).toHaveBeenCalledWith(
      { companyId: 13, channel: 'whatsapp-web', chatId: '573001112233@s.whatsapp.net' },
      { role: 'assistant', content: 'Hola María, te escribo yo' },
    );
    expect(h.notify).toHaveBeenCalledWith(13, 3, 'control');
  });

  it('takeover sin texto (p. ej. una foto) solo pausa, sin registrar', async () => {
    const h = makeRelay(enabled());
    await h.relay.takeover(13, '573001112233@s.whatsapp.net');
    expect(h.pause).toHaveBeenCalled();
    expect(h.record).not.toHaveBeenCalled();
  });

  it('takeover con un mensaje ya registrado no lo duplica en la memoria', async () => {
    const h = makeRelay(enabled());
    h.record.mockResolvedValue({ conversation_id: 3, message_id: null });
    await h.relay.takeover(13, '573001112233@s.whatsapp.net', { text: 'ya voy', message_id: 'X' });
    expect(h.append).not.toHaveBeenCalled();
  });
});

describe('WhatsappWebRelayService — ráfagas del escritorio', () => {
  const burst = (texts: string[]) =>
    incoming({
      message_id: `id-${texts.length}`,
      messages: texts.map((text, index) => ({ message_id: `m${index}`, text })),
    });

  it('4 mensajes seguidos → una sola llamada a la IA con todos y una respuesta', async () => {
    const h = makeRelay(enabled());
    const texts = ['Hola', 'Tienes flor de jamaica y', 'Arandanos??', '???'];
    const result = await h.relay.reply(7, burst(texts));

    expect(h.handleMessage).toHaveBeenCalledTimes(1);
    const turns = h.handleMessage.mock.calls[0][1] as Array<{ content: string }>;
    expect(turns.map((turn) => turn.content)).toEqual(texts);
    expect(result.reply).toBe('Claro, ¿cuánto?');
    // Cada mensaje queda en el historial con su propio id.
    const customer = h.record.mock.calls
      .map(([input]) => input as { author: string; externalMessageId: string | null })
      .filter((input) => input.author === 'customer');
    expect(customer.map((input) => input.externalMessageId)).toEqual(['m0', 'm1', 'm2', 'm3']);
  });

  it('mensajes repetidos de la ráfaga se ignoran; si todos lo son, no responde', async () => {
    const h = makeRelay(enabled());
    await h.relay.reply(7, burst(['Hola', 'café?']));
    const again = await h.relay.reply(7, burst(['Hola', 'café?']));
    expect(again).toEqual({ reply: null, notifications: [] });
    expect(h.handleMessage).toHaveBeenCalledTimes(1);
  });

  it('una nota de voz dentro de la ráfaga se transcribe y se suma', async () => {
    const h = makeRelay(enabled());
    await h.relay.reply(
      7,
      incoming({
        messages: [
          { message_id: 'a', text: 'Hola' },
          { message_id: 'b', audio_base64: 'T2dnUw==', audio_mime_type: 'audio/ogg' },
        ],
      }),
    );
    const turns = h.handleMessage.mock.calls[0][1] as Array<{ content: string }>;
    expect(turns.map((turn) => turn.content)).toEqual(['Hola', '¿tienes uva pasa?']);
  });

  it('solo notas de voz que no se entienden → pide repetir', async () => {
    const h = makeRelay(enabled());
    h.transcribeAudio.mockResolvedValue(null);
    const result = await h.relay.reply(
      7,
      incoming({
        messages: [{ message_id: 'a', audio_base64: 'x', audio_mime_type: 'audio/ogg' }],
      }),
    );
    expect(result.reply).toBe(AUDIO_NOT_UNDERSTOOD_REPLY);
    expect(h.handleMessage).not.toHaveBeenCalled();
  });

  it('con el chat en manos de una persona, toda la ráfaga se guarda y no se responde', async () => {
    const h = makeRelay(enabled());
    h.isPaused.mockResolvedValue(true);
    const result = await h.relay.reply(7, burst(['uno', 'dos']));
    expect(result.reply).toBeNull();
    expect(h.append).toHaveBeenCalledTimes(2);
    expect(h.handleMessage).not.toHaveBeenCalled();
  });

  it('"escribiendo…" se enciende y se apaga aunque la IA falle', async () => {
    const h = makeRelay(enabled());
    h.handleMessage.mockRejectedValueOnce(new Error('boom'));
    // Un fallo no deja la petición colgada ni revienta: no se responde nada.
    await expect(h.relay.reply(7, burst(['hola']))).resolves.toEqual({
      reply: null,
      notifications: [],
    });
    expect(h.typing).toHaveBeenNthCalledWith(1, 7, 3, true);
    expect(h.typing).toHaveBeenLastCalledWith(7, 3, false);
  });

  it('/reiniciar dentro de la ráfaga saluda y no llama a la IA', async () => {
    const h = makeRelay(enabled());
    const result = await h.relay.reply(7, burst(['hola', '/reiniciar']));
    expect(result.reply).toBe(GREETING);
    expect(h.handleMessage).not.toHaveBeenCalled();
  });
});

describe('WhatsappWebRelayService — fotos de productos', () => {
  const photo = (id: number, name: string) => ({ product_id: id, path: `p/${id}.webp`, name });

  it('devuelve las fotos con URL firmada relativa y pie, y las registra', async () => {
    const h = makeRelay(enabled());
    h.handleMessage.mockResolvedValue({
      reply: 'Sí, a $8.000',
      orders: [],
      images: [photo(55, 'JAMAICA')],
    });
    const result = await h.relay.reply(7, incoming());
    expect(result.images).toEqual([
      { url: '/product-images/serve?o=p/55.webp', caption: 'Jamaica' },
    ]);
    expect(h.signedUrl).toHaveBeenCalledWith('p/55.webp', 7);
    expect(h.record).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'image',
        productId: 55,
        mediaPath: 'p/55.webp',
        channel: 'whatsapp-web',
      }),
    );
    const options = h.handleMessage.mock.calls[0][2] as { photosSentToday?: unknown };
    expect(options.photosSentToday).toEqual(expect.any(Function));
  });

  it('una foto que no se puede firmar se omite; sin fotos no hay campo images', async () => {
    const h = makeRelay(enabled());
    h.signedUrl.mockResolvedValue(null);
    h.handleMessage.mockResolvedValue({ reply: 'ok', orders: [], images: [photo(55, 'JAMAICA')] });
    const result = await h.relay.reply(7, incoming());
    expect(result).toEqual({ reply: 'ok', notifications: [] });
  });
});

describe('WhatsappWebRelayService — ráfaga agrupada en el servidor', () => {
  it('cada mensaje en su petición: la reemplazada vuelve superseded y la última trae la respuesta a todo', async () => {
    const h = makeRelay(enabled());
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
      .mockResolvedValueOnce({ reply: 'Sí, tengo jamaica y arándanos', orders: [] });

    const first = h.relay.reply(7, incoming({ message_id: 'A', text: 'Hola' }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = h.relay.reply(7, incoming({ message_id: 'B', text: 'jamaica y arándanos?' }));

    await expect(first).resolves.toEqual({ reply: null, notifications: [], superseded: true });
    await expect(second).resolves.toEqual({
      reply: 'Sí, tengo jamaica y arándanos',
      notifications: [],
    });
    expect(firstSignal?.aborted).toBe(true);
    expect(h.handleMessage).toHaveBeenCalledTimes(2);
    const turns = h.handleMessage.mock.calls[1][1] as Array<{ content: string }>;
    expect(turns.map((turn) => turn.content)).toEqual(['Hola', 'jamaica y arándanos?']);
    // "escribiendo…" se apaga UNA sola vez, al final.
    expect(h.typing.mock.calls.filter((call) => call[2] === false)).toHaveLength(1);
  });

  it('pasa señal, commit y hora de llegada al agente', async () => {
    const h = makeRelay(enabled());
    await h.relay.reply(7, incoming());
    expect(h.handleMessage.mock.calls[0][2]).toMatchObject({
      signal: expect.any(AbortSignal),
      onCommit: expect.any(Function),
      receivedAt: expect.any(Number),
      firstMessageOfDay: true,
    });
  });

  it('un pedido que se está cerrando NO se aborta: se responde y lo nuevo va aparte', async () => {
    const h = makeRelay(enabled());
    let release: () => void = () => undefined;
    h.handleMessage
      .mockImplementationOnce(
        (_ctx: unknown, _turns: unknown, options: { onCommit: () => void }) =>
          new Promise((resolve) => {
            options.onCommit();
            release = () => resolve({ reply: 'Pedido anotado', orders: [order] });
          }),
      )
      .mockResolvedValueOnce({ reply: 'Con gusto', orders: [] });

    const first = h.relay.reply(7, incoming({ message_id: 'A', text: 'sí, confirmo' }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = h.relay.reply(7, incoming({ message_id: 'B', text: 'gracias' }));
    release();

    await expect(first).resolves.toMatchObject({ reply: 'Pedido anotado' });
    await expect(second).resolves.toMatchObject({ reply: 'Con gusto' });
  });

  it('la toma de control descarta lo pendiente: esas peticiones no envían nada', async () => {
    const h = makeRelay(enabled());
    let release: () => void = () => undefined;
    h.handleMessage.mockImplementationOnce(
      (_ctx: unknown, _turns: unknown, options: { signal: AbortSignal }) =>
        new Promise((resolve) => {
          release = () =>
            resolve(
              options.signal.aborted
                ? { reply: '', orders: [], aborted: true }
                : { reply: 'x', orders: [] },
            );
        }),
    );
    const first = h.relay.reply(7, incoming({ message_id: 'A', text: 'hola' }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Segundo mensaje: queda pendiente (la primera corrida sigue).
    const second = h.relay.reply(7, incoming({ message_id: 'B', text: 'precio?' }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await h.relay.takeover(7, '573001112233@s.whatsapp.net');
    release();

    await expect(second).resolves.toEqual({ reply: null, notifications: [] });
    await expect(first).resolves.toEqual({ reply: null, notifications: [] });
    expect(h.handleMessage).toHaveBeenCalledTimes(1);
  });

  it('red de seguridad: una petición nunca queda colgada', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const h = makeRelay(enabled());
      h.handleMessage.mockImplementationOnce(() => new Promise(() => undefined));
      const pending = h.relay.reply(7, incoming());
      await jest.advanceTimersByTimeAsync(RELAY_REQUEST_TIMEOUT_MS + 10);
      await expect(pending).resolves.toEqual({ reply: null, notifications: [] });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('WhatsappWebRelayService — precarga del agente', () => {
  it('precarga el agente del negocio una sola vez', async () => {
    const h = makeRelay(enabled());
    await h.relay.reply(7, incoming({ message_id: 'W1' }));
    await h.relay.reply(7, incoming({ message_id: 'W2', text: 'y frijol?' }));
    expect(h.warmUp).toHaveBeenCalledTimes(1);
    expect(h.warmUp).toHaveBeenCalledWith(7);
  });
});

describe('WhatsappWebRelayService · negocio ya conectado directo con Meta', () => {
  it('no responde por el QR (respondería dos veces) ni registra nada', async () => {
    const h = makeRelay({ enabled: true } as Partial<SalesBotConfigEntity>);
    h.isConnected.mockResolvedValue(true);
    const result = await h.relay.reply(7, {
      chat_id: '573001112233@s.whatsapp.net',
      text: 'Hola',
      message_id: 'm-meta',
    });
    expect(result).toEqual({ reply: null, notifications: [] });
    expect(h.handleMessage).not.toHaveBeenCalled();
    expect(h.record).not.toHaveBeenCalled();
  });

  it('un mensaje propio visto por la sesión QR vieja no pausa al agente', async () => {
    const h = makeRelay({ enabled: true } as Partial<SalesBotConfigEntity>);
    h.isConnected.mockResolvedValue(true);
    await expect(
      h.relay.takeover(7, '573001112233@s.whatsapp.net', { text: 'x' }),
    ).resolves.toEqual({ paused_until: null });
    expect(h.pause).not.toHaveBeenCalled();
    expect(h.record).not.toHaveBeenCalled();
  });
});

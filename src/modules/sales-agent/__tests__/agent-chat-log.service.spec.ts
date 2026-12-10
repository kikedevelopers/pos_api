import type { DataSource } from 'typeorm';

import type { RealtimeGateway } from '@/modules/realtime/realtime.gateway';

import { AgentChatLogService, rowsOf } from '../agent-chat-log.service';

/**
 * Registro del historial de Agente → Chats. Lo crítico: nunca corta la
 * atención al cliente (no lanza), no duplica un mensaje del canal, no toca la
 * fecha de actividad de la memoria del agente y avisa en tiempo real.
 */
const makeService = (options: { inserted?: boolean; fail?: boolean } = {}) => {
  const { inserted = true, fail = false } = options;
  const respond = (sql: string): unknown => {
    if (sql.includes('INSERT INTO sales_bot_conversations')) {
      return [{ id: '3' }];
    }
    if (sql.includes('INSERT INTO sales_bot_messages')) {
      return inserted ? [{ id: '41', created_at: new Date('2026-12-07T13:00:00.000Z') }] : [];
    }
    // UPDATE … → tupla [filas, cantidad]
    return [[], 1];
  };
  const query = jest.fn((sql: string, _params?: unknown[]) =>
    fail ? Promise.reject(new Error('db down')) : Promise.resolve(respond(sql)),
  );
  const manager = { query };
  const dataSource = {
    query,
    transaction: jest.fn(async (work: (m: typeof manager) => Promise<unknown>) => work(manager)),
  } as unknown as DataSource;
  const emitAgentChatsChanged = jest.fn();
  const emitAgentChatsTyping = jest.fn();
  const realtime = { emitAgentChatsChanged, emitAgentChatsTyping } as unknown as RealtimeGateway;
  const service = new AgentChatLogService(dataSource, realtime);
  const findSql = (fragment: string): [string, unknown[]] | undefined =>
    query.mock.calls.find(([sql]) => String(sql).includes(fragment)) as
      | [string, unknown[]]
      | undefined;
  const sqlOf = (fragment: string): [string, unknown[]] => {
    const call = findSql(fragment);
    if (!call) {
      throw new Error(`No se ejecutó: ${fragment}`);
    }
    return call;
  };
  return { service, query, sqlOf, findSql, emitAgentChatsChanged, emitAgentChatsTyping };
};

const base = {
  companyId: 7,
  channel: 'telegram',
  chatId: 'b:900',
  author: 'customer' as const,
  text: '  Hola, ¿tienen almendras?  ',
};

describe('AgentChatLogService.record', () => {
  it('crea o actualiza la conversación, inserta el mensaje y avanza la vista previa', async () => {
    const h = makeService();
    const result = await h.service.record({
      ...base,
      externalMessageId: '900:55',
      customerDisplayName: 'Ana',
      customerPhone: '+57 300 111 2233',
      channelAccount: '@tunegocio_bot',
      telegramBusinessConnectionId: 'BC-1',
    });

    expect(result).toEqual({ conversation_id: 3, message_id: 41 });
    const [upsertSql, upsertParams] = h.sqlOf('INSERT INTO sales_bot_conversations');
    expect(upsertSql).toMatch(/ON CONFLICT \(company_id, channel, chat_id\) DO UPDATE/);
    // Nunca pisa con null un dato que ya se conocía.
    expect(upsertSql).toMatch(/COALESCE\(EXCLUDED\.customer_display_name/);
    expect(upsertParams).toEqual([
      '7',
      'telegram',
      'b:900',
      'Ana',
      '573001112233',
      '@tunegocio_bot',
      'BC-1',
    ]);

    const [insertSql, insertParams] = h.sqlOf('INSERT INTO sales_bot_messages');
    expect(insertSql).toMatch(/ON CONFLICT \(conversation_id, external_message_id\)/);
    expect(insertParams).toEqual([
      '7',
      '3',
      'customer',
      null,
      null,
      'text',
      'Hola, ¿tienen almendras?',
      '900:55',
      null,
      null,
    ]);

    const [updateSql, updateParams] = h.sqlOf('UPDATE sales_bot_conversations');
    expect(updateSql).toMatch(/last_message_at IS NULL OR last_message_at <= \$2/);
    expect(updateParams).toEqual([
      '3',
      new Date('2026-12-07T13:00:00.000Z'),
      'Hola, ¿tienen almendras?',
      'customer',
    ]);
  });

  it('NO toca updated_at: esa fecha marca el vencimiento de la memoria del agente', async () => {
    const h = makeService();
    await h.service.record(base);
    const allSql = h.query.mock.calls.map(([sql]) => String(sql)).join('\n');
    expect(allSql).not.toMatch(/updated_at/);
  });

  it('avisa en tiempo real con el id del chat', async () => {
    const h = makeService();
    await h.service.record(base);
    expect(h.emitAgentChatsChanged).toHaveBeenCalledWith(7, {
      conversation_id: 3,
      reason: 'message',
    });
  });

  it('un mensaje repetido (mismo id externo) no se duplica ni avisa', async () => {
    const h = makeService({ inserted: false });
    const result = await h.service.record({ ...base, externalMessageId: '900:55' });
    expect(result).toEqual({ conversation_id: 3, message_id: null });
    expect(h.findSql('UPDATE sales_bot_conversations')).toBeUndefined();
    expect(h.emitAgentChatsChanged).not.toHaveBeenCalled();
  });

  it.each([
    ['texto vacío', { text: '   ' }],
    ['chat vacío', { chatId: '  ' }],
  ])('ignora %s sin tocar la BD', async (_label, patch) => {
    const h = makeService();
    await expect(h.service.record({ ...base, ...patch })).resolves.toBeNull();
    expect(h.query).not.toHaveBeenCalled();
  });

  it('si la BD falla, NO lanza (no corta la atención al cliente)', async () => {
    const h = makeService({ fail: true });
    await expect(h.service.record(base)).resolves.toBeNull();
    expect(h.emitAgentChatsChanged).not.toHaveBeenCalled();
  });

  it('recordOrThrow sí propaga el fallo (lo usa el envío desde la app)', async () => {
    const h = makeService({ fail: true });
    await expect(h.service.recordOrThrow(base)).rejects.toThrow('db down');
  });

  it('acorta la vista previa a una línea', async () => {
    const h = makeService();
    await h.service.record({ ...base, text: `Hola\n\n${'a'.repeat(300)}` });
    const [, params] = h.sqlOf('UPDATE sales_bot_conversations');
    const preview = params[2] as string;
    expect(preview.length).toBe(160);
    expect(preview.startsWith('Hola a')).toBe(true);
    expect(preview.endsWith('…')).toBe(true);
  });

  it('guarda quién del negocio escribió un mensaje humano', async () => {
    const h = makeService();
    await h.service.record({
      ...base,
      author: 'human',
      authorUserId: 4,
      authorName: ' Enrique ',
    });
    const [, params] = h.sqlOf('INSERT INTO sales_bot_messages');
    expect(params.slice(2, 5)).toEqual(['human', '4', 'Enrique']);
  });

  it('un fallo del socket no rompe el registro', async () => {
    const h = makeService();
    h.emitAgentChatsChanged.mockImplementation(() => {
      throw new Error('socket');
    });
    await expect(h.service.record(base)).resolves.toEqual({ conversation_id: 3, message_id: 41 });
  });
});

describe('AgentChatLogService.typing', () => {
  it('emite escribiendo… con el chat; sin chat no emite', () => {
    const h = makeService();
    h.service.typing(7, 3, true);
    expect(h.emitAgentChatsTyping).toHaveBeenCalledWith(7, { conversation_id: 3, active: true });
    h.service.typing(7, null, false);
    expect(h.emitAgentChatsTyping).toHaveBeenCalledTimes(1);
  });

  it('si el socket falla, no lanza', () => {
    const h = makeService();
    h.emitAgentChatsTyping.mockImplementation(() => {
      throw new Error('socket');
    });
    expect(() => h.service.typing(7, 3, false)).not.toThrow();
  });
});

describe('rowsOf', () => {
  it('devuelve las filas de un INSERT/SELECT tal cual', () => {
    expect(rowsOf([{ id: 1 }])).toEqual([{ id: 1 }]);
  });

  it('desempaca la tupla [filas, cantidad] de un UPDATE/DELETE', () => {
    expect(rowsOf([[{ id: 1 }], 1])).toEqual([{ id: 1 }]);
  });

  it('algo que no es un arreglo da vacío', () => {
    expect(rowsOf(undefined)).toEqual([]);
  });
});

describe('AgentChatLogService — fotos', () => {
  it('registra la foto con su ruta y su producto', async () => {
    const h = makeService();
    await h.service.record({
      ...base,
      author: 'agent',
      kind: 'image',
      text: 'Foto: Flor de jamaica',
      mediaPath: 'inventory_items/7/abc.webp',
      productId: 55,
    });
    const [, params] = h.sqlOf('INSERT INTO sales_bot_messages');
    expect(params.slice(5)).toEqual([
      'image',
      'Foto: Flor de jamaica',
      null,
      'inventory_items/7/abc.webp',
      '55',
    ]);
  });

  it('photosSentToday: productos con foto enviada hoy (hora Colombia) en ese chat', async () => {
    const h = makeService();
    h.query.mockResolvedValueOnce([{ product_id: '55' }, { product_id: '9' }]);
    const sent = await h.service.photosSentToday(7, 'whatsapp-web', 'x@s.whatsapp.net');
    expect([...sent]).toEqual([55, 9]);
    const [sql, params] = h.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/m\.kind = 'image'/);
    expect(sql).toMatch(/America\/Bogota/);
    expect(params).toEqual(['7', 'whatsapp-web', 'x@s.whatsapp.net']);
  });

  it('photosSentToday nunca lanza: ante un error no bloquea ninguna foto', async () => {
    const h = makeService();
    h.query.mockRejectedValueOnce(new Error('db down'));
    await expect(h.service.photosSentToday(7, 'telegram', '1')).resolves.toEqual(new Set());
  });
});

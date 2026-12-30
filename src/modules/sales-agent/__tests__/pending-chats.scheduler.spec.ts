import type { DataSource } from 'typeorm';

import type { SalesAgentAccessService } from '@/modules/sales-agent-access/sales-agent-access.service';

import type { AgentChatLogService } from '../agent-chat-log.service';
import type { AgentChatsService } from '../agent-chats.service';
import type { WhatsappWindowService } from '../channels/whatsapp/whatsapp-window.service';
import type { SellerSessionStore } from '../internal/session-store';
import { PendingChatsScheduler } from '../pending-chats.scheduler';
import type { SalesBotSettingsService } from '../sales-bot-settings.service';
import type { SalesBotTakeoverService } from '../sales-bot-takeover.service';

const NOW = new Date('2026-12-07T12:00:00Z');

const due = (overrides: Record<string, unknown> = {}) => ({
  id: '1',
  company_id: '7',
  conversation_id: '3',
  send_after: NOW,
  channel: 'whatsapp',
  chat_id: '573001112233',
  telegram_business_connection_id: null,
  muted_at: null,
  business_name: 'Granero',
  business_hours: null,
  ...overrides,
});

const make = (row = due(), options: { wrote?: boolean; claimed?: boolean } = {}) => {
  const query = jest.fn(async (sql: string) => {
    if (sql.includes('co.business_hours')) return [row];
    if (sql.includes('SELECT 1 FROM sales_bot_messages')) return options.wrote ? [{}] : [];
    if (sql.includes("status = 'sent'")) {
      return options.claimed === false ? [[], 0] : [[{ id: '1' }], 1];
    }
    return [];
  });
  const deps = {
    deliverText: jest.fn().mockResolvedValue(undefined),
    record: jest.fn(),
    notify: jest.fn(),
    settings: jest.fn().mockResolvedValue({ after_hours_follow_up_enabled: true, bot_name: 'Ana' }),
    isPaused: jest.fn().mockResolvedValue(false),
    isOpen: jest.fn().mockResolvedValue(true),
    append: jest.fn(),
    markDay: jest.fn(),
    isEnabled: jest.fn().mockResolvedValue(true),
  };
  const scheduler = new PendingChatsScheduler(
    { query } as unknown as DataSource,
    { deliverText: deps.deliverText } as unknown as AgentChatsService,
    { record: deps.record, notify: deps.notify } as unknown as AgentChatLogService,
    { get: deps.settings } as unknown as SalesBotSettingsService,
    { isPaused: deps.isPaused } as unknown as SalesBotTakeoverService,
    { isOpen: deps.isOpen } as unknown as WhatsappWindowService,
    { append: deps.append, markDay: deps.markDay } as unknown as SellerSessionStore,
    { isEnabled: deps.isEnabled } as unknown as SalesAgentAccessService,
  );
  /** Estado y motivo con que quedó el pendiente. */
  const moved = () => {
    const calls = query.mock.calls as unknown as Array<[string, unknown[]]>;
    const call = calls.find(([sql]) => sql.includes('SET status = $2'));
    return call ? call[1].slice(1) : null;
  };
  return { scheduler, query, moved, ...deps };
};

describe('PendingChatsScheduler.sendDue', () => {
  it('saluda, lo deja en el historial y en la memoria del agente', async () => {
    const h = make();
    await h.scheduler.sendDue(NOW);
    const text = h.deliverText.mock.calls[0][2] as string;
    expect(text).toContain('Le saluda Ana, de Granero');
    expect(h.append).toHaveBeenCalledWith(expect.anything(), { role: 'assistant', content: text });
    expect(h.record).toHaveBeenCalledWith(expect.objectContaining({ author: 'agent', text }));
  });

  it.each([
    [
      'la ventana de 24 h cerró',
      'window_closed',
      (h: ReturnType<typeof make>) => h.isOpen.mockResolvedValue(false),
    ],
    [
      'una persona tiene el chat',
      'taken_by_person',
      (h: ReturnType<typeof make>) => h.isPaused.mockResolvedValue(true),
    ],
    [
      'apagaron el ajuste',
      'follow_up_disabled',
      (h: ReturnType<typeof make>) => h.settings.mockResolvedValue({}),
    ],
    [
      'deshabilitaron el agente',
      'agent_disabled',
      (h: ReturnType<typeof make>) => h.isEnabled.mockResolvedValue(false),
    ],
  ])('si %s, pasa a una persona (%s) sin enviar', async (_label, detail, arrange) => {
    const h = make();
    arrange(h);
    await h.scheduler.sendDue(NOW);
    expect(h.deliverText).not.toHaveBeenCalled();
    expect(h.moved()).toEqual(['manual', detail]);
  });

  it('Telegram no tiene ventana de 24 h', async () => {
    const h = make(due({ channel: 'telegram' }));
    h.isOpen.mockResolvedValue(false);
    await h.scheduler.sendDue(NOW);
    expect(h.deliverText).toHaveBeenCalled();
  });

  it('si ya volvió a escribir tras abrir o está silenciado, se cierra', async () => {
    for (const h of [make(due(), { wrote: true }), make(due({ muted_at: NOW }))]) {
      await h.scheduler.sendDue(NOW);
      expect(h.deliverText).not.toHaveBeenCalled();
      expect(h.moved()).toEqual(['resolved', null]);
    }
  });

  it('si ahora está cerrado, se reprograma', async () => {
    const closed = {
      is_enabled: true,
      days: [1, 2, 3, 4, 5, 6, 7].map((day) => ({
        day,
        is_open: true,
        open_time: '09:00',
        close_time: '18:00',
      })),
    };
    const h = make(due({ business_hours: closed }));
    await h.scheduler.sendDue(NOW);
    expect(h.deliverText).not.toHaveBeenCalled();
    expect(h.query).toHaveBeenCalledWith(expect.stringContaining('SET send_after'), [
      '1',
      new Date('2026-12-07T15:00:00Z'),
    ]);
  });

  it('otra pasada ya lo tomó: no saluda dos veces', async () => {
    const h = make(due(), { claimed: false });
    await h.scheduler.sendDue(NOW);
    expect(h.deliverText).not.toHaveBeenCalled();
  });

  it('si el envío falla, pasa a una persona', async () => {
    const h = make();
    h.deliverText.mockRejectedValue(new Error('meta'));
    await h.scheduler.sendDue(NOW);
    expect(h.moved()).toEqual(['manual', 'send_failed']);
    expect(h.record).not.toHaveBeenCalled();
  });
});

describe('PendingChatsScheduler.tick', () => {
  it('no se solapa y un fallo no lo deja trabado', async () => {
    const h = make();
    h.query.mockRejectedValueOnce(new Error('db'));
    await h.scheduler.tick();
    h.query.mockClear();
    await Promise.all([h.scheduler.tick(), h.scheduler.tick()]);
    const sweeps = h.query.mock.calls.filter(([sql]) => sql.includes("'no_reply', 'manual'"));
    expect(sweeps).toHaveLength(1);
  });
});

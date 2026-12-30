import type { DataSource } from 'typeorm';

import { getNextOpening } from '@/modules/companies/internal/business-schedule';
import type { BusinessHours } from '@/modules/companies/entities/business-hours.type';

import type { AgentChatLogService } from '../agent-chat-log.service';
import { followUpSendAt, openingGreeting } from '../internal/pending-chats';
import { PendingChatsService } from '../pending-chats.service';

/** Lunes a viernes de 6:00 a 18:00 (Bogotá = UTC-5). */
const hours: BusinessHours = {
  is_enabled: true,
  days: [1, 2, 3, 4, 5, 6, 7].map((day) => ({
    day,
    is_open: day <= 5,
    open_time: '06:00',
    close_time: '18:00',
  })),
};

describe('cuándo saludar', () => {
  it('de madrugada: hoy, una hora después de abrir', () => {
    expect(followUpSendAt(hours, new Date('2026-12-07T08:00:00Z'))).toEqual(
      new Date('2026-12-07T12:00:00Z'),
    );
  });

  it('de noche: mañana', () => {
    expect(followUpSendAt(hours, new Date('2026-12-08T01:00:00Z'))).toEqual(
      new Date('2026-12-08T12:00:00Z'),
    );
  });

  it('viernes en la noche: salta al lunes', () => {
    expect(getNextOpening(hours, new Date('2026-12-05T01:00:00Z'))).toEqual(
      new Date('2026-12-07T11:00:00Z'),
    );
  });

  it('abierto, sin horario, desactivado o sin días: no hay apertura', () => {
    expect(followUpSendAt(hours, new Date('2026-12-07T15:00:00Z'))).toBeNull();
    expect(followUpSendAt(null)).toBeNull();
    expect(followUpSendAt({ ...hours, is_enabled: false })).toBeNull();
    const never = { ...hours, days: hours.days.map((d) => ({ ...d, is_open: false })) };
    expect(followUpSendAt(never)).toBeNull();
  });

  it('el saludo es formal y se presenta', () => {
    const text = openingGreeting({
      businessName: 'Esencia & Grano',
      assistantName: 'Valeria',
      timeOfDay: 'Buenos días',
    });
    expect(text).toMatch(/^Buenos días\. Le saluda Valeria, de Esencia & Grano\./);
    expect(text).toContain('¿Qué desea ordenar?');
  });
});

describe('PendingChatsService', () => {
  const key = { companyId: 7, channel: 'whatsapp', chatId: '573001112233' };
  const make = (rows: unknown = []) => {
    const query = jest.fn().mockResolvedValue(rows);
    const notify = jest.fn();
    const service = new PendingChatsService(
      { query } as unknown as DataSource,
      { notify } as unknown as AgentChatLogService,
    );
    return { service, query, notify };
  };

  it('marca el error y avisa en tiempo real', async () => {
    const { service, query, notify } = make([{ conversation_id: '3' }]);
    await service.flagError(key, 'model_error');
    expect(query.mock.calls[0][1]).toEqual(['7', 'whatsapp', '573001112233', 'model_error']);
    expect(notify).toHaveBeenCalledWith(7, 3, 'control');
  });

  it('programar no devuelve a manos del agente lo que espera a una persona', async () => {
    const { service, query } = make();
    await service.scheduleFollowUp(key, new Date());
    expect(query.mock.calls[0][0]).toContain(
      "WHERE sales_agent_pending_chats.status = 'scheduled'",
    );
  });

  it('cerrado no cierra lo pendiente por horario', async () => {
    const { service, query } = make();
    await service.markAnswered(key, { businessOpen: false });
    expect(query.mock.calls[0][1][3]).toBe(false);
  });

  it('registrar nunca rompe la atención', async () => {
    const { service, query } = make();
    query.mockRejectedValue(new Error('db'));
    await expect(service.flagError(key, 'exception')).resolves.toBeUndefined();
    await expect(service.scheduleFollowUp(key, new Date())).resolves.toBeUndefined();
    await expect(service.markAnswered(key, { businessOpen: true })).resolves.toBeUndefined();
  });

  it('lista con fechas ISO y descarta canales desconocidos', async () => {
    const row = {
      id: '1',
      conversation_id: '3',
      channel: 'whatsapp',
      reason: 'after_hours',
      status: 'scheduled',
      send_after: new Date('2026-12-07T12:00:00Z'),
      flagged_at: new Date('2026-12-06T12:00:00Z'),
    };
    const { service } = make([row, { ...row, id: '2', channel: 'fax' }]);
    const list = await service.list(7);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 1,
      platform: 'whatsapp',
      send_after: '2026-12-07T12:00:00.000Z',
    });
  });

  it('cuenta los que esperan a una persona', async () => {
    await expect(make([{ count: '4' }]).service.manualCount(7)).resolves.toBe(4);
    await expect(make([]).service.manualCount(7)).resolves.toBe(0);
  });

  it('resolver: avisa; si no existe o es de otro negocio, 404', async () => {
    const ok = make([[{ conversation_id: '3' }], 1]);
    await ok.service.resolve(7, 1);
    expect(ok.notify).toHaveBeenCalledWith(7, 3, 'control');
    await expect(make([[], 0]).service.resolve(7, 1)).rejects.toThrow('ya no existe');
  });
});

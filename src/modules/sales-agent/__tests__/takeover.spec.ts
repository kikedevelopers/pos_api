import type { Repository } from 'typeorm';

import { nextDayStartBogota } from '../internal/takeover-window';
import { AGENT_IN_CONTROL, SalesBotTakeoverService } from '../sales-bot-takeover.service';
import type { SalesBotTakeoverEntity } from '../entities/sales-bot-takeover.entity';

describe('nextDayStartBogota', () => {
  it('a media tarde en Colombia devuelve la medianoche siguiente (05:00 UTC)', () => {
    // 30-oct 15:00 Bogotá = 20:00 UTC
    const now = new Date('2026-10-30T20:00:00.000Z');
    expect(nextDayStartBogota(now).toISOString()).toBe('2026-10-31T05:00:00.000Z');
  });

  it('a las 23:30 de Bogotá (ya es otro día en UTC) sigue siendo la medianoche siguiente', () => {
    // 30-oct 23:30 Bogotá = 31-oct 04:30 UTC
    const now = new Date('2026-10-31T04:30:00.000Z');
    expect(nextDayStartBogota(now).toISOString()).toBe('2026-10-31T05:00:00.000Z');
  });

  it('justo a la medianoche de Bogotá pausa hasta la medianoche del otro día', () => {
    const now = new Date('2026-10-31T05:00:00.000Z');
    expect(nextDayStartBogota(now).toISOString()).toBe('2026-11-01T05:00:00.000Z');
  });
});

describe('SalesBotTakeoverService', () => {
  const makeService = (existing: Partial<SalesBotTakeoverEntity> | null) => {
    const repo = {
      findOne: jest.fn().mockResolvedValue(existing),
      create: jest.fn((partial: Partial<SalesBotTakeoverEntity>) => ({ ...partial })),
      save: jest.fn(async (entity: SalesBotTakeoverEntity) => entity),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    const service = new SalesBotTakeoverService(
      repo as unknown as Repository<SalesBotTakeoverEntity>,
    );
    return { service, repo };
  };
  const now = new Date('2026-10-30T20:00:00.000Z');

  it('pause crea la pausa hasta la medianoche siguiente', async () => {
    const { service, repo } = makeService(null);
    const result = await service.pause(7, 'whatsapp', 'chat-1', now);
    const saved = repo.save.mock.calls[0][0] as SalesBotTakeoverEntity;
    expect(saved).toMatchObject({ company_id: '7', channel: 'whatsapp', chat_id: 'chat-1' });
    expect(saved.paused_until?.toISOString()).toBe('2026-10-31T05:00:00.000Z');
    expect(result.paused_until).toBe('2026-10-31T05:00:00.000Z');
  });

  it('pause sobre un chat ya pausado solo extiende la fecha (no duplica)', async () => {
    const { service, repo } = makeService({
      company_id: '7',
      channel: 'whatsapp',
      chat_id: 'chat-1',
      paused_until: new Date('2026-10-29T05:00:00.000Z'),
    });
    await service.pause(7, 'whatsapp', 'chat-1', now);
    expect(repo.create).not.toHaveBeenCalled();
    const saved = repo.save.mock.calls[0][0] as SalesBotTakeoverEntity;
    expect(saved.paused_until?.toISOString()).toBe('2026-10-31T05:00:00.000Z');
  });

  it('isPaused: true mientras la pausa esté vigente', async () => {
    const { service } = makeService({ paused_until: new Date('2026-10-31T05:00:00.000Z') });
    await expect(service.isPaused(7, 'whatsapp', 'chat-1', now)).resolves.toBe(true);
  });

  it('isPaused: false cuando la pausa ya venció (al día siguiente)', async () => {
    const { service } = makeService({ paused_until: new Date('2026-10-31T05:00:00.000Z') });
    const tomorrow = new Date('2026-10-31T13:00:00.000Z');
    await expect(service.isPaused(7, 'whatsapp', 'chat-1', tomorrow)).resolves.toBe(false);
  });

  it('isPaused: false si el chat nunca fue tomado', async () => {
    const { service } = makeService(null);
    await expect(service.isPaused(7, 'whatsapp', 'chat-1', now)).resolves.toBe(false);
  });

  it('pause NO degrada una toma manual a una pausa con vencimiento', async () => {
    const { service, repo } = makeService({ mode: 'manual', paused_until: null });
    const result = await service.pause(7, 'whatsapp', 'chat-1', now);
    expect(result).toEqual({ paused_until: null });
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('pause sobre una pausa automática vencida la renueva como automática', async () => {
    const { service, repo } = makeService({
      mode: 'auto',
      paused_until: new Date('2026-10-29T05:00:00.000Z'),
    });
    await service.pause(7, 'whatsapp', 'chat-1', now);
    const saved = repo.save.mock.calls[0][0] as SalesBotTakeoverEntity;
    expect(saved.mode).toBe('auto');
    expect(saved.paused_until?.toISOString()).toBe('2026-10-31T05:00:00.000Z');
  });

  describe('toma manual (desde la app)', () => {
    it('takeManual guarda la toma sin vencimiento y quién la tomó', async () => {
      const { service, repo } = makeService(null);
      const state = await service.takeManual(7, 'telegram', 'b:900', {
        userId: 4,
        name: '  Enrique Pacheco ',
      });
      const saved = repo.save.mock.calls[0][0] as SalesBotTakeoverEntity;
      expect(saved).toMatchObject({
        company_id: '7',
        channel: 'telegram',
        chat_id: 'b:900',
        mode: 'manual',
        paused_until: null,
        taken_by_user_id: '4',
        taken_by_name: 'Enrique Pacheco',
      });
      expect(state).toEqual({
        mode: 'manual',
        paused_until: null,
        taken_by_user_id: 4,
        taken_by_name: 'Enrique Pacheco',
      });
    });

    it('takeManual convierte una pausa automática en manual (deja de vencer)', async () => {
      const { service, repo } = makeService({
        company_id: '7',
        channel: 'whatsapp',
        chat_id: 'chat-1',
        mode: 'auto',
        paused_until: new Date('2026-10-31T05:00:00.000Z'),
      });
      await service.takeManual(7, 'whatsapp', 'chat-1', { userId: 4, name: null });
      expect(repo.create).not.toHaveBeenCalled();
      const saved = repo.save.mock.calls[0][0] as SalesBotTakeoverEntity;
      expect(saved.mode).toBe('manual');
      expect(saved.paused_until).toBeNull();
      expect(saved.taken_by_name).toBeNull();
    });

    it('isPaused: una toma manual sigue vigente aunque pasen días', async () => {
      const { service } = makeService({ mode: 'manual', paused_until: null });
      const weekLater = new Date('2026-11-06T20:00:00.000Z');
      await expect(service.isPaused(7, 'whatsapp', 'chat-1', weekLater)).resolves.toBe(true);
    });

    it('release borra la toma del chat (vuelve el agente)', async () => {
      const { service, repo } = makeService({ mode: 'manual', paused_until: null });
      await service.release(7, 'telegram', 'b:900');
      expect(repo.delete).toHaveBeenCalledWith({
        company_id: '7',
        channel: 'telegram',
        chat_id: 'b:900',
      });
    });
  });

  describe('getState', () => {
    it('sin toma: atiende el agente', async () => {
      const { service } = makeService(null);
      await expect(service.getState(7, 'whatsapp', 'chat-1', now)).resolves.toEqual(
        AGENT_IN_CONTROL,
      );
    });

    it('pausa automática vigente: modo auto con su vencimiento', async () => {
      const { service } = makeService({
        mode: 'auto',
        paused_until: new Date('2026-10-31T05:00:00.000Z'),
        taken_by_user_id: null,
        taken_by_name: null,
      });
      await expect(service.getState(7, 'whatsapp', 'chat-1', now)).resolves.toEqual({
        mode: 'auto',
        paused_until: '2026-10-31T05:00:00.000Z',
        taken_by_user_id: null,
        taken_by_name: null,
      });
    });

    it('pausa automática vencida: vuelve a atender el agente', async () => {
      const { service } = makeService({
        mode: 'auto',
        paused_until: new Date('2026-10-30T05:00:00.000Z'),
      });
      await expect(service.getState(7, 'whatsapp', 'chat-1', now)).resolves.toEqual(
        AGENT_IN_CONTROL,
      );
    });

    it('toma manual: con quién la tiene', async () => {
      const { service } = makeService({
        mode: 'manual',
        paused_until: null,
        taken_by_user_id: '4',
        taken_by_name: 'Enrique',
      });
      await expect(service.getState(7, 'whatsapp', 'chat-1', now)).resolves.toEqual({
        mode: 'manual',
        paused_until: null,
        taken_by_user_id: 4,
        taken_by_name: 'Enrique',
      });
    });
  });
});

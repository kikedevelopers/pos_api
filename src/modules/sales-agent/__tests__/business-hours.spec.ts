import type { DataSource } from 'typeorm';

import type { CatalogSemanticService } from '@/modules/catalog-knowledge/catalog-semantic.service';
import type { BusinessHours } from '@/modules/companies/entities/business-hours.type';
import { getScheduleStatus } from '@/modules/companies/internal/business-schedule';

import type { ConversationGuardService } from '../conversation-guard.service';
import { buildHoursState, ORDER_TOOLS } from '../internal/business-hours-prompt';
import { SellerToolRunner, type SellerToolContext } from '../internal/seller-tool-runner';
import { SELLER_TOOLS } from '../internal/seller-tools';
import type { SellerCartService } from '../seller-cart.service';

// 2026-12-28 es lunes. Colombia = UTC-5.
const at = (date: string, time: string): Date => new Date(`${date}T${time}:00-05:00`);

const hours = (extra: Partial<BusinessHours> = {}): BusinessHours => ({
  is_enabled: true,
  days: [1, 2, 3, 4, 5, 6, 7].map((day) => ({
    day,
    is_open: day !== 7,
    open_time: '06:00',
    close_time: '16:30',
  })),
  ...extra,
});

describe('getScheduleStatus', () => {
  it('sin horario o apagado = 24/7', () => {
    expect(getScheduleStatus(null)).toBeNull();
    expect(getScheduleStatus(hours({ is_enabled: false }))).toBeNull();
  });

  it.each([
    ['05:59', false, 'hoy a las 6:00 a. m.'],
    ['06:00', true, undefined],
    ['16:29', true, undefined],
    ['16:30', false, 'mañana a las 6:00 a. m.'],
  ])('lunes a las %s', (time, is_open, opens_label) => {
    const status = getScheduleStatus(hours(), at('2026-12-28', time));
    expect(status?.is_open).toBe(is_open);
    expect(status?.opens_label).toBe(opens_label);
  });

  it('salta el día cerrado', () => {
    expect(getScheduleStatus(hours(), at('2027-01-02', '20:00'))?.opens_label).toBe(
      'el lunes a las 6:00 a. m.',
    );
  });

  it('respeta el turno que cruza la medianoche', () => {
    const late = hours();
    late.days[6] = { day: 7, is_open: true, open_time: '18:00', close_time: '02:00' };
    expect(getScheduleStatus(late, at('2026-12-28', '01:00'))?.is_open).toBe(true);
    expect(getScheduleStatus(late, at('2026-12-28', '02:00'))?.is_open).toBe(false);
  });

  it('el horario de festivos no abre ni cierra: manda el día de la semana', () => {
    // 2027-01-01 es festivo y viernes.
    const closedHolidays = hours({
      holidays: { is_open: false, open_time: '08:00', close_time: '12:00' },
    });
    expect(getScheduleStatus(closedHolidays, at('2027-01-01', '10:00'))?.is_open).toBe(true);
  });
});

describe('buildHoursState', () => {
  it('nunca configurado: no afirma ningún horario', () => {
    expect(buildHoursState(null)).toEqual({ closed: false, block: null });
  });

  it('switch apagado: informa 24 horas', () => {
    expect(buildHoursState(hours({ is_enabled: false })).block).toMatch(/24 horas/);
  });

  it('abierto: da la semana y no restringe', () => {
    const state = buildHoursState(hours(), at('2026-12-28', '10:00'));
    expect(state.closed).toBe(false);
    expect(state.block).toContain('lunes: 6:00 a. m. a 4:30 p. m.');
    expect(state.block).toContain('domingo: cerrado');
    expect(state.block).not.toContain('CERRADOS');
    expect(state.block).not.toContain('festivos');
  });

  it('cerrado: prohíbe tomar pedidos, permite informar y dice cuándo', () => {
    const state = buildHoursState(hours(), at('2026-12-28', '20:00'));
    expect(state.closed).toBe(true);
    expect(state.block).toContain('mañana a las 6:00 a. m.');
    expect(state.block).toMatch(/NO puedes tomar, anotar/);
    expect(state.block).toMatch(/SÍ puedes informar/);
    expect(state.block).toContain('flag_off_topic');
  });

  it('informa el horario de festivos cuando está definido', () => {
    const state = buildHoursState(
      hours({ holidays: { is_open: true, open_time: '07:00', close_time: '12:00' } }),
      at('2026-12-28', '10:00'),
    );
    expect(state.block).toContain('festivos: 7:00 a. m. a 12:00 p. m.');
  });
});

describe('herramientas con el negocio cerrado', () => {
  const context: SellerToolContext = {
    companyId: 7,
    channel: 'telegram',
    chatId: '999',
    conversation: { companyId: 7, channel: 'telegram', chatId: '999' },
    ordersClosed: true,
  };
  const cart = {
    setItem: jest.fn(),
    setDetails: jest.fn(),
    close: jest.fn(),
    reopenLastOrder: jest.fn(),
  };
  const query = jest.fn().mockResolvedValue([]);
  const runner = new SellerToolRunner(
    { query } as unknown as DataSource,
    cart as unknown as SellerCartService,
    {} as CatalogSemanticService,
    {} as ConversationGuardService,
  );

  it.each([...ORDER_TOOLS])('%s no se ejecuta', async (name) => {
    const result = await runner.execute({ name, args: { product_id: 1, quantity: 1 } }, context);
    expect(result.response).toMatchObject({ status: 'closed' });
    expect(result.order).toBeUndefined();
    for (const action of Object.values(cart)) expect(action).not.toHaveBeenCalled();
  });

  it('buscar productos sigue funcionando', async () => {
    const result = await runner.execute(
      { name: 'search_products', args: { query: 'arroz' } },
      context,
    );
    expect(result.response).toHaveProperty('families');
  });

  it('los nombres bloqueados existen como herramientas', () => {
    const names = SELLER_TOOLS.map((tool) => tool.name);
    for (const name of ORDER_TOOLS) expect(names).toContain(name);
  });
});

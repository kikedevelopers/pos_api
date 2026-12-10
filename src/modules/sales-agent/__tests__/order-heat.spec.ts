import { HOT_THRESHOLD, scoreOrderHeat, type OrderHeatSignals } from '../internal/order-heat';

const NOW = Date.parse('2026-12-07T15:00:00Z');
const MIN = 60_000;

const signals = (overrides: Partial<OrderHeatSignals> = {}): OrderHeatSignals => ({
  now: NOW,
  orderedAt: NOW - 30 * MIN,
  recentCustomerMessages: 0,
  messagesAfterOrder: 0,
  lastCustomerAt: NOW - 30 * MIN,
  customerUpdated: false,
  recentText: '',
  total: 50_000,
  averageTotal: 50_000,
  priorTakenOrders: 0,
  ...overrides,
});

describe('scoreOrderHeat', () => {
  it('cliente que escribe después de pedir y con prisa → caliente, con sus razones', () => {
    const result = scoreOrderHeat(
      signals({
        messagesAfterOrder: 2,
        recentCustomerMessages: 3,
        lastCustomerAt: NOW - 2 * MIN,
        recentText: '¿a qué hora me llega? es urgente',
      }),
    );
    expect(result.heat).toBe('hot');
    expect(result.reasons).toEqual(
      expect.arrayContaining([
        'Escribió después de pedir: está esperando',
        '3 mensajes en los últimos 30 min',
        'Escribió hace 2 min',
        'Tiene prisa',
      ]),
    );
  });

  it('sin actividad hace horas, pedido pequeño → frío', () => {
    const result = scoreOrderHeat(
      signals({
        orderedAt: NOW - 5 * 60 * MIN,
        lastCustomerAt: NOW - 5 * 60 * MIN,
        total: 10_000,
      }),
    );
    expect(result.heat).toBe('cold');
    expect(result.reasons).toEqual(['Sin actividad hace 5 h', 'Pedido pequeño']);
  });

  it('actividad moderada → tibio', () => {
    expect(scoreOrderHeat(signals()).heat).toBe('warm');
  });

  it('sin mensajes conocidos usa la hora del pedido como última actividad', () => {
    const result = scoreOrderHeat(signals({ lastCustomerAt: null, orderedAt: NOW - 5 * MIN }));
    expect(result.reasons).toContain('Escribió hace 5 min');
  });

  it('pedido grande, cliente que repite y pedido ajustado suman', () => {
    const result = scoreOrderHeat(
      signals({ total: 90_000, priorTakenOrders: 2, customerUpdated: true }),
    );
    expect(result.reasons).toEqual(
      expect.arrayContaining(['Pedido grande', 'Cliente que repite', 'Ajustó su pedido']),
    );
    expect(result.heat).toBe('hot');
  });

  it('sin promedio del negocio no juzga el monto', () => {
    const result = scoreOrderHeat(signals({ averageTotal: 0, total: 1 }));
    expect(result.reasons).not.toContain('Pedido pequeño');
  });

  it('un mensaje reciente suma poco (activo en el chat)', () => {
    expect(scoreOrderHeat(signals({ recentCustomerMessages: 1 })).reasons).toContain(
      'Activo en el chat',
    );
  });

  it('el umbral de caliente es exacto', () => {
    // 2 (escribió hace poco) + 2 (prisa) = umbral
    const result = scoreOrderHeat(
      signals({ lastCustomerAt: NOW - MIN, recentText: 'lo necesito rápido' }),
    );
    expect(HOT_THRESHOLD).toBe(4);
    expect(result.heat).toBe('hot');
  });

  it('"ya" suelto no cuenta como prisa', () => {
    expect(scoreOrderHeat(signals({ recentText: 'ya te confirmo' })).reasons).not.toContain(
      'Tiene prisa',
    );
  });
});

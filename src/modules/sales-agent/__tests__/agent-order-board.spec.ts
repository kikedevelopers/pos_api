import {
  BOARD_AT_SQL,
  boardColumnOf,
  boardDateOf,
  hasOpenRequest,
  isClosedSale,
} from '../internal/agent-order-board';

const at = (iso: string) => new Date(iso);

describe('boardColumnOf', () => {
  it('por tomar → Pedido realizado', () => {
    expect(boardColumnOf({ status: 'pending' })).toBe('placed');
  });

  it('descartado no va en el tablero', () => {
    expect(boardColumnOf({ status: 'dismissed' })).toBeNull();
  });

  it('tomado con PED (o sin ticket) → Tomados', () => {
    expect(boardColumnOf({ status: 'taken', ticket_type: 'ORDER' })).toBe('taken');
    expect(boardColumnOf({ status: 'taken' })).toBe('taken');
  });

  it('tomado con solicitud abierta → Cambios', () => {
    expect(
      boardColumnOf({
        status: 'taken',
        ticket_type: 'ORDER',
        customer_request_at: at('2026-12-07T10:00:00Z'),
      }),
    ).toBe('changes');
  });

  it('solicitud resuelta después → vuelve a Tomados', () => {
    expect(
      boardColumnOf({
        status: 'taken',
        ticket_type: 'ORDER',
        customer_request_at: at('2026-12-07T10:00:00Z'),
        customer_request_resolved_at: at('2026-12-07T10:05:00Z'),
      }),
    ).toBe('taken');
  });

  it('una solicitud NUEVA tras resolver la anterior reabre Cambios', () => {
    expect(
      hasOpenRequest({
        status: 'taken',
        customer_request_at: at('2026-12-07T11:00:00Z'),
        customer_request_resolved_at: at('2026-12-07T10:05:00Z'),
      }),
    ).toBe(true);
  });

  it('cobrado → Cerrados (aunque tuviera solicitud)', () => {
    expect(
      boardColumnOf({
        status: 'taken',
        ticket_type: 'SALE',
        customer_request_at: at('2026-12-07T10:00:00Z'),
      }),
    ).toBe('closed');
  });

  it('venta anulada no es cerrada: queda en Tomados', () => {
    expect(isClosedSale({ status: 'taken', ticket_type: 'SALE', ticket_is_voided: true })).toBe(
      false,
    );
    expect(boardColumnOf({ status: 'taken', ticket_type: 'SALE', ticket_is_voided: true })).toBe(
      'taken',
    );
  });
});

describe('boardDateOf (cuándo llegó a su columna)', () => {
  const created = new Date('2026-12-05T13:00:00Z');
  const changedAt = new Date('2026-12-06T14:00:00Z');

  it('por tomar: cuándo lo cerró el agente', () => {
    expect(boardDateOf({ status: 'pending', created_at: created })).toBe(created);
  });

  it('tomado: cuándo se tomó; sin dato, cuándo llegó', () => {
    expect(
      boardDateOf({
        status: 'taken',
        ticket_type: 'ORDER',
        created_at: created,
        status_changed_at: changedAt,
      }),
    ).toBe(changedAt);
    expect(boardDateOf({ status: 'taken', created_at: created })).toBe(created);
  });

  it('cambios: cuándo el cliente pidió el cambio', () => {
    const requested = new Date('2026-12-07T15:00:00Z');
    expect(
      boardDateOf({
        status: 'taken',
        ticket_type: 'ORDER',
        created_at: created,
        status_changed_at: changedAt,
        customer_request_at: requested,
      }),
    ).toBe(requested);
  });

  it('cerrado: cuándo se cobró (o, sin dato, cuándo se tomó)', () => {
    const sold = new Date('2026-12-07T18:00:00Z');
    expect(
      boardDateOf({
        status: 'taken',
        ticket_type: 'SALE',
        created_at: created,
        status_changed_at: changedAt,
        ticket_sold_at: sold,
      }),
    ).toBe(sold);
    expect(
      boardDateOf({
        status: 'taken',
        ticket_type: 'SALE',
        created_at: created,
        status_changed_at: changedAt,
      }),
    ).toBe(changedAt);
  });

  it('descartado: fuera del tablero, sin fecha', () => {
    expect(boardDateOf({ status: 'dismissed', created_at: created })).toBeNull();
  });

  it('el SQL cubre los mismos casos', () => {
    expect(BOARD_AT_SQL).toContain("o.status = 'pending' THEN o.created_at");
    expect(BOARD_AT_SQL).toContain('COALESCE(si.sold_at, si.updated_at');
    expect(BOARD_AT_SQL).toContain('THEN o.customer_request_at');
    expect(BOARD_AT_SQL).toContain('COALESCE(o.status_changed_at, o.created_at)');
  });
});

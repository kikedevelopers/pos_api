/**
 * Columna del tablero de pedidos del agente (Agente → Tickets). La dicta el
 * estado real del pedido y de su ticket en el POS, nunca se arrastra a mano:
 *
 *   placed  → el agente lo cerró y nadie lo ha tomado.
 *   taken   → se registró en el POS (pedido PED-x) o se tomó a mano.
 *   changes → ya tomado, pero el cliente pidió un cambio que nadie atendió.
 *   closed  → el ticket se cobró: ya es una venta (VTA-x).
 *
 * Los descartados no van en el tablero (`null`).
 */

export const BOARD_COLUMNS = ['placed', 'taken', 'changes', 'closed'] as const;
export type BoardColumn = (typeof BOARD_COLUMNS)[number];

export interface BoardColumnInput {
  status: 'pending' | 'taken' | 'dismissed';
  ticket_type?: 'ORDER' | 'SALE' | 'LOAN' | null;
  ticket_is_voided?: boolean | null;
  customer_request_at?: Date | null;
  customer_request_resolved_at?: Date | null;
}

/** ¿Hay una solicitud del cliente sin atender? */
export const hasOpenRequest = (input: BoardColumnInput): boolean => {
  const requestedAt = input.customer_request_at;
  if (!requestedAt) {
    return false;
  }
  const resolvedAt = input.customer_request_resolved_at;
  return !resolvedAt || resolvedAt.getTime() < requestedAt.getTime();
};

/** ¿El ticket enlazado ya es una venta vigente? */
export const isClosedSale = (input: BoardColumnInput): boolean =>
  input.ticket_type === 'SALE' && input.ticket_is_voided !== true;

export const boardColumnOf = (input: BoardColumnInput): BoardColumn | null => {
  if (input.status === 'pending') {
    return 'placed';
  }
  if (input.status !== 'taken') {
    return null;
  }
  if (isClosedSale(input)) {
    return 'closed';
  }
  return hasOpenRequest(input) ? 'changes' : 'taken';
};

export interface BoardDateInput extends BoardColumnInput {
  created_at: Date;
  status_changed_at?: Date | null;
  /** Cuándo se cobró el ticket (`COALESCE(sold_at, updated_at)`). */
  ticket_sold_at?: Date | null;
}

/**
 * Fecha del pedido EN el tablero: cuándo llegó a su columna actual. Con ella
 * se filtra por rango (hoy por defecto) y se agrupa por día.
 *
 *   placed  → cuándo lo cerró el agente.
 *   taken   → cuándo se tomó (si no se sabe, cuándo llegó).
 *   changes → cuándo el cliente pidió el cambio.
 *   closed  → cuándo se cobró.
 *
 * Debe coincidir con `BOARD_AT_SQL`.
 */
export const boardDateOf = (input: BoardDateInput): Date | null => {
  const column = boardColumnOf(input);
  switch (column) {
    case 'placed':
      return input.created_at;
    case 'closed':
      return input.ticket_sold_at ?? input.status_changed_at ?? input.created_at;
    case 'changes':
      return input.customer_request_at ?? input.created_at;
    case 'taken':
      return input.status_changed_at ?? input.created_at;
    default:
      return null;
  }
};

/**
 * `boardDateOf` en SQL (alias `o` = pedido, `si` = ticket enlazado). Solo
 * tiene sentido para pedidos `pending` o `taken`.
 */
export const BOARD_AT_SQL = `CASE
  WHEN o.status = 'pending' THEN o.created_at
  WHEN si.ticket_type = 'SALE' AND si.is_deleted = false
    THEN COALESCE(si.sold_at, si.updated_at, o.status_changed_at, o.created_at)
  WHEN o.customer_request_at IS NOT NULL
   AND (o.customer_request_resolved_at IS NULL OR o.customer_request_resolved_at < o.customer_request_at)
    THEN o.customer_request_at
  ELSE COALESCE(o.status_changed_at, o.created_at)
END`;

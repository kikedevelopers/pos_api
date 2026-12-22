import type { DataSource } from 'typeorm';

/**
 * Agregaciones SQL específicas del endpoint `GET /dashboard/today-by-cashier`.
 *
 * Cada query filtra `company_id = $1` en TODA tabla involucrada (sale_invoices,
 * sale_payments, credit_notes, credit_note_lines, sale_credits, users).
 * Espejo PlacePos pero adaptado a los nombres de columnas del cloud:
 *
 *   - `sp.sale_invoice_id` (cloud) ↔ `sp.invoice_id` (PlacePos local).
 *   - `sp.amount` (cloud) ↔ `sp.amount_paid` (PlacePos local).
 *   - `cn.sale_invoice_id` (cloud) ↔ `cn.original_invoice_id` (PlacePos local).
 *   - `cnl.unit_cost` (cloud) ↔ `cnl.cost` (PlacePos local).
 *
 * Todas las queries son SELECT puros — sin transacción.
 */

export interface CashierAbonosRow {
  user_id: number | null;
  user_name: string;
  cash_total: number;
  transfer_total: number;
}

export interface CashierNewCreditsRow {
  user_id: number | null;
  user_name: string;
  count: string | number;
  amount: number;
  // Ganancia DEVENGADA del crédito generado por el cajero (proporcional a lo
  // financiado). Base del bloque "Ventas" del cajero (una venta a crédito es venta).
  profit: number;
}

interface CashierSalesCountRow {
  user_id: number | null;
  count: string | number;
}

/**
 * Abonos a invoices a crédito agrupados por cajero del pago (no de la venta).
 * Estos son los recaudos del día por cobros de cartera.
 */
export async function fetchAbonosByCashier(
  dataSource: DataSource,
  companyId: number,
  dateStart: Date,
  dateEnd: Date,
): Promise<CashierAbonosRow[]> {
  return dataSource.query<CashierAbonosRow[]>(
    `
    SELECT
      sp.created_by_id::bigint AS user_id,
      COALESCE(
        NULLIF(TRIM(BOTH FROM CONCAT_WS(' ', u.name, u.lastname)), ''),
        sp.created_by,
        'Sin asignar'
      ) AS user_name,
      COALESCE(SUM(CASE WHEN sp.payment_method = 'CASH' THEN LEAST(sp.amount, si.total) ELSE 0 END), 0)::float AS cash_total,
      COALESCE(SUM(CASE WHEN sp.payment_method = 'TRANSFER' THEN LEAST(sp.amount, si.total) ELSE 0 END), 0)::float AS transfer_total
    FROM sale_payments sp
    INNER JOIN sale_invoices si
      ON si.id = sp.sale_invoice_id
     AND si.company_id = $1
     AND si.ticket_type = 'SALE'
     AND si.is_deleted = false
    LEFT JOIN users u ON u.id = sp.created_by_id
    WHERE sp.company_id = $1
      AND sp.is_voided = false
      AND sp.created_at BETWEEN $2 AND $3
      AND EXISTS (
        SELECT 1 FROM sale_credits sc
        WHERE sc.sale_invoice_id = sp.sale_invoice_id
          AND sc.company_id = $1
      )
    GROUP BY sp.created_by_id, user_name
    `,
    [String(companyId), dateStart, dateEnd],
  );
}

/**
 * Créditos GENERADOS por cajero (sale_credits cuya invoice se creó en el
 * rango y pertenecen al actor que firmó la invoice).
 */
export async function fetchNewCreditsByCashier(
  dataSource: DataSource,
  companyId: number,
  dateStart: Date,
  dateEnd: Date,
): Promise<CashierNewCreditsRow[]> {
  return dataSource.query<CashierNewCreditsRow[]>(
    `
    WITH note_agg AS (
      SELECT
        cn.sale_invoice_id,
        COALESCE(SUM(CASE WHEN cn.note_type = 'DEBIT' THEN cn.total ELSE -cn.total END), 0) AS total_adj,
        COALESCE(SUM(CASE WHEN cn.note_type = 'DEBIT' THEN lc.cost ELSE -lc.cost END), 0) AS cost_adj
      FROM credit_notes cn
      LEFT JOIN (
        SELECT cnl.credit_note_id, SUM(cnl.unit_cost * cnl.quantity) AS cost
        FROM credit_note_lines cnl
        WHERE cnl.company_id = $1
        GROUP BY cnl.credit_note_id
      ) lc ON lc.credit_note_id = cn.id
      WHERE cn.company_id = $1
        AND cn.is_deleted = false
      GROUP BY cn.sale_invoice_id
    )
    SELECT
      si.created_by_id::bigint AS user_id,
      COALESCE(
        NULLIF(TRIM(BOTH FROM CONCAT_WS(' ', u.name, u.lastname)), ''),
        si.created_by,
        'Sin asignar'
      ) AS user_name,
      COUNT(*) AS count,
      -- Valor/ganancia CONSOLIDADOS (neto de notas): coherente con el Reporte de Ventas.
      COALESCE(SUM(si.total + COALESCE(na.total_adj, 0)), 0)::float AS amount,
      COALESCE(SUM((si.total + COALESCE(na.total_adj, 0)) - (si.cost + COALESCE(na.cost_adj, 0))), 0)::float AS profit
    FROM sale_credits sc
    INNER JOIN sale_invoices si
      ON si.id = sc.sale_invoice_id
     AND si.company_id = $1
    LEFT JOIN note_agg na ON na.sale_invoice_id = si.id
    LEFT JOIN users u ON u.id = si.created_by_id
    WHERE sc.company_id = $1
      AND COALESCE(si.sold_at, si.created_at) BETWEEN $2 AND $3
      AND si.ticket_type = 'SALE'
      AND si.is_deleted = false
    GROUP BY si.created_by_id, user_name
    `,
    [String(companyId), dateStart, dateEnd],
  );
}

/**
 * Conteo de tickets V por cajero. Devuelve mapa userId → number.
 */
export async function fetchSalesCountByCashier(
  dataSource: DataSource,
  companyId: number,
  dateStart: Date,
  dateEnd: Date,
): Promise<Map<number, number>> {
  const rows = await dataSource.query<CashierSalesCountRow[]>(
    `
    SELECT
      si.created_by_id::bigint AS user_id,
      COUNT(*)::int AS count
    FROM sale_invoices si
    WHERE si.company_id = $1
      AND si.ticket_type = 'SALE'
      AND si.is_deleted = false
      AND COALESCE(si.sold_at, si.created_at) BETWEEN $2 AND $3
    GROUP BY si.created_by_id
    `,
    [String(companyId), dateStart, dateEnd],
  );
  const map = new Map<number, number>();
  for (const r of rows) {
    const key = r.user_id == null ? 0 : Number(r.user_id);
    map.set(key, Number(r.count));
  }
  return map;
}

export interface CashierOrdersRow {
  user_id: string | null;
  user_name: string;
  count: number;
  total: number;
  profit: number;
}

/**
 * Pedidos del día por quien los creó. Solo se consulta con el flag
 * `include_orders_in_reports` activo; mismo filtro que `fetchOrdersBilling`.
 */
export async function fetchOrdersByCashier(
  dataSource: DataSource,
  companyId: number,
  dateStart: Date,
  dateEnd: Date,
): Promise<CashierOrdersRow[]> {
  return dataSource.query<CashierOrdersRow[]>(
    `
    SELECT
      si.created_by_id::text AS user_id,
      COALESCE(
        NULLIF(TRIM(BOTH FROM CONCAT_WS(' ', u.name, u.lastname)), ''),
        MAX(si.created_by),
        'Sin asignar'
      ) AS user_name,
      COUNT(*)::int AS count,
      COALESCE(SUM(si.total), 0)::float AS total,
      COALESCE(SUM(si.total - si.cost), 0)::float AS profit
    FROM sale_invoices si
    LEFT JOIN users u ON u.id = si.created_by_id
    WHERE si.company_id = $1
      AND si.ticket_type = 'ORDER'
      AND si.is_deleted = false
      AND COALESCE(si.sold_at, si.created_at) BETWEEN $2 AND $3
    GROUP BY si.created_by_id, u.name, u.lastname
    `,
    [String(companyId), dateStart, dateEnd],
  );
}

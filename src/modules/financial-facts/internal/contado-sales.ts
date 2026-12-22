import type { DataSource } from 'typeorm';

/**
 * Ventas de CONTADO consolidadas (factura ± notas), agrupadas por vendedor.
 * Fuente ÚNICA de `/dashboard/today` (Inicio) y `/dashboard/today-by-cashier`
 * (Cajeros): la suma de los cajeros es, por construcción, el resumen general.
 *
 * Se calcula POR FACTURA, nunca por pago:
 *   - Los pagos se suman antes de cruzar con las notas (así una nota no se
 *     repite por cada pago) y se topan contra `si.total`: el cobro de una nota
 *     débito ya viaja en el ajuste de la nota y el vuelto no es venta. La
 *     consignación se toma primero (es exacta); el efectivo, lo que falte.
 *   - La nota va al efectivo si la factura tiene algún pago en efectivo, y si
 *     no a la consignación (mismo criterio que el cierre diario).
 *   - Base CAJA: el dinero cuenta el día del pago (`sp.created_at`); las notas
 *     entran el día del primer pago de la venta. Son del VENDEDOR de la factura,
 *     sin importar quién hizo la nota.
 */
export interface ContadoSalesRow {
  user_id: string | null;
  user_name: string;
  cash_total: number;
  transfer_total: number;
  cash_profit: number;
  transfer_profit: number;
}

export async function fetchContadoSalesBySeller(
  dataSource: DataSource,
  companyId: number,
  dateStart: Date,
  dateEnd: Date,
): Promise<ContadoSalesRow[]> {
  return dataSource.query<ContadoSalesRow[]>(
    `
    WITH pays AS (
      SELECT
        sp.sale_invoice_id,
        SUM(sp.amount) FILTER (WHERE sp.payment_method = 'CASH' AND sp.created_at <= $3) AS cash_to,
        SUM(sp.amount) FILTER (WHERE sp.payment_method = 'CASH' AND sp.created_at < $2) AS cash_before,
        SUM(sp.amount) FILTER (WHERE sp.payment_method = 'TRANSFER' AND sp.created_at <= $3) AS transfer_to,
        SUM(sp.amount) FILTER (WHERE sp.payment_method = 'TRANSFER' AND sp.created_at < $2) AS transfer_before,
        COUNT(*) FILTER (WHERE sp.created_at BETWEEN $2 AND $3) AS payments_in_range,
        -- La venta "entra" (con sus notas) el día de su primer pago.
        MIN(sp.created_at) BETWEEN $2 AND $3 AS is_first_payment
      FROM sale_payments sp
      WHERE sp.company_id = $1
        AND sp.is_voided = false
        AND sp.sale_invoice_id IN (
          SELECT r.sale_invoice_id FROM sale_payments r
          WHERE r.company_id = $1
            AND r.is_voided = false
            AND r.created_at BETWEEN $2 AND $3
        )
      GROUP BY sp.sale_invoice_id
    ),
    sales AS (
      SELECT
        si.created_by_id,
        si.created_by,
        si.total,
        si.cost,
        LEAST(COALESCE(p.transfer_to, 0), si.total)
          - LEAST(COALESCE(p.transfer_before, 0), si.total) AS transfer_amt,
        LEAST(COALESCE(p.cash_to, 0), si.total - LEAST(COALESCE(p.transfer_to, 0), si.total))
          - LEAST(COALESCE(p.cash_before, 0), si.total - LEAST(COALESCE(p.transfer_before, 0), si.total))
          AS cash_amt,
        COALESCE(p.cash_to, 0) > 0 AS has_cash,
        CASE WHEN p.is_first_payment THEN COALESCE(adj.total_adjustment, 0) ELSE 0 END AS total_adj,
        CASE WHEN p.is_first_payment THEN COALESCE(adj.cost_adjustment, 0) ELSE 0 END AS cost_adj
      FROM sale_invoices si
      INNER JOIN pays p ON p.sale_invoice_id = si.id
      LEFT JOIN v_sale_note_adjustments adj
        ON adj.sale_invoice_id = si.id
       AND adj.company_id = $1
      WHERE si.company_id = $1
        AND si.ticket_type = 'SALE'
        AND si.is_deleted = false
        AND p.payments_in_range > 0
        AND NOT EXISTS (
          SELECT 1 FROM sale_credits sc
          WHERE sc.sale_invoice_id = si.id
            AND sc.company_id = $1
        )
    ),
    split AS (
      SELECT
        created_by_id,
        created_by,
        cash_amt + CASE WHEN has_cash THEN total_adj ELSE 0 END AS cash_total,
        transfer_amt + CASE WHEN has_cash THEN 0 ELSE total_adj END AS transfer_total,
        COALESCE(cost * cash_amt / NULLIF(total, 0), 0)
          + CASE WHEN has_cash THEN cost_adj ELSE 0 END AS cash_cost,
        COALESCE(cost * transfer_amt / NULLIF(total, 0), 0)
          + CASE WHEN has_cash THEN 0 ELSE cost_adj END AS transfer_cost
      FROM sales
    )
    SELECT
      s.created_by_id::text AS user_id,
      COALESCE(
        NULLIF(TRIM(BOTH FROM CONCAT_WS(' ', u.name, u.lastname)), ''),
        MAX(s.created_by),
        'Sin asignar'
      ) AS user_name,
      SUM(s.cash_total)::float AS cash_total,
      SUM(s.transfer_total)::float AS transfer_total,
      SUM(s.cash_total - s.cash_cost)::float AS cash_profit,
      SUM(s.transfer_total - s.transfer_cost)::float AS transfer_profit
    FROM split s
    LEFT JOIN users u ON u.id = s.created_by_id
    GROUP BY s.created_by_id, u.name, u.lastname
    `,
    [String(companyId), dateStart, dateEnd],
  );
}

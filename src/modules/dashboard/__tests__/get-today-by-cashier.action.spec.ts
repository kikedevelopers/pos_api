import type { DataSource } from 'typeorm';

import type { GetIncludeOrdersInReportsAction } from '@/modules/app-settings/actions/get-include-orders-in-reports.action';

import { GetTodayByCashierAction } from '../actions/get-today-by-cashier.action';

/**
 * Resumen por cajero en base VENTAS: una venta a crédito es una venta más.
 *
 *   - `totalSales` = contado (efectivo+consignación) + crédito DEVENGADO.
 *   - `profit`     = utilidad de contado + utilidad devengada del crédito
 *                    (NO la de abonos: eso es cartera).
 *   - `creditSales` discriminado; los abonos (creditPayments*) quedan aparte y
 *     NO entran a totalSales (sin doble conteo).
 */
describe('GetTodayByCashierAction (base ventas, incluye crédito)', () => {
  const flag = (enabled: boolean) =>
    ({ execute: async () => ({ enabled }) }) as unknown as GetIncludeOrdersInReportsAction;

  function makeDs(): DataSource {
    // Router por SQL: cada agregación se identifica por un fragmento único.
    const query = jest.fn((sql: string) => {
      // fetchNewCreditsByCashier (consolidado neto de notas): crédito 200, gan 80.
      if (/AS amount/.test(sql) && /note_agg/.test(sql)) {
        return Promise.resolve([
          { user_id: 7, user_name: 'Ana', count: 1, amount: 200, profit: 80 },
        ]);
      }
      // fetchContadoSalesBySeller (único con CTE split): 100 efectivo, gan 40.
      if (/split AS/.test(sql)) {
        return Promise.resolve([
          {
            user_id: '7',
            user_name: 'Ana',
            cash_total: 100,
            transfer_total: 0,
            cash_profit: 40,
            transfer_profit: 0,
          },
        ]);
      }
      // fetchOrdersByCashier: 2 pedidos por 50, ganancia 10.
      if (/si\.ticket_type = 'ORDER'/.test(sql)) {
        return Promise.resolve([
          { user_id: '7', user_name: 'Ana', count: 2, total: 50, profit: 10 },
        ]);
      }
      // fetchSalesCountByCashier.
      if (/COUNT\(\*\)::int AS count/.test(sql)) {
        return Promise.resolve([{ user_id: 7, count: 2 }]);
      }
      // fetchAbonosByCashier (agrupa por sp.created_by_id): abono efectivo 30.
      if (/GROUP BY sp\.created_by_id, user_name/.test(sql)) {
        return Promise.resolve([
          { user_id: 7, user_name: 'Ana', cash_total: 30, transfer_total: 0 },
        ]);
      }
      return Promise.resolve([]);
    });
    return { query } as unknown as DataSource;
  }

  it('el crédito entra a Total Ventas y a la ganancia; los abonos quedan aparte', async () => {
    const action = new GetTodayByCashierAction(makeDs(), flag(false));
    const result = await action.execute(42, '2026-07-15');

    expect(result.cashiers).toHaveLength(1);
    const c = result.cashiers[0];
    // Total Ventas = 100 (efectivo) + 0 (consig) + 200 (crédito) = 300.
    expect(c.cashSales).toBe(100);
    expect(c.creditSales).toBe(200);
    expect(c.totalSales).toBe(300);
    // Ganancia devengada = 40 (contado) + 80 (crédito). Los abonos NO aportan ganancia.
    expect(c.profit).toBe(120);
    expect(c.margin).toBe(40); // 120/300
    expect(c.surplus).toBe(180); // 300 - 120
    // Ganancia y margen POR MÉTODO en el desglose.
    expect(c.cashProfit).toBe(40);
    expect(c.cashMargin).toBe(40); // 40/100
    expect(c.transferProfit).toBe(0);
    expect(c.creditProfit).toBe(80);
    expect(c.creditMargin).toBe(40); // 80/200
    // Abonos (Recaudo de cartera) discriminados, NO en totalSales.
    expect(c.creditPaymentsCash).toBe(30);
    expect(c.creditPaymentsTotal).toBe(30);
    // Créditos generados (informativo) y conteo de ventas.
    expect(c.newCredits).toEqual({ count: 1, total: 200 });
    expect(c.salesCount).toBe(2);
  });

  it('totals consolida totalSales y ganancia devengada', async () => {
    const action = new GetTodayByCashierAction(makeDs(), flag(false));
    const { totals } = await action.execute(42, '2026-07-15');
    expect(totals.totalSales).toBe(300);
    expect(totals.creditSales).toBe(200);
    expect(totals.profit).toBe(120);
    expect(totals.creditPaymentsTotal).toBe(30);
  });

  it('flag de pedidos ON: se discriminan y suman al total y a la ganancia', async () => {
    const action = new GetTodayByCashierAction(makeDs(), flag(true));
    const { cashiers, totals } = await action.execute(42, '2026-07-15');

    expect(cashiers[0].ordersCount).toBe(2);
    expect(cashiers[0].ordersTotal).toBe(50);
    expect(cashiers[0].totalSales).toBe(350);
    expect(cashiers[0].profit).toBe(130);
    expect(totals.ordersCount).toBe(2);
    expect(totals.ordersTotal).toBe(50);
  });

  it('flag de pedidos OFF: ni se consultan ni se suman', async () => {
    const ds = makeDs();
    const action = new GetTodayByCashierAction(ds, flag(false));
    const { totals } = await action.execute(42, '2026-07-15');

    expect(totals.ordersCount).toBe(0);
    expect(totals.ordersTotal).toBe(0);
    expect(totals.totalSales).toBe(300);
    const sqls = (ds.query as jest.Mock).mock.calls.map((c) => c[0] as string);
    expect(sqls.some((q) => /ticket_type = 'ORDER'/.test(q))).toBe(false);
  });
});

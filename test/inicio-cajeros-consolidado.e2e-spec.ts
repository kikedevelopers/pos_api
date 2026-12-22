import type { DataSource } from 'typeorm';

import { GetTodayByCashierAction } from '@/modules/dashboard/actions/get-today-by-cashier.action';
import { GetTodayAction } from '@/modules/dashboard/actions/get-today.action';
import { fetchCollectedProfit } from '@/modules/financial-facts/internal/collection-facts';
import { GetDailyClosureAction } from '@/modules/reports/actions/get-daily-closure.action';

import {
  cleanupCompany,
  createDisposableCompany,
  includeOrdersFlagStub,
  tryInitDataSource,
} from './helpers/e2e-db';

/**
 * E2E (BD REAL) — Inicio, Cajeros y Resumen dan las MISMAS cifras consolidadas
 * cuando una venta de contado tiene notas y varios pagos.
 */

const TODAY = '2026-03-15';
const AT = '2026-03-15T15:00:00.000Z';
const LATER = '2026-03-15T15:05:00.000Z';
const ANA = 990001;
const LUIS = 990002;

type Method = 'CASH' | 'TRANSFER';
interface Note {
  type: 'CREDIT' | 'DEBIT';
  total: number;
  cost: number;
  by?: number;
}

let seq = 0;

async function insertSale(
  db: DataSource,
  cid: number,
  opts: {
    total: number;
    cost: number;
    seller?: number;
    pays?: Array<[Method, number]>;
    notes?: Note[];
    type?: 'SALE' | 'ORDER';
    voided?: boolean;
  },
): Promise<void> {
  seq += 1;
  const tag = `${Date.now()}-${seq}`;
  const seller = opts.seller ?? ANA;
  const [{ id }] = await db.query(
    `INSERT INTO sale_invoices
       (company_id, ticket_type, ticket_number, sale_number, total, cost, profit,
        is_deleted, created_by_id, created_by, sold_at, created_at, updated_at)
     VALUES ($1, $2::ticket_type, $3, $4, $5::numeric, $6::numeric, $5::numeric - $6::numeric,
             $7, $8, $9, $10, $10, $10)
     RETURNING id`,
    [
      String(cid),
      opts.type ?? 'SALE',
      `E2E-CON-T-${tag}`,
      `E2E-CON-V-${tag}`,
      opts.total,
      opts.cost,
      opts.voided ?? false,
      seller,
      seller === ANA ? 'Ana' : 'Luis',
      AT,
    ],
  );
  for (const [i, [method, amount]] of (opts.pays ?? []).entries()) {
    await db.query(
      `INSERT INTO sale_payments
         (company_id, sale_invoice_id, payment_method, amount, change_amount,
          account_type, account_id, bank_name, is_voided, created_by_id, created_at)
       VALUES ($1, $2, $3::payment_method, $4, 0, $5, 1, $6, false, $7, $8)`,
      [
        String(cid),
        id,
        method,
        amount,
        method === 'TRANSFER' ? 'bank' : 'cash_register',
        method === 'TRANSFER' ? 'Banco E2E' : null,
        seller,
        i === 0 ? AT : LATER,
      ],
    );
  }
  for (const note of opts.notes ?? []) {
    seq += 1;
    const [{ id: noteId }] = await db.query(
      `INSERT INTO credit_notes
         (company_id, note_number, note_type, operation_type, sale_invoice_id, subtotal,
          total, is_deleted, created_by_id, created_by, created_at, updated_at)
       VALUES ($1, $2, $3::note_type, $4::operation_type, $5, $6, $6, false, $7, 'Nota', $8, $8)
       RETURNING id`,
      [
        String(cid),
        `E2E-CON-N-${tag}-${seq}`,
        note.type,
        note.type === 'DEBIT' ? 'ADDITION' : opts.voided ? 'FULL_VOID' : 'PARTIAL_VOID',
        id,
        note.total,
        note.by ?? seller,
        LATER,
      ],
    );
    const [{ id: productId }] = await db.query(
      `INSERT INTO products
         (company_id, name, cost, stock, product_type, show_in_pos, is_purchasable, is_archived)
       VALUES ($1, $2, $3, 0, 'SIMPLE', true, false, false)
       RETURNING id`,
      [String(cid), `E2E-CON-P-${tag}-${seq}`, note.cost],
    );
    await db.query(
      `INSERT INTO credit_note_lines
         (company_id, credit_note_id, product_id, description, unit_cost, quantity, total)
       VALUES ($1, $2, $3, 'E2E', $4, 1, $5)`,
      [String(cid), noteId, productId, note.cost, note.total],
    );
  }
}

describe('Inicio = Cajeros = Resumen con notas y varios pagos (e2e pos_db)', () => {
  let ds: DataSource | null = null;

  beforeAll(async () => {
    ds = await tryInitDataSource();
    if (!ds) {
      // eslint-disable-next-line no-console
      console.warn('[e2e] pos_db no disponible — inicio-cajeros-consolidado SKIPPED.');
    }
  });

  afterAll(async () => {
    await ds?.destroy();
  });

  async function withCompany(run: (db: DataSource, cid: number) => Promise<void>): Promise<void> {
    if (!ds) return;
    const cid = await createDisposableCompany(ds, '__E2E_CONSOLIDADO__');
    try {
      await run(ds, cid);
    } finally {
      for (const t of [
        'credit_note_lines',
        'credit_notes',
        'sale_payments',
        'sale_invoices',
        'products',
      ]) {
        await ds.query(`DELETE FROM ${t} WHERE company_id = $1`, [String(cid)]);
      }
      await cleanupCompany(ds, cid);
    }
  }

  async function read(db: DataSource, cid: number, includeOrders = false) {
    const flag = includeOrdersFlagStub(includeOrders);
    const today = await new GetTodayAction(db, flag).execute(cid, TODAY);
    const cashiers = await new GetTodayByCashierAction(db, flag).execute(cid, TODAY);
    const closure = await new GetDailyClosureAction(db, flag).execute(cid, TODAY);
    return { today, cashiers, closure };
  }

  function expectSame(
    { today, cashiers, closure }: Awaited<ReturnType<typeof read>>,
    total: number,
    profit: number,
  ): void {
    expect(today.totalSales).toBe(total);
    expect(today.salesProfit).toBe(profit);
    expect(cashiers.totals.totalSales).toBe(total);
    expect(cashiers.totals.profit).toBe(profit);
    expect(closure.directSalesTotal).toBe(total);
    expect(closure.salesProfit).toBe(profit);
  }

  // Caso real VTA-15020: 33.000 − NC 20.000 + ND 2.000 = 15.000.
  for (const method of ['CASH', 'TRANSFER'] as const) {
    it(`NC + ND con dos pagos (${method}) = 15.000`, () =>
      withCompany(async (db, cid) => {
        await insertSale(db, cid, {
          total: 33000,
          cost: 20520,
          pays: [
            [method, 33000],
            [method, 2000],
          ],
          notes: [
            { type: 'CREDIT', total: 20000, cost: 14000 },
            { type: 'DEBIT', total: 2000, cost: 933.24 },
          ],
        });

        const result = await read(db, cid);

        expectSame(result, 15000, 7546.76);
        expect(result.today.profit).toBe(7546.76);
        expect(result.closure.profit).toBe(7546.76);
      }));
  }

  it('solo ND, solo NC, pago mixto y anulación total', () =>
    withCompany(async (db, cid) => {
      // ND: 1.000 + 500 = 1.500 (gan 600)
      await insertSale(db, cid, {
        total: 1000,
        cost: 600,
        pays: [
          ['CASH', 1000],
          ['CASH', 500],
        ],
        notes: [{ type: 'DEBIT', total: 500, cost: 300 }],
      });
      // NC sobre venta mixta: 1.000 − 200 = 800 (gan 320)
      await insertSale(db, cid, {
        total: 1000,
        cost: 600,
        pays: [
          ['CASH', 400],
          ['TRANSFER', 600],
        ],
        notes: [{ type: 'CREDIT', total: 200, cost: 120 }],
      });
      // Anulación total: 0
      await insertSale(db, cid, {
        total: 700,
        cost: 400,
        voided: true,
        pays: [['CASH', 700]],
        notes: [{ type: 'CREDIT', total: 700, cost: 400 }],
      });

      const result = await read(db, cid);

      expectSame(result, 2300, 920);
      expect(result.today.cashSales).toBe(1700);
      expect(result.today.transferSales).toBe(600);
      expect(result.cashiers.totals.cashSales).toBe(1700);
      expect(result.cashiers.totals.transferSales).toBe(600);
    }));

  it('la nota se descuenta al vendedor, no a quien la hizo', () =>
    withCompany(async (db, cid) => {
      await insertSale(db, cid, {
        total: 1000,
        cost: 600,
        seller: ANA,
        pays: [['CASH', 1000]],
        notes: [{ type: 'CREDIT', total: 300, cost: 180, by: LUIS }],
      });
      await insertSale(db, cid, { total: 500, cost: 300, seller: LUIS, pays: [['CASH', 500]] });

      const { cashiers } = await read(db, cid);
      const by = (id: number) => cashiers.cashiers.find((c) => c.userId === id);

      expect(by(ANA)?.totalSales).toBe(700);
      expect(by(ANA)?.profit).toBe(280);
      expect(by(LUIS)?.totalSales).toBe(500);
    }));

  it('pedidos: discriminados por cajero con el flag ON, ignorados con OFF', () =>
    withCompany(async (db, cid) => {
      await insertSale(db, cid, { total: 500, cost: 300, pays: [['CASH', 500]] });
      await insertSale(db, cid, { total: 200, cost: 150, type: 'ORDER' });
      await insertSale(db, cid, { total: 100, cost: 80, type: 'ORDER' });
      await insertSale(db, cid, { total: 900, cost: 100, type: 'ORDER', seller: LUIS });
      await insertSale(db, cid, { total: 50, cost: 10, type: 'ORDER', voided: true });

      const on = await read(db, cid, true);
      const ana = on.cashiers.cashiers.find((c) => c.userId === ANA);
      const luis = on.cashiers.cashiers.find((c) => c.userId === LUIS);
      expect([ana?.ordersCount, ana?.ordersTotal, ana?.totalSales]).toEqual([2, 300, 800]);
      expect([luis?.ordersCount, luis?.ordersTotal, luis?.salesCount]).toEqual([1, 900, 0]);
      expect(on.cashiers.totals.totalSales).toBe(on.today.totalSales);
      expect(on.cashiers.totals.profit).toBe(on.today.salesProfit);

      const off = await read(db, cid, false);
      expect(off.cashiers.cashiers).toHaveLength(1);
      expect(off.cashiers.totals.ordersTotal).toBe(0);
      expect(off.cashiers.totals.totalSales).toBe(500);
    }));

  it('la Meta conserva su cálculo anterior (sin el tope por factura)', () =>
    withCompany(async (db, cid) => {
      await insertSale(db, cid, {
        total: 1000,
        cost: 600,
        pays: [
          ['CASH', 1000],
          ['CASH', 500],
        ],
        notes: [{ type: 'CREDIT', total: 500, cost: 300 }],
      });
      const from = new Date('2026-03-15T05:00:00.000Z');
      const to = new Date('2026-03-16T04:59:59.999Z');

      // Meta: cada pago topado por separado → 500 + 500 sobre una venta de 500.
      expect(await fetchCollectedProfit(db, cid, from, to)).toBe(400);
      expect(await fetchCollectedProfit(db, cid, from, to, { capPerSale: true })).toBe(200);
    }));

  it('nota débito cobrada al día siguiente: no se cuenta dos veces', () =>
    withCompany(async (db, cid) => {
      await insertSale(db, cid, {
        total: 1000,
        cost: 600,
        pays: [
          ['CASH', 1000],
          ['CASH', 500],
        ],
        notes: [{ type: 'DEBIT', total: 500, cost: 300 }],
      });
      await db.query(
        `UPDATE sale_payments SET created_at = '2026-03-16T15:00:00.000Z'
          WHERE company_id = $1 AND amount = 500`,
        [String(cid)],
      );
      const action = new GetTodayByCashierAction(db, includeOrdersFlagStub(false));

      expect((await action.execute(cid, TODAY)).totals.totalSales).toBe(1500);
      expect((await action.execute(cid, '2026-03-16')).totals.totalSales).toBe(0);
    }));
});

import type { DataSource } from 'typeorm';

import { FindAllExpensesAction } from '@/modules/expenses/actions/find-all-expenses.action';
import type { ListExpensesQueryDto } from '@/modules/expenses/dto/list-expenses-query.dto';
import { Expense } from '@/modules/expenses/entities/expense.entity';

import { cleanupCompany, createDisposableCompany, tryInitDataSource } from './helpers/e2e-db';

/**
 * E2E (BD REAL pos_db) — el listado de gastos variables devuelve TODO lo que
 * cumple el filtro.
 *
 * Caso real (dic-2026, Surtidor): filtrando 1–10 nov aparecían todos los
 * gastos, pero al ampliar a 1 nov – 1 dic faltaban los del 1 al 10 nov. El
 * endpoint cortaba en 50 filas por defecto (los fronts no paginan) y el
 * resumen sumaba solo esas 50.
 *
 * Se fija:
 *   - Un rango con MÁS de 50 gastos los devuelve todos (y en orden).
 *   - Lo que sale en un rango corto sale también al ampliarlo.
 *   - Totales (monto y registros activos) del filtro completo, exactos al centavo.
 *   - Bordes del día en hora Colombia, anulados, fijos y otras companies fuera.
 *   - La paginación explícita sigue funcionando y no altera los totales.
 */

const COMPANY = '__E2E_EXPENSES_LIST_RANGE__';
const OTHER_COMPANY = '__E2E_EXPENSES_LIST_RANGE_OTHER__';

const canConnectPromise = tryInitDataSource();

describe('GET /expenses · rango completo sin tope (e2e pos_db)', () => {
  let ds: DataSource | null = null;
  let cid = 0;
  let otherCid = 0;
  let action: FindAllExpensesAction;

  /** Gastos activos que caen en 1 nov – 1 dic (hora Colombia). */
  const in_range_ids: string[] = [];
  let in_range_amount_cents = 0;
  /** Subconjunto 1–10 nov. */
  const first_ten_days_ids: string[] = [];

  const db = (): DataSource => {
    if (!ds) {
      throw new Error('Sin BD');
    }
    return ds;
  };

  const insertExpense = async (o: {
    description: string;
    amount: number;
    /** Instante con offset explícito, p.ej. `2026-11-03T16:05:00-05:00`. */
    at: string;
    company?: number;
    is_fixed?: boolean;
    is_archived?: boolean;
  }): Promise<string> => {
    const [row]: Array<{ id: string }> = await db().query(
      `INSERT INTO expenses (company_id, description, amount, source_type, source_id, source_name,
                             expense_date, is_fixed, is_archived, created_by)
       VALUES ($1, $2, $3, 'cash_register', '1', 'Caja', $4::timestamptz, $5, $6, 'E2E')
       RETURNING id`,
      [
        String(o.company ?? cid),
        o.description,
        o.amount,
        o.at,
        o.is_fixed ?? false,
        o.is_archived ?? false,
      ],
    );
    return String(row.id);
  };

  const list = (
    query: Partial<ListExpensesQueryDto>,
  ): ReturnType<FindAllExpensesAction['execute']> => action.execute(cid, query);

  beforeAll(async () => {
    ds = await canConnectPromise;
    if (!ds) {
      return;
    }
    cid = await createDisposableCompany(ds, COMPANY);
    otherCid = await createDisposableCompany(ds, OTHER_COMPANY);
    action = new FindAllExpensesAction(ds.getRepository(Expense));

    // 3 gastos por día del 1 al 30 nov + 2 el 1 dic = 92 activos (> 50).
    // Montos con centavos para verificar la suma exacta.
    for (let day = 1; day <= 30; day++) {
      const dd = String(day).padStart(2, '0');
      for (let k = 0; k < 3; k++) {
        const amount = 1000 * day + k + 0.15;
        const id = await insertExpense({
          description: `gasto ${dd}-${k}`,
          amount,
          at: `2026-11-${dd}T${String(9 + k * 3).padStart(2, '0')}:30:00-05:00`,
        });
        in_range_ids.push(id);
        in_range_amount_cents += Math.round(amount * 100);
        if (day <= 10) {
          first_ten_days_ids.push(id);
        }
      }
    }
    // Bordes del día colombiano: 00:00 del 1 nov y 23:59 del 1 dic entran.
    for (const at of ['2026-11-01T00:00:00-05:00', '2026-12-01T23:59:00-05:00']) {
      const id = await insertExpense({ description: 'borde', amount: 500.5, at });
      in_range_ids.push(id);
      in_range_amount_cents += 50050;
      if (at.startsWith('2026-11-01')) {
        first_ten_days_ids.push(id);
      }
    }

    // Fuera del filtro: antes/después del rango (hora Colombia), anulado,
    // fijo y de otra company.
    await insertExpense({ description: 'oct', amount: 999, at: '2026-10-31T23:59:00-05:00' });
    await insertExpense({ description: 'dic2', amount: 999, at: '2026-12-02T00:00:00-05:00' });
    await insertExpense({
      description: 'anulado',
      amount: 777,
      at: '2026-11-05T10:00:00-05:00',
      is_archived: true,
    });
    await insertExpense({
      description: 'fijo',
      amount: 888,
      at: '2026-11-15T10:00:00-05:00',
      is_fixed: true,
    });
    await insertExpense({
      description: 'otra company',
      amount: 666,
      at: '2026-11-15T10:00:00-05:00',
      company: otherCid,
    });
  });

  afterAll(async () => {
    if (!ds) {
      return;
    }
    await ds.query(`DELETE FROM expenses WHERE company_id = ANY($1)`, [
      [String(cid), String(otherCid)],
    ]);
    await cleanupCompany(ds, cid);
    await cleanupCompany(ds, otherCid);
    await ds.destroy();
  });

  it('un rango con más de 50 gastos los devuelve TODOS (no corta en 50)', async () => {
    if (!ds) {
      return;
    }
    const result = await list({ date_from: '2026-11-01', date_to: '2026-12-01' });

    expect(in_range_ids.length).toBeGreaterThan(50);
    expect(result.expenses.map((e) => String(e.id)).sort()).toEqual([...in_range_ids].sort());
    expect(result.total).toBe(in_range_ids.length);
  });

  it('lo que aparece en 1–10 nov aparece también al ampliar a 1 nov – 1 dic', async () => {
    if (!ds) {
      return;
    }
    const short = await list({ date_from: '2026-11-01', date_to: '2026-11-10' });
    const wide = await list({ date_from: '2026-11-01', date_to: '2026-12-01' });

    const short_ids = short.expenses.map((e) => String(e.id));
    const wide_ids = new Set(wide.expenses.map((e) => String(e.id)));

    expect(short_ids.sort()).toEqual([...first_ten_days_ids].sort());
    expect(short_ids.every((id) => wide_ids.has(id))).toBe(true);
  });

  it('resumen del filtro completo: monto exacto al centavo y registros activos', async () => {
    if (!ds) {
      return;
    }
    const result = await list({ date_from: '2026-11-01', date_to: '2026-12-01' });

    expect(Math.round(result.totalAmount * 100)).toBe(in_range_amount_cents);
    expect(result.activeCount).toBe(in_range_ids.length);
  });

  it('ordena del más reciente al más antiguo', async () => {
    if (!ds) {
      return;
    }
    const result = await list({ date_from: '2026-11-01', date_to: '2026-12-01' });
    const times = result.expenses.map((e) => new Date(e.expense_date).getTime());

    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(result.expenses.at(-1)?.expense_date.toISOString()).toBe('2026-11-01T05:00:00.000Z');
  });

  it('los anulados entran con includeArchived=true, pero no suman a los totales', async () => {
    if (!ds) {
      return;
    }
    const result = await list({
      date_from: '2026-11-01',
      date_to: '2026-12-01',
      includeArchived: 'true',
    });

    expect(result.expenses).toHaveLength(in_range_ids.length + 1);
    expect(result.activeCount).toBe(in_range_ids.length);
    expect(Math.round(result.totalAmount * 100)).toBe(in_range_amount_cents);
  });

  it('la paginación explícita sigue funcionando y no cambia los totales', async () => {
    if (!ds) {
      return;
    }
    const filter = { date_from: '2026-11-01', date_to: '2026-12-01' };
    const page1 = await list({ ...filter, limit: 50, offset: 0 });
    const page2 = await list({ ...filter, limit: 50, offset: 50 });

    expect(page1.expenses).toHaveLength(50);
    expect(page2.expenses).toHaveLength(in_range_ids.length - 50);
    const all = [...page1.expenses, ...page2.expenses].map((e) => String(e.id));
    expect(new Set(all).size).toBe(in_range_ids.length);

    for (const page of [page1, page2]) {
      expect(page.total).toBe(in_range_ids.length);
      expect(page.activeCount).toBe(in_range_ids.length);
      expect(Math.round(page.totalAmount * 100)).toBe(in_range_amount_cents);
    }
  });

  it('la búsqueda acota la lista y también los totales', async () => {
    if (!ds) {
      return;
    }
    const result = await list({
      date_from: '2026-11-01',
      date_to: '2026-12-01',
      search: 'BORDE',
    });

    expect(result.expenses).toHaveLength(2);
    expect(result.activeCount).toBe(2);
    expect(result.totalAmount).toBe(1001);
  });

  it('sin gastos en el rango: lista vacía y totales en 0', async () => {
    if (!ds) {
      return;
    }
    const result = await list({ date_from: '2025-01-01', date_to: '2025-01-31' });

    expect(result.expenses).toEqual([]);
    expect(result.total).toBe(0);
    expect(result.activeCount).toBe(0);
    expect(result.totalAmount).toBe(0);
  });
});

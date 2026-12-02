import type { FindManyOptions, FindOptionsWhere, Repository } from 'typeorm';

import { FindAllExpensesAction } from '../actions/find-all-expenses.action';
import type { ListExpensesQueryDto } from '../dto/list-expenses-query.dto';
import type { Expense } from '../entities/expense.entity';

/**
 * Tests unitarios de `FindAllExpensesAction` (repositorio mockeado).
 *
 * Bug que blindan (dic-2026): `GET /expenses` aplicaba un `limit` de 50 por
 * defecto y los fronts no paginan, así que un rango con más de 50 gastos
 * perdía en silencio los más antiguos (1 nov → 1 dic ocultaba el 1–10 nov) y
 * los totales del resumen se sumaban solo sobre esas 50 filas.
 *
 * Reglas fijadas:
 *   1. Sin `limit` NO hay tope: ni `take` ni `skip`.
 *   2. Con `limit` se pagina (`take`/`skip`), opt-in.
 *   3. `totalAmount` y `activeCount` salen de agregados en BD sobre el FILTRO
 *      COMPLETO (no de la página) y solo de gastos no anulados.
 *   4. Los agregados usan exactamente el mismo filtro que el listado.
 *   5. `totalAmount` se normaliza a 2 decimales (Big.js) y `null` → 0.
 */
describe('FindAllExpensesAction', () => {
  const COMPANY_ID = 7;

  type Where = FindOptionsWhere<Expense>;
  type ListOpts = FindManyOptions<Expense> & { where: Where };

  let findAndCount: jest.Mock<Promise<[Expense[], number]>, [ListOpts]>;
  let count: jest.Mock<Promise<number>, [{ where: Where }]>;
  let sum: jest.Mock<Promise<number | null>, [string, Where]>;
  let action: FindAllExpensesAction;

  /** Opciones con que se llamó al listado / a los agregados. */
  const listOpts = (): ListOpts => findAndCount.mock.calls[0][0];
  const listWhere = (): Record<string, unknown> => listOpts().where as Record<string, unknown>;
  const countWhere = (): Record<string, unknown> => count.mock.calls[0][0].where;
  const sumWhere = (): Record<string, unknown> => sum.mock.calls[0][1];

  const row = (id: number, amount: number, is_archived = false): Expense =>
    ({ id: String(id), amount, is_archived }) as unknown as Expense;

  const run = (
    query: Partial<ListExpensesQueryDto> = {},
  ): ReturnType<FindAllExpensesAction['execute']> => action.execute(COMPANY_ID, query);

  beforeEach(() => {
    findAndCount = jest.fn<Promise<[Expense[], number]>, [ListOpts]>().mockResolvedValue([[], 0]);
    count = jest.fn<Promise<number>, [{ where: Where }]>().mockResolvedValue(0);
    sum = jest.fn<Promise<number | null>, [string, Where]>().mockResolvedValue(null);
    action = new FindAllExpensesAction({
      findAndCount,
      count,
      sum,
    } as unknown as Repository<Expense>);
  });

  describe('paginación opt-in', () => {
    it('sin limit no pone take ni skip: devuelve TODO el filtro', async () => {
      const rows = Array.from({ length: 73 }, (_, i) => row(i + 1, 1000));
      findAndCount.mockResolvedValue([rows, 73]);

      const result = await run({ date_from: '2026-11-01', date_to: '2026-12-01' });

      const opts = listOpts();
      expect(opts).not.toHaveProperty('take');
      expect(opts).not.toHaveProperty('skip');
      expect(result.expenses).toHaveLength(73);
      expect(result.total).toBe(73);
      expect(result.limit).toBe(73);
      expect(result.offset).toBe(0);
    });

    it('sin limit ignora un offset suelto (no se salta filas)', async () => {
      await run({ offset: 30 });

      const opts = listOpts();
      expect(opts).not.toHaveProperty('skip');
      expect(opts).not.toHaveProperty('take');
    });

    it('con limit pagina con take/skip y reporta la página aplicada', async () => {
      findAndCount.mockResolvedValue([[row(1, 10)], 120]);

      const result = await run({ limit: 20, offset: 40 });

      expect(listOpts()).toMatchObject({ take: 20, skip: 40 });
      expect(result.limit).toBe(20);
      expect(result.offset).toBe(40);
      expect(result.total).toBe(120);
    });

    it('con limit y sin offset arranca en 0', async () => {
      await run({ limit: 5 });

      expect(listOpts()).toMatchObject({ take: 5, skip: 0 });
    });

    it('ordena del más reciente al más antiguo con desempate por id', async () => {
      await run();

      expect(listOpts().order).toEqual({ expense_date: 'DESC', id: 'DESC' });
    });
  });

  describe('totales del filtro completo', () => {
    it('totalAmount y activeCount vienen de los agregados, no de la página', async () => {
      // La página trae 2 filas, pero el filtro completo suma 80 gastos.
      findAndCount.mockResolvedValue([[row(1, 100), row(2, 200)], 80]);
      count.mockResolvedValue(78);
      sum.mockResolvedValue(10_671_250);

      const result = await run({ limit: 2 });

      expect(result.totalAmount).toBe(10_671_250);
      expect(result.activeCount).toBe(78);
    });

    it('los agregados solo cuentan gastos NO anulados', async () => {
      await run({ includeArchived: 'true' });

      expect(countWhere()).toMatchObject({ is_archived: false });
      expect(sum).toHaveBeenCalledWith('amount', expect.objectContaining({ is_archived: false }));
    });

    it('con includeArchived=true el listado NO filtra anulados pero los totales sí', async () => {
      await run({ includeArchived: 'true' });

      expect(listWhere()).not.toHaveProperty('is_archived');
      expect(countWhere().is_archived).toBe(false);
    });

    it('los agregados usan el mismo filtro que el listado (company, fijos, fechas, búsqueda, fuente)', async () => {
      await run({
        date_from: '2026-11-01',
        date_to: '2026-12-01',
        search: 'anita',
        category: 'nomina',
        source_type: 'cash_register',
        source_id: 3,
      });

      expect(listWhere()).toMatchObject({ company_id: '7', is_fixed: false, is_archived: false });
      expect(countWhere()).toEqual(listWhere());
      expect(sumWhere()).toEqual(listWhere());
    });

    it('sin gastos: SUM null → totalAmount 0 y activeCount 0', async () => {
      const result = await run();

      expect(result.totalAmount).toBe(0);
      expect(result.activeCount).toBe(0);
      expect(result.expenses).toEqual([]);
    });

    it('normaliza el SUM a 2 decimales (sin ruido de coma flotante)', async () => {
      sum.mockResolvedValue(0.1 + 0.2);

      const result = await run();

      expect(result.totalAmount).toBe(0.3);
    });
  });

  describe('filtros', () => {
    it('siempre filtra por la company y excluye los gastos fijos', async () => {
      await run();

      expect(listWhere()).toMatchObject({
        company_id: '7',
        is_fixed: false,
        is_archived: false,
      });
    });

    it('el rango de fechas se interpreta en hora Colombia (día completo inclusivo)', async () => {
      await run({ date_from: '2026-11-01', date_to: '2026-12-01' });

      const between = listWhere().expense_date as { value: [Date, Date] };
      const [from, to] = between.value;
      // 00:00 Bogotá = 05:00 UTC; 23:59:59.999 Bogotá = 04:59:59.999 UTC del día siguiente.
      expect(from.toISOString()).toBe('2026-11-01T05:00:00.000Z');
      expect(to.toISOString()).toBe('2026-12-02T04:59:59.999Z');
    });
  });
});

import { NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { SuperadminClearInventoryQueryDto } from '../../dto/superadmin-tenant-inventory.dto';
import { ClearTenantInventoryAction } from '../clear-tenant-inventory.action';

type ProductRow = {
  id: string;
  protected: boolean;
  is_archived: boolean;
  root_id?: string;
  image?: string;
};

/** Manager mock: responde según el SQL que recibe. */
function buildAction(rows: ProductRow[], options: { failOn?: string; company?: boolean } = {}) {
  const deletable = rows.filter((r) => !r.protected);
  const events: string[] = [];

  const answer = (sql: string): unknown => {
    if (sql.includes('FOR UPDATE')) {
      return rows.map((r) => ({ id: r.id, root_id: r.root_id ?? r.id }));
    }
    if (sql.includes('JOIN protection')) {
      return rows;
    }
    if (sql.startsWith('UPDATE products')) {
      return [[], rows.length - deletable.length];
    }
    if (sql.includes('SELECT image')) {
      return deletable.filter((r) => r.image).map((r) => ({ image: r.image }));
    }
    if (sql.includes('DELETE FROM products')) {
      return [{ count: String(deletable.length) }];
    }
    if (sql.includes('count(*) AS remaining')) {
      return [{ remaining: '7' }];
    }
    return [];
  };

  const query = jest.fn((sql: string, _params?: unknown[]): Promise<unknown> => {
    if (options.failOn && sql.includes(options.failOn)) {
      return Promise.reject(new Error('boom'));
    }
    return Promise.resolve(answer(sql));
  });
  const manager = {
    query,
    getRepository: () => ({
      findOne: (): Promise<unknown> =>
        Promise.resolve(options.company === false ? null : { id: '9' }),
    }),
  };
  const dataSource = {
    transaction: async (cb: (m: unknown) => Promise<unknown>) => {
      const value = await cb(manager);
      events.push('commit');
      return value;
    },
  };
  const images = {
    removeImages: jest.fn((_names: string[], _companyId: number) => {
      events.push('gcs');
      return Promise.resolve(0);
    }),
    markArchivedForPurge: jest.fn(() => Promise.resolve()),
  };
  const sqls = (): string[] => query.mock.calls.map(([sql]) => sql.replace(/\s+/g, ' ').trim());
  const callWith = (fragment: string) =>
    query.mock.calls.find(([sql]) => sql.replace(/\s+/g, ' ').includes(fragment));

  return {
    action: new ClearTenantInventoryAction(dataSource as never, images as never),
    images,
    events,
    query,
    sqls,
    callWith,
  };
}

const row = (id: string, extra: Partial<ProductRow> = {}): ProductRow => ({
  id,
  protected: false,
  is_archived: false,
  ...extra,
});

describe('ClearTenantInventoryAction (por lotes)', () => {
  it('borra los productos sin historial y archiva los protegidos', async () => {
    const h = buildAction([row('1'), row('2'), row('3', { protected: true })]);

    await expect(h.action.execute(9)).resolves.toEqual({
      deleted: 2,
      archived: 1,
      remaining: 7,
      next_cursor: null,
    });
  });

  it('pide el lote desde el cursor y con el tamaño indicado', async () => {
    const h = buildAction([row('50')]);

    await h.action.execute(9, { after_id: 40, limit: 100 });

    expect(h.callWith('FOR UPDATE')?.[1]).toEqual([9, 40, 100]);
  });

  it('sin parámetros arranca en 0 con lotes de 250', async () => {
    const h = buildAction([]);

    await h.action.execute(9);

    expect(h.callWith('FOR UPDATE')?.[1]).toEqual([9, 0, 250]);
  });

  it('lote lleno: devuelve como cursor la mayor raíz (cuenta árboles, no filas)', async () => {
    const h = buildAction([row('10'), row('99', { root_id: '10' }), row('20')]);

    const result = await h.action.execute(9, { limit: 2 });

    expect(result.next_cursor).toBe(20);
  });

  it('lote incompleto: no hay siguiente', async () => {
    const h = buildAction([row('10')]);

    await expect(h.action.execute(9, { limit: 2 })).resolves.toMatchObject({ next_cursor: null });
  });

  it('lote vacío: no clasifica, no borra ni archiva', async () => {
    const h = buildAction([]);

    const result = await h.action.execute(9);

    expect(result).toEqual({ deleted: 0, archived: 0, remaining: 7, next_cursor: null });
    expect(h.sqls().some((s) => /JOIN protection|DELETE|UPDATE products/.test(s))).toBe(false);
  });

  it('no vuelve a archivar los ya archivados', async () => {
    const h = buildAction([
      row('1', { protected: true, is_archived: true }),
      row('2', { protected: true }),
    ]);

    await h.action.execute(9);

    expect(h.callWith('UPDATE products')?.[1]).toEqual([['2']]);
  });

  it('borra también los archivados sin historial', async () => {
    const h = buildAction([row('1', { is_archived: true }), row('2')]);

    await h.action.execute(9);

    expect(h.callWith('DELETE FROM products')?.[1]).toEqual([['1', '2']]);
  });

  it('todo protegido: no ejecuta borrados', async () => {
    const h = buildAction([row('1', { protected: true })]);

    await h.action.execute(9);

    expect(h.sqls().some((s) => s.includes('DELETE'))).toBe(false);
  });

  it('archiva sacando el producto del POS', async () => {
    const h = buildAction([row('1', { protected: true })]);

    await h.action.execute(9);

    const update = h.sqls().find((s) => s.startsWith('UPDATE products'));
    expect(update).toContain('is_archived = true');
    expect(update).toContain('show_in_pos = false');
  });

  it('borra lo que apunta con FK y luego los productos en una sola sentencia', async () => {
    const h = buildAction([row('1'), row('2')]);

    await h.action.execute(9);

    const deletes = h.sqls().filter((s) => s.includes('DELETE FROM'));
    expect(deletes.map((s) => /DELETE FROM (\w+)/.exec(s)?.[1])).toEqual([
      'product_cost_history',
      'product_price_history',
      'combo_components',
      'products',
    ]);
  });

  it('pone lock_timeout antes de bloquear filas', async () => {
    const h = buildAction([row('1')]);

    await h.action.execute(9);

    expect(h.sqls()[0]).toContain('SET LOCAL lock_timeout');
  });

  it('borra del bucket solo después del commit y solo lo de los borrados', async () => {
    const h = buildAction([
      row('1', { image: 'inventory_items/9/a.jpg' }),
      row('2', { protected: true, image: 'inventory_items/9/b.jpg' }),
    ]);

    await h.action.execute(9);

    expect(h.images.removeImages).toHaveBeenCalledWith(['inventory_items/9/a.jpg'], 9);
    expect(h.images.markArchivedForPurge).toHaveBeenCalledWith(expect.anything(), 9, [2]);
    expect(h.events).toEqual(['commit', 'gcs']);
  });

  it('si la BD falla, no toca el bucket', async () => {
    const h = buildAction([row('1', { image: 'inventory_items/9/a.jpg' })], {
      failOn: 'DELETE FROM products',
    });

    await expect(h.action.execute(9)).rejects.toThrow('boom');
    expect(h.images.removeImages).not.toHaveBeenCalled();
  });

  it('404 si la company no existe', async () => {
    const h = buildAction([], { company: false });

    await expect(h.action.execute(404)).rejects.toBeInstanceOf(NotFoundException);
    expect(h.query).not.toHaveBeenCalled();
  });
});

describe('SuperadminClearInventoryQueryDto', () => {
  const errors = (query: object) =>
    validateSync(plainToInstance(SuperadminClearInventoryQueryDto, query)).map((e) => e.property);

  it.each([{}, { after_id: '0', limit: '1' }, { after_id: '812', limit: '500' }])(
    'acepta %j',
    (query) => expect(errors(query)).toEqual([]),
  );

  it.each([
    [{ limit: '0' }, 'limit'],
    [{ limit: '501' }, 'limit'],
    [{ limit: '1.5' }, 'limit'],
    [{ after_id: '-1' }, 'after_id'],
    [{ after_id: 'abc' }, 'after_id'],
  ])('rechaza %j', (query, property) => expect(errors(query)).toEqual([property]));
});

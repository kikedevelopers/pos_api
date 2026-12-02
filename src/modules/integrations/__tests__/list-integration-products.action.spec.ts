import type { DataSource } from 'typeorm';

import type { ProductImagesService } from '@/modules/product-images/product-images.service';
import type { ComboComponentView } from '@/modules/products/internal/combo-components.helper';

import {
  assembleIntegrationProductsPage,
  buildIntegrationProductsSql,
  ListIntegrationProductsAction,
  type RawIntegrationProductRow,
} from '../actions/list-integration-products.action';

const CREATED = new Date('2026-11-10T12:00:00.000Z');

function row(over: Partial<RawIntegrationProductRow> = {}): RawIntegrationProductRow {
  return {
    id: '10',
    parent_id: null,
    name: 'Coca-Cola caja x12',
    description: 'Bebida',
    product_type: 'SIMPLE',
    sku_code: 'SKU-1',
    bar_code: '770',
    stock: '120',
    show_in_pos: true,
    image_path: 'inventory_items/42/10-a.webp',
    created_at: CREATED,
    packaging_id: '5',
    packaging_name: 'Caja x 12',
    packaging_value: '12',
    category_id: '3',
    category_name: 'Bebidas',
    tax_code: '01',
    tax_name: 'IVA 19%',
    tax_rate: '19.00',
    prices: [
      {
        id: '41',
        name: 'Detal',
        sale_price: '54000.00',
        iva_percentage: '19.0000',
        taxable_base: '45378.15',
        tax_amount: '8621.85',
      },
    ],
    has_more: false,
    ...over,
  };
}

const URLS = new Map([
  ['inventory_items/42/10-a.webp', 'https://img/signed-10'],
  ['inventory_items/42/11-b.webp', 'https://img/signed-11'],
]);

describe('assembleIntegrationProductsPage', () => {
  it('anida las presentaciones dentro de su base (no salen sueltas)', () => {
    const page = assembleIntegrationProductsPage(
      [
        row(),
        row({ id: '11', parent_id: '10', name: 'Unidad', packaging_value: '1', stock: '0' }),
        row({ id: '12', parent_id: '10', name: 'Six pack', packaging_value: '6', stock: '0' }),
        row({ id: '20', name: 'Otro base', packaging_id: null, packaging_value: null }),
      ],
      new Map(),
      URLS,
    );
    expect(page.data.map((p) => p.id)).toEqual([10, 20]);
    expect(page.data[0].presentations.map((p) => p.id)).toEqual([11, 12]);
    expect(page.data[1].presentations).toEqual([]);
  });

  it('stock: base en SU empaque; presentación = stock del base / su empaque', () => {
    const page = assembleIntegrationProductsPage(
      [
        row({ stock: '120', packaging_value: '12' }),
        row({ id: '11', parent_id: '10', packaging_value: '1', stock: '999' }),
        row({ id: '12', parent_id: '10', packaging_value: '6', stock: '999' }),
      ],
      new Map(),
      URLS,
    );
    expect(page.data[0].stock).toBe(10);
    expect(page.data[0].presentations.map((p) => p.stock)).toEqual([120, 20]);
  });

  it('base sin empaque: stock crudo', () => {
    const page = assembleIntegrationProductsPage(
      [row({ stock: '7.5', packaging_id: null, packaging_value: null })],
      new Map(),
      URLS,
    );
    expect(page.data[0].stock).toBe(7.5);
    expect(page.data[0].packaging).toBeNull();
  });

  it('COMBO: stock armable desde la receta y receta sin costos', () => {
    const recipe: ComboComponentView[] = [
      {
        component_product_id: 1,
        name: 'Pan',
        quantity: 2,
        cost: 999,
        packaging: null,
        component_stock: 9,
      },
      {
        component_product_id: 2,
        name: 'Queso',
        quantity: 1,
        cost: 888,
        packaging: null,
        component_stock: 3,
      },
    ];
    const page = assembleIntegrationProductsPage(
      [row({ id: '30', product_type: 'COMBO', packaging_id: null, packaging_value: null })],
      new Map([[30, recipe]]),
      URLS,
    );
    const combo = page.data[0];
    expect(combo.product_type).toBe('COMBO');
    expect(combo.stock).toBe(3);
    expect(combo.components).toEqual([
      { product_id: 1, name: 'Pan', quantity: 2 },
      { product_id: 2, name: 'Queso', quantity: 1 },
    ]);
    expect(JSON.stringify(combo.components)).not.toContain('cost');
  });

  it('un producto SIMPLE no trae `components`', () => {
    const page = assembleIntegrationProductsPage([row()], new Map(), URLS);
    expect('components' in page.data[0]).toBe(false);
  });

  it('números como number, fecha ISO, URL firmada; sin imagen → null', () => {
    const page = assembleIntegrationProductsPage(
      [row(), row({ id: '11', parent_id: '10', image_path: 'inventory_items/42/no-firmada.webp' })],
      new Map(),
      URLS,
    );
    const base = page.data[0];
    expect(base.prices).toEqual([
      {
        id: 41,
        name: 'Detal',
        sale_price: 54000,
        iva_percentage: 19,
        taxable_base: 45378.15,
        tax_amount: 8621.85,
      },
    ]);
    expect(base.tax_rate).toEqual({ code: '01', name: 'IVA 19%', rate: 19 });
    expect(base.category).toEqual({ id: 3, name: 'Bebidas' });
    expect(base.packaging).toEqual({ id: 5, name: 'Caja x 12', value: 12 });
    expect(base.created_at).toBe('2026-11-10T12:00:00.000Z');
    expect(base.image_url).toBe('https://img/signed-10');
    expect(base.presentations[0].image_url).toBeNull();
  });

  it('created_at en string también se normaliza a ISO', () => {
    const page = assembleIntegrationProductsPage(
      [row({ created_at: '2026-11-10 07:00:00-05' })],
      new Map(),
      URLS,
    );
    expect(page.data[0].created_at).toBe('2026-11-10T12:00:00.000Z');
  });

  it('LISTA BLANCA: jamás expone costo, ganancia, margen, updated_at, ids de company ni rutas internas', () => {
    const page = assembleIntegrationProductsPage(
      [
        {
          ...row(),
          // Columnas que NO deben filtrarse aunque llegaran en la fila.
          cost: '30000',
          profit: '24000',
          margin: '0.44',
          updated_at: new Date(),
          company_id: '42',
          created_by: 'Juan',
          hash: 'abc',
        } as unknown as RawIntegrationProductRow,
        {
          ...row({ id: '11', parent_id: '10' }),
          cost: '1',
          prices: [
            {
              id: 1,
              name: 'x',
              sale_price: 1,
              iva_percentage: 0,
              taxable_base: 1,
              tax_amount: 0,
              profit: 5,
              margin: 1,
            },
          ],
        } as unknown as RawIntegrationProductRow,
      ],
      new Map(),
      URLS,
    );
    const json = JSON.stringify(page);
    for (const forbidden of [
      'cost',
      'profit',
      'margin',
      'updated_at',
      'company_id',
      'created_by',
      'hash',
      'image_path',
      'inventory_items/',
      'has_more":true',
    ]) {
      expect(json).not.toContain(forbidden);
    }
    expect(Object.keys(page.data[0]).sort()).toEqual(
      [
        'bar_code',
        'category',
        'created_at',
        'description',
        'id',
        'image_url',
        'name',
        'packaging',
        'presentations',
        'prices',
        'product_type',
        'show_in_pos',
        'sku_code',
        'stock',
        'tax_rate',
      ].sort(),
    );
    expect(Object.keys(page.data[0].prices[0]).sort()).toEqual(
      ['iva_percentage', 'id', 'name', 'sale_price', 'tax_amount', 'taxable_base'].sort(),
    );
  });

  it('presentación huérfana (base fuera de la página) se descarta, no sale suelta', () => {
    const page = assembleIntegrationProductsPage(
      [row({ id: '99', parent_id: '1234' })],
      new Map(),
      URLS,
    );
    expect(page.data).toEqual([]);
  });

  it('paginación: has_more + cursor = id del último base', () => {
    const page = assembleIntegrationProductsPage(
      [
        row({ id: '10', has_more: true }),
        row({ id: '11', parent_id: '10', has_more: true }),
        row({ id: '15', has_more: true }),
      ],
      new Map(),
      URLS,
    );
    expect(page.has_more).toBe(true);
    expect(page.next_starting_after).toBe(15);
  });

  it('última página: sin cursor', () => {
    const page = assembleIntegrationProductsPage([row()], new Map(), URLS);
    expect(page).toMatchObject({ has_more: false, next_starting_after: null });
  });

  it('página vacía', () => {
    expect(assembleIntegrationProductsPage([], new Map(), URLS)).toEqual({
      data: [],
      has_more: false,
      next_starting_after: null,
    });
  });
});

describe('buildIntegrationProductsSql', () => {
  it('parametriza negocio, cursor y límite (nada interpolado)', () => {
    const { sql, params } = buildIntegrationProductsSql(42, 100, 500);
    expect(params).toEqual(['42', '500', 100]);
    expect(sql).not.toContain('42');
    expect(sql).not.toContain('500');
  });

  it('filtra por negocio en las bases Y en las presentaciones, y excluye archivados', () => {
    const { sql } = buildIntegrationProductsSql(42, 100, 0);
    expect(sql.match(/company_id = \$1/g)).toHaveLength(2);
    expect(sql.match(/is_archived = false/g)).toHaveLength(2);
    expect(sql).toContain('b.parent_id IS NULL');
    expect(sql).toContain('b.id > $2');
    expect(sql).toContain('LIMIT $3 + 1');
  });

  it('no lee columnas sensibles', () => {
    const { sql } = buildIntegrationProductsSql(42, 100, 0);
    expect(sql).not.toMatch(/\bcost\b|\bprofit\b|\bmargin\b|updated_at|created_by/);
  });
});

describe('ListIntegrationProductsAction', () => {
  function makeAction(rows: RawIntegrationProductRow[]) {
    const managerQuery = jest
      .fn()
      .mockImplementation((sql: string) =>
        Promise.resolve(sql.startsWith('SET LOCAL') ? [] : rows),
      );
    const comboQuery = jest.fn().mockResolvedValue([]);
    const dataSource = {
      transaction: jest.fn((cb: (m: unknown) => unknown) =>
        Promise.resolve(cb({ query: managerQuery })),
      ),
      manager: { query: comboQuery, find: jest.fn().mockResolvedValue([]) },
    } as unknown as DataSource;
    const resolveUrls = jest.fn().mockResolvedValue(URLS);
    const action = new ListIntegrationProductsAction(dataSource, {
      resolveUrls,
    } as unknown as ProductImagesService);
    return { action, managerQuery, resolveUrls, dataSource };
  }

  it('apaga JIT, usa el negocio recibido y firma las imágenes en UN lote', async () => {
    const { action, managerQuery, resolveUrls } = makeAction([row()]);
    const page = await action.execute(42, {});
    expect(managerQuery).toHaveBeenNthCalledWith(1, 'SET LOCAL jit = off');
    expect((managerQuery.mock.calls[1] as unknown[])[1]).toEqual(['42', '0', 100]);
    expect(resolveUrls).toHaveBeenCalledTimes(1);
    expect(resolveUrls).toHaveBeenCalledWith(['inventory_items/42/10-a.webp'], 42);
    expect(page.data).toHaveLength(1);
  });

  it('acota el límite a [1, 200] y respeta el cursor', async () => {
    const { action, managerQuery } = makeAction([]);
    await action.execute(42, { limit: 5000, starting_after: 77 });
    expect((managerQuery.mock.calls[1] as unknown[])[1]).toEqual(['42', '77', 200]);
    await action.execute(42, { limit: 0 });
    expect((managerQuery.mock.calls[3] as unknown[])[1]).toEqual(['42', '0', 1]);
  });
});

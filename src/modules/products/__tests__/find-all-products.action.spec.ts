import { type DataSource, getMetadataArgsStorage } from 'typeorm';

import { toProductResponseDto } from '../dto/product-response.dto';
import {
  buildFindAllProductsSql,
  FindAllProductsAction,
  sortParentsThenChildren,
} from '../actions/find-all-products.action';
import { Product, ProductType } from '../entities/product.entity';

/**
 * Garantiza la EQUIVALENCIA byte-a-byte tras migrar el fetch a SQL crudo:
 *
 *   1. El objeto plano producido por el fetch contiene TODOS los campos que
 *      `toProductResponseDto` y `sortParentsThenChildren` consumen.
 *   2. El controller usa `id` (clave de Map) y `parent_id` (lookup) — deben
 *      ser del mismo tipo (`string`).
 *   3. `created_at`/`updated_at` deben ser `Date` (el mapper hace
 *      `.toISOString()`; el sort hace `.getTime()`).
 */

/** Fila cruda tal como la devuelve el driver `pg` (numeric/bigint → string). */
function rawRow(over: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: '10',
    name: 'Coca-Cola 2L',
    description: 'Bebida',
    product_type: ProductType.SIMPLE,
    parent_id: null,
    sku_code: 'SKU-1',
    bar_code: '7591001234567',
    packaging_id: '5',
    category_id: '3',
    tax_rate_id: null,
    cost: '2.50',
    stock: '10.0000',
    is_purchasable: false,
    image: null,
    show_in_pos: true,
    catalog_visible: true,
    catalog_out_of_stock: false,
    is_archived: false,
    created_by: 'Kike',
    updated_by: null,
    created_at: new Date('2026-05-12T14:30:00.000Z'),
    updated_at: new Date('2026-05-12T15:30:00.000Z'),
    packaging__id: '5',
    packaging__name: 'Caja x 12',
    packaging__value: '12.0000',
    packaging__is_auto: false,
    category__id: '3',
    category__name: 'Bebidas',
    prices: [
      {
        id: 100,
        name: 'Detal',
        sale_price: 10.5,
        profit: 8,
        margin: 76.1905,
        iva_percentage: 0,
        taxable_base: 10.5,
        tax_amount: 0,
      },
    ],
    ...over,
  };
}

/** Doble del DataSource: la consulta corre en una transacción (SET LOCAL jit). */
function makeDataSource(rows: Record<string, unknown>[]): {
  dataSource: DataSource;
  transaction: jest.Mock;
  calls: Array<{ sql: string; params?: unknown[] }>;
} {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const manager = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return Promise.resolve(/SET LOCAL/.test(sql) ? [] : rows);
    }),
  };
  const transaction = jest.fn((work: (m: typeof manager) => Promise<unknown>) => work(manager));
  const dataSource = { transaction, manager } as unknown as DataSource;
  return { dataSource, transaction, calls };
}

function makeAction(rows: Record<string, unknown>[]): FindAllProductsAction {
  return new FindAllProductsAction(makeDataSource(rows).dataSource);
}

describe('FindAllProductsAction (SQL crudo)', () => {
  it.each([
    [true, true],
    [false, false],
    [null, false],
  ])('use_parent_image %j de la BD llega como %j al cliente', async (stored, expected) => {
    const action = makeAction([rawRow({ parent_id: '1', use_parent_image: stored })]);
    const [product] = await action.execute(42, {});
    expect(toProductResponseDto(product, null).use_parent_image).toBe(expected);
  });

  // La consulta es manual: una columna nueva que no se agregue aquí llega al
  // cliente con su valor por defecto y, al guardar, pisa el dato real.
  it('selecciona todas las columnas de la entidad', () => {
    const not_exposed = ['hash', 'image_purge_at', 'created_by_id', 'updated_by_id'];
    const columns = getMetadataArgsStorage()
      .columns.filter((column) => column.target === Product)
      .map((column) => column.propertyName)
      .filter((name) => !not_exposed.includes(name));
    const { sql } = buildFindAllProductsSql(42, {});

    expect(columns).toContain('use_parent_image');
    expect(columns.filter((name) => !new RegExp(`\\bp\\.${name}\\b`).test(sql))).toEqual([]);
  });

  it('produce objetos planos con TODOS los campos que toProductResponseDto consume', async () => {
    const action = makeAction([rawRow()]);
    const [product] = await action.execute(42, {});

    // El mapper del controller no debe romper ni perder campos.
    const dto = toProductResponseDto(product, null);

    expect(dto).toEqual({
      id: 10,
      name: 'Coca-Cola 2L',
      bar_code: '7591001234567',
      sku_code: 'SKU-1',
      description: 'Bebida',
      cost: 2.5,
      stock: 10,
      stock_display: 0.8333, // computeStockDisplay redondea a 4 decimales (Big.roundHalfUp).
      product_type: ProductType.SIMPLE,
      parent_id: null,
      packaging_id: 5,
      category_id: 3,
      tax_rate_id: null,
      image: null,
      // La URL firmada la puebla el controller en lote (attachImageUrls); el
      // mapper la deja en null a propósito para no firmar una por producto.
      image_url: null,
      // Vínculo de imagen presentación→base: false salvo presentaciones vinculadas.
      use_parent_image: false,
      show_in_pos: true,
      catalog_visible: true,
      catalog_out_of_stock: false,
      is_purchasable: false,
      is_archived: false,
      archived: false,
      created_by: 'Kike',
      updated_by: null,
      created_at: '2026-05-12T14:30:00.000Z',
      updated_at: '2026-05-12T15:30:00.000Z',
      packaging: { id: 5, name: 'Caja x 12', value: 12, is_auto: false },
      category: { id: 3, name: 'Bebidas' },
      prices: [
        {
          id: 100,
          name: 'Detal',
          sale_price: 10.5,
          profit: 8,
          margin: 76.1905,
          iva_percentage: 0,
          taxable_base: 10.5,
          tax_amount: 0,
        },
      ],
      // El fixture no trae last_purchase_date → null (el front cae a created_at).
      last_purchase_date: null,
      // FASE 2 (COMPARTIR): el fixture no trae company_id → owner = company activa
      // (42), producto propio → is_shared false.
      is_shared: false,
      owner_company_id: 42,
      // SUCURSALES (CLONAR): fixture sin cloned_from_company_id → no es copia.
      is_clone: false,
      // COMBOS: solo un producto COMBO trae receta; un SIMPLE va siempre null.
      components: null,
    });
  });

  it('last_purchase_date: Date del SQL → ISO en el DTO; ausente → null', async () => {
    // Con última compra recibida (el driver devuelve Date).
    const withPurchase = makeAction([
      rawRow({ last_purchase_date: new Date('2026-07-20T14:30:00.000Z') }),
    ]);
    const [p1] = await withPurchase.execute(42, {});
    expect(toProductResponseDto(p1, null).last_purchase_date).toBe('2026-07-20T14:30:00.000Z');

    // Sin compras recibidas (subquery → null).
    const noPurchase = makeAction([rawRow({ last_purchase_date: null })]);
    const [p2] = await noPurchase.execute(42, {});
    expect(toProductResponseDto(p2, null).last_purchase_date).toBeNull();
  });

  it('packaging/category null cuando no hay join; prices vacío con COALESCE', async () => {
    const action = makeAction([
      rawRow({
        packaging__id: null,
        packaging__name: null,
        packaging__value: null,
        category__id: null,
        category__name: null,
        packaging_id: null,
        category_id: null,
        prices: [],
      }),
    ]);
    const [product] = await action.execute(42, {});
    const dto = toProductResponseDto(product, null);
    expect(dto.packaging).toBeNull();
    expect(dto.category).toBeNull();
    expect(dto.prices).toEqual([]);
  });

  it('id y parent_id quedan como string (compatibles con el Map del controller)', async () => {
    const action = makeAction([rawRow({ id: '10', parent_id: null })]);
    const [product] = await action.execute(42, {});
    expect(typeof product.id).toBe('string');
    expect(product.parent_id).toBeNull();

    const action2 = makeAction([rawRow({ id: '11', parent_id: '10' })]);
    const [child] = await action2.execute(42, {});
    expect(typeof child.parent_id).toBe('string');
    expect(child.parent_id).toBe('10');
  });

  it('created_at/updated_at son Date (soportan .getTime() y .toISOString())', async () => {
    const action = makeAction([rawRow()]);
    const [product] = await action.execute(42, {});
    expect(product.created_at).toBeInstanceOf(Date);
    expect(product.updated_at).toBeInstanceOf(Date);
    expect(() => product.created_at.getTime()).not.toThrow();
  });

  it('normaliza created_at cuando el driver devuelve string', async () => {
    const action = makeAction([rawRow({ created_at: '2026-05-12T14:30:00.000Z' })]);
    const [product] = await action.execute(42, {});
    expect(product.created_at).toBeInstanceOf(Date);
    expect(product.created_at.toISOString()).toBe('2026-05-12T14:30:00.000Z');
  });
});

describe('sortParentsThenChildren (intacta)', () => {
  function p(id: string, parentId: string | null, createdAt: string): Product {
    return {
      id,
      parent_id: parentId,
      created_at: new Date(createdAt),
    } as unknown as Product;
  }

  it('ordena padres por created_at DESC, cada uno seguido de sus hijos DESC', () => {
    const products = [
      p('1', null, '2026-01-01T00:00:00.000Z'),
      p('2', null, '2026-03-01T00:00:00.000Z'),
      p('3', '1', '2026-01-05T00:00:00.000Z'),
      p('4', '1', '2026-01-10T00:00:00.000Z'),
    ];
    const sorted = sortParentsThenChildren(products).map((x) => x.id);
    // Padre 2 (más nuevo), luego padre 1 + hijos (4 más nuevo, luego 3).
    expect(sorted).toEqual(['2', '1', '4', '3']);
  });

  it('conserva hijos huérfanos al final', () => {
    const products = [
      p('1', null, '2026-01-01T00:00:00.000Z'),
      p('9', '99', '2026-01-05T00:00:00.000Z'),
    ];
    const sorted = sortParentsThenChildren(products).map((x) => x.id);
    expect(sorted).toEqual(['1', '9']);
  });
});

describe('FindAllProductsAction · consulta optimizada', () => {
  it('apaga el JIT en la MISMA transacción y antes de la consulta', async () => {
    const { dataSource, transaction, calls } = makeDataSource([]);
    await new FindAllProductsAction(dataSource).execute(42, {});

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(calls[0].sql).toBe('SET LOCAL jit = off');
    expect(calls[1].sql).toMatch(/FROM products p/);
  });

  it('prefiltra por companies candidatas y mantiene el predicado de acceso como gate', () => {
    const { sql, params } = buildFindAllProductsSql(42, {});
    expect(sql).toMatch(/p\.company_id IN \(SELECT company_id FROM candidate_companies\)/);
    expect(sql).toMatch(/inventory_shares/);
    // La company activa en todos los placeholders del predicado (como antes).
    expect(params).toEqual(['42', '42', '42', '42', '42']);
  });

  it('la última compra sale de UNA agregación, no de una subconsulta por producto', () => {
    const { sql } = buildFindAllProductsSql(42, {});
    expect(sql).toMatch(/last_purchases AS \(/);
    expect(sql).toMatch(
      /LEFT JOIN last_purchases lp ON lp\.product_id = p\.id AND lp\.company_id = p\.company_id/,
    );
    expect(sql).not.toMatch(/SELECT MAX\(pur\.received_at\)\s+FROM purchase_lines/);
  });

  it('archivados y búsqueda: mismos filtros y parámetros que antes', () => {
    const plain = buildFindAllProductsSql(42, {});
    expect(plain.sql).toMatch(/p\.is_archived = false/);
    const archived = buildFindAllProductsSql(42, { include_archived: true });
    expect(archived.sql).not.toMatch(/p\.is_archived = false/);
    const search = buildFindAllProductsSql(42, { search: '  FÉCULA ' });
    expect(search.params[5]).toBe('%fécula%');
    expect(search.sql).toMatch(/LOWER\(p\.name\) LIKE \$6/);
  });

  it('orden determinista: created_at DESC con desempate por id', () => {
    expect(buildFindAllProductsSql(42, {}).sql).toMatch(/ORDER BY p\.created_at DESC, p\.id DESC/);
  });
});

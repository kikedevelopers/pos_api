import type { EntityManager } from 'typeorm';

import { ProductType } from '@/modules/products/entities/product.entity';

import { attachPosItemVariants, type PosItem } from '../actions/get-items.action';

/**
 * VARIANTES en GET /pos-data/items: la presentación hereda las del base, el
 * stock se expresa en la MISMA unidad que `PosItem.stock` del item y, sin
 * feature o sin variantes, el item queda idéntico (sin la key).
 */
function item(partial: Partial<PosItem>): PosItem {
  return {
    id: 1,
    name: 'BUSO',
    cost: 1,
    bar_code: '',
    sku_code: '',
    parent_id: null,
    packaging_id: null,
    product_type: ProductType.SIMPLE,
    packaging: null,
    prices: [],
    parent: null,
    stock: 10,
    is_shared: false,
    owner_company_id: 7,
    image: null,
    image_url: null,
    description: null,
    ...partial,
  };
}

function managerWith(flag: string | null, rows: unknown[]) {
  return {
    findOne: jest.fn().mockResolvedValue(flag === null ? null : { value: flag }),
    find: jest.fn().mockResolvedValue(rows),
  };
}

const ROWS = [
  { id: '20', product_id: '1', name: 'Verde', stock: 6, sort_order: 0 },
  { id: '21', product_id: '1', name: 'Negro', stock: 12, sort_order: 1 },
];

describe('attachPosItemVariants', () => {
  it('flag apagado: no consulta variantes y los items quedan idénticos', async () => {
    const manager = managerWith(null, ROWS);
    const items = [item({})];
    const before = JSON.stringify(items);
    await attachPosItemVariants(manager as unknown as EntityManager, items);
    expect(manager.find).not.toHaveBeenCalled();
    expect(JSON.stringify(items)).toBe(before);
  });

  it('base con empaque x6: stock de la variante en paquetes; stock_units crudo', async () => {
    const manager = managerWith('true', ROWS);
    const items = [
      item({ packaging: { id: 3, name: 'X6', value: 6, is_auto: false }, packaging_id: 3 }),
    ];
    await attachPosItemVariants(manager as unknown as EntityManager, items);
    expect(items[0].variants).toEqual([
      { id: 20, name: 'Verde', stock: 1, stock_units: 6 },
      { id: 21, name: 'Negro', stock: 2, stock_units: 12 },
    ]);
  });

  it('presentación (x3) hereda las variantes de su base', async () => {
    const manager = managerWith('true', ROWS);
    const items = [
      item({
        id: 2,
        parent_id: 1,
        packaging: { id: 4, name: 'X3', value: 3, is_auto: false },
        packaging_id: 4,
      }),
    ];
    await attachPosItemVariants(manager as unknown as EntityManager, items);
    expect(items[0].variants).toEqual([
      { id: 20, name: 'Verde', stock: 2, stock_units: 6 },
      { id: 21, name: 'Negro', stock: 4, stock_units: 12 },
    ]);
  });

  it('combo y productos sin variantes no reciben la key', async () => {
    const manager = managerWith('true', []);
    const items = [item({ id: 5 }), item({ id: 6, product_type: ProductType.COMBO })];
    await attachPosItemVariants(manager as unknown as EntityManager, items);
    expect('variants' in items[0]).toBe(false);
    expect('variants' in items[1]).toBe(false);
  });
});

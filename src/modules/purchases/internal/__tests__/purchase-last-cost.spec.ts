import type { EntityManager } from 'typeorm';

import { Product } from '@/modules/products/entities/product.entity';
import { ProductCostHistoryEvent } from '@/modules/product-history/entities/product-cost-history.entity';

import type { PurchaseLine } from '../../entities/purchase-line.entity';
import {
  computePurchaseCostByProduct,
  recalculateProductCosts,
} from '../recalculate-product-costs.helper';

/**
 * REGLA BLINDADA (sin BD): el costo de una compra recibida es el de ESA compra
 * (+ flete). El stock y el costo anteriores NO participan. No volver a meter
 * promedio ponderado. Flujos completos en `test/purchase-receive-cost.e2e-spec.ts`.
 */

function line(productId: number | null, unitQty: number, subtotal: number): PurchaseLine {
  return {
    product_id: productId === null ? null : String(productId),
    unit_qty: unitQty,
    subtotal,
  } as unknown as PurchaseLine;
}

describe('computePurchaseCostByProduct', () => {
  const costs = (lines: PurchaseLine[], freight = 0): [number, number][] =>
    Array.from(computePurchaseCostByProduct(lines, freight), ([id, c]) => [id, c.toNumber()]);

  it('subtotal ÷ unidades', () => {
    expect(costs([line(1, 200, 145000)])).toEqual([[1, 725]]);
  });

  it('suma el flete prorrateado entre todas las unidades de la compra', () => {
    expect(costs([line(1, 100, 1000), line(2, 300, 6000)], 800)).toEqual([
      [1, 12],
      [2, 22],
    ]);
  });

  it('varias líneas del mismo producto se ponderan solo entre ellas', () => {
    expect(costs([line(1, 100, 1000), line(1, 300, 6000)])).toEqual([[1, 17.5]]);
  });

  it.each([
    ['sin unidades', line(1, 0, 5000)],
    ['sin subtotal (bonificación)', line(1, 10, 0)],
    ['sin producto', line(null, 10, 5000)],
  ])('omite líneas %s', (_name, l) => {
    expect(costs([l])).toEqual([]);
  });

  it('sin líneas devuelve vacío', () => {
    expect(costs([], 500)).toEqual([]);
  });
});

describe('recalculateProductCosts', () => {
  function fakeManager(product: { cost: number; stock: number } | null) {
    const update = jest.fn().mockResolvedValue(undefined);
    const qb = {
      setLock: () => qb,
      where: () => qb,
      getOne: () => Promise.resolve(product && { id: '1', packaging_id: null, ...product }),
    };
    const manager = {
      createQueryBuilder: () => qb,
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      insert: jest.fn().mockResolvedValue({ identifiers: [{ id: '9' }] }),
      update,
    } as unknown as EntityManager;
    return { manager, update };
  }

  const options = {
    eventType: ProductCostHistoryEvent.RECEIVE,
    purchaseId: 1,
    companyId: 10,
    transportCost: 0,
    actor: { id: 1, fullName: 'x' },
  };

  it.each([
    ['con stock (caso PUR-450)', { cost: 675, stock: 34 }],
    ['con muchísimo stock', { cost: 675, stock: 1_000_000 }],
    ['sin stock', { cost: 675, stock: 0 }],
    ['con stock negativo', { cost: 675, stock: -38 }],
    ['sin costo previo', { cost: 0, stock: 34 }],
  ])('%s: asigna el costo de la compra', async (_name, product) => {
    const { manager, update } = fakeManager(product);

    await recalculateProductCosts(manager, [line(1, 200, 145000)], options);

    expect(update).toHaveBeenCalledWith(Product, { id: '1', company_id: '10' }, { cost: 725 });
  });

  it('mismo costo: no escribe nada', async () => {
    const { manager, update } = fakeManager({ cost: 725, stock: 34 });

    await recalculateProductCosts(manager, [line(1, 200, 145000)], options);

    expect(update).not.toHaveBeenCalled();
  });

  it('productIds limita qué productos se tocan', async () => {
    const { manager, update } = fakeManager({ cost: 675, stock: 34 });

    await recalculateProductCosts(manager, [line(1, 200, 145000)], {
      ...options,
      productIds: new Set([2]),
    });

    expect(update).not.toHaveBeenCalled();
  });

  it('producto inexistente en la company: se ignora', async () => {
    const { manager, update } = fakeManager(null);

    await recalculateProductCosts(manager, [line(1, 200, 145000)], options);

    expect(update).not.toHaveBeenCalled();
  });
});

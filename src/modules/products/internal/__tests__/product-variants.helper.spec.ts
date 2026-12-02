import type { EntityManager } from 'typeorm';

import { APP_SETTING_KEYS } from '@/modules/app-settings/entities/app-setting.entity';
import { ProductType } from '@/modules/products/entities/product.entity';

import { adjustInventory } from '../adjust-inventory.helper';
import {
  applyVariantsFromForm,
  isProductVariantsEnabled,
  MAX_VARIANTS_PER_PRODUCT,
  resolveLineVariants,
  syncProductVariants,
} from '../product-variants.helper';
import { toVariantId, variantOf } from '../variant-of';

/**
 * Unit tests de los helpers de VARIANTES (validaciones y caminos "no-op"). El
 * comportamiento con BD real (locks, totales, simetría DEDUCT↔RETURN) lo cubre
 * `test/product-variants-flow.e2e-spec.ts`.
 */

const BASE = { id: '10', parent_id: null, product_type: ProductType.SIMPLE };
const ACTOR = { id: 1, fullName: 'Tester' };

function managerWith(opts: {
  flag?: string | null;
  existing?: Array<{ id: string; name: string }>;
}) {
  const qb = {
    setLock: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue(opts.existing ?? []),
  };
  const manager = {
    findOne: jest.fn().mockResolvedValue(opts.flag === undefined ? null : { value: opts.flag }),
    find: jest.fn().mockResolvedValue([]),
    query: jest.fn().mockResolvedValue([]),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    insert: jest.fn().mockResolvedValue({ identifiers: [] }),
    getRepository: jest.fn(() => ({ createQueryBuilder: jest.fn(() => qb) })),
  };
  return { manager, typed: manager as unknown as EntityManager, qb };
}

describe('toVariantId / variantOf', () => {
  it.each([
    [null, null],
    [undefined, null],
    [0, null],
    [-1, null],
    ['abc', null],
    [1.5, null],
    ['12', 12],
    [7, 7],
  ])('toVariantId(%p) → %p', (input, expected) => {
    expect(toVariantId(input as never)).toBe(expected);
  });

  it('variantOf devuelve {} sin variante (la línea del motor queda idéntica)', () => {
    expect(variantOf(null)).toEqual({});
    expect(variantOf(undefined)).toEqual({});
    expect(variantOf('9')).toEqual({ variant_id: 9 });
  });
});

describe('isProductVariantsEnabled', () => {
  it('fila ausente ⇒ false (la feature nace apagada)', async () => {
    const { typed } = managerWith({});
    await expect(isProductVariantsEnabled(typed, 3)).resolves.toBe(false);
  });

  it("solo 'true' la activa", async () => {
    await expect(isProductVariantsEnabled(managerWith({ flag: 'true' }).typed, 3)).resolves.toBe(
      true,
    );
    await expect(isProductVariantsEnabled(managerWith({ flag: 'false' }).typed, 3)).resolves.toBe(
      false,
    );
  });

  it('filtra por company_id + key enable_product_variants', async () => {
    const { manager, typed } = managerWith({});
    await isProductVariantsEnabled(typed, 77);
    expect(manager.findOne).toHaveBeenCalledWith(expect.anything(), {
      where: { company_id: '77', key: APP_SETTING_KEYS.ENABLE_PRODUCT_VARIANTS },
    });
  });
});

describe('syncProductVariants — validaciones', () => {
  const run = (inputs: Array<{ id?: number; name: string; stock: number }>, product = BASE) =>
    syncProductVariants(managerWith({}).typed, { companyId: 1, product, inputs, actor: ACTOR });

  it('rechaza variantes en una PRESENTACIÓN', async () => {
    await expect(
      run([{ name: 'Verde', stock: 1 }], { ...BASE, parent_id: '5' as never }),
    ).rejects.toMatchObject({ response: { payload: { code: 'VARIANTS_ONLY_FOR_BASE' } } });
  });

  it('rechaza variantes en un COMBO', async () => {
    await expect(
      run([{ name: 'Verde', stock: 1 }], { ...BASE, product_type: ProductType.COMBO }),
    ).rejects.toMatchObject({ response: { payload: { code: 'VARIANTS_ONLY_FOR_BASE' } } });
  });

  it('rechaza nombre vacío', async () => {
    await expect(run([{ name: '   ', stock: 1 }])).rejects.toThrow('nombre');
  });

  it('rechaza stock negativo o no numérico', async () => {
    await expect(run([{ name: 'Verde', stock: -1 }])).rejects.toThrow('0 o mayor');
    await expect(run([{ name: 'Verde', stock: Number.NaN }])).rejects.toThrow('0 o mayor');
  });

  it('rechaza nombres repetidos sin importar mayúsculas ni espacios', async () => {
    await expect(
      run([
        { name: 'Verde', stock: 1 },
        { name: ' verde ', stock: 2 },
      ]),
    ).rejects.toMatchObject({ response: { payload: { code: 'VARIANT_NAME_DUPLICATED' } } });
  });

  it(`rechaza más de ${MAX_VARIANTS_PER_PRODUCT} variantes`, async () => {
    const many = Array.from({ length: MAX_VARIANTS_PER_PRODUCT + 1 }, (_, i) => ({
      name: `V${i}`,
      stock: 0,
    }));
    await expect(run(many)).rejects.toThrow('como máximo');
  });

  it('rechaza un id que no es una variante activa del producto', async () => {
    await expect(run([{ id: 999, name: 'Verde', stock: 1 }])).rejects.toMatchObject({
      response: { payload: { code: 'VARIANT_NOT_FOUND' } },
    });
  });

  it('lista vacía ⇒ archiva las existentes y devuelve null (el stock lo manda el form)', async () => {
    const { manager, typed } = managerWith({ existing: [{ id: '4', name: 'Verde' }] });
    const total = await syncProductVariants(typed, {
      companyId: 1,
      product: BASE,
      inputs: [],
      actor: ACTOR,
    });
    expect(total).toBeNull();
    expect(manager.update).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ company_id: '1' }),
      expect.objectContaining({ is_archived: true }),
    );
  });

  it('suma los stocks con Big.js (sin drift de float)', async () => {
    const total = await run([
      { name: 'A', stock: 0.1 },
      { name: 'B', stock: 0.2 },
    ]);
    expect(total).toBe(0.3);
  });
});

describe('applyVariantsFromForm — caminos no-op', () => {
  it('sin `variants` en el payload no consulta nada (clientes viejos)', async () => {
    const { manager, typed } = managerWith({ flag: 'true' });
    await applyVariantsFromForm(typed, {
      companyId: 1,
      product: BASE,
      inputs: undefined,
      actor: ACTOR,
    });
    expect(manager.findOne).not.toHaveBeenCalled();
    expect(manager.update).not.toHaveBeenCalled();
  });

  it('con el flag apagado ignora las variantes y NO toca el stock', async () => {
    const { manager, typed } = managerWith({ flag: 'false' });
    await applyVariantsFromForm(typed, {
      companyId: 1,
      product: BASE,
      inputs: [{ name: 'Verde', stock: 5 }],
      actor: ACTOR,
    });
    expect(manager.update).not.toHaveBeenCalled();
    expect(manager.insert).not.toHaveBeenCalled();
  });

  it('con el flag activo fija products.stock = Σ variantes', async () => {
    const { manager, typed } = managerWith({ flag: 'true' });
    await applyVariantsFromForm(typed, {
      companyId: 1,
      product: BASE,
      inputs: [
        { name: 'Verde', stock: 2 },
        { name: 'Negro', stock: 6 },
      ],
      actor: ACTOR,
    });
    expect(manager.insert).toHaveBeenCalledTimes(2);
    expect(manager.update).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Product' }),
      { id: '10', company_id: '1' },
      { stock: 8 },
    );
  });
});

describe('resolveLineVariants', () => {
  it('sin variantes en las líneas NO hace ni una consulta y devuelve nulls', async () => {
    const { manager, typed } = managerWith({ flag: 'true' });
    await expect(
      resolveLineVariants(typed, 1, [{ item_id: 1 }, { item_id: 2, variant_id: null }]),
    ).resolves.toEqual([null, null]);
    expect(manager.query).not.toHaveBeenCalled();
    expect(manager.find).not.toHaveBeenCalled();
    expect(manager.findOne).not.toHaveBeenCalled();
  });
});

describe('adjustInventory — sin variantes no cambia nada', () => {
  it('líneas sin variante: no consulta product_variants ni el flag de variantes', async () => {
    const qbCalls: string[] = [];
    const manager = {
      find: jest.fn((entity: { name: string }) =>
        Promise.resolve(
          entity.name === 'Product'
            ? [{ id: '10', parent_id: null, packaging_id: null, name: 'X', product_type: 'SIMPLE' }]
            : [],
        ),
      ),
      findOne: jest.fn().mockResolvedValue(null),
      getRepository: jest.fn((entity: { name: string }) => {
        qbCalls.push(entity.name);
        return {
          createQueryBuilder: jest.fn(() => ({
            setLock: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            orderBy: jest.fn().mockReturnThis(),
            select: jest.fn().mockReturnThis(),
            getMany: jest
              .fn()
              .mockResolvedValue([{ id: '10', name: 'X', stock: 5, company_id: '1' }]),
          })),
        };
      }),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      insert: jest.fn().mockResolvedValue({ identifiers: [] }),
    } as unknown as EntityManager;

    await adjustInventory(manager, 1, [{ item_id: 10, quantity: 1 }], 'DEDUCT');
    expect(qbCalls).toEqual(['Product']);
    // Solo se consultó el flag de control estricto, nunca el de variantes.
    const keys = (manager.findOne as jest.Mock).mock.calls.map(
      (c: [unknown, { where: { key: string } }]) => c[1].where.key,
    );
    expect(keys).not.toContain(APP_SETTING_KEYS.ENABLE_PRODUCT_VARIANTS);
  });
});

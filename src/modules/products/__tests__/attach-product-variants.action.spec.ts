import type { DataSource } from 'typeorm';

import { AttachProductVariantsAction } from '../actions/attach-product-variants.action';
import { ProductType } from '../entities/product.entity';

/**
 * Adjunto de `variants` en GET /inventory y GET /inventory/:id. Con la feature
 * apagada la respuesta queda EXACTAMENTE como estaba (sin la key).
 */
describe('AttachProductVariantsAction', () => {
  const base = { id: 1, parent_id: null, product_type: ProductType.SIMPLE };
  const base2 = { id: 2, parent_id: null, product_type: ProductType.SIMPLE };
  const pres = { id: 3, parent_id: 1, product_type: ProductType.SIMPLE };
  const combo = { id: 4, parent_id: null, product_type: ProductType.COMBO };

  function build(flag: string | null, variantRows: unknown[] = []) {
    const manager = {
      findOne: jest.fn().mockResolvedValue(flag === null ? null : { value: flag }),
      find: jest.fn().mockResolvedValue(variantRows),
    };
    return {
      manager,
      action: new AttachProductVariantsAction({ manager } as unknown as DataSource),
    };
  }

  it('flag apagado: no consulta variantes ni añade la key', async () => {
    const { manager, action } = build(null);
    const dtos = [{ ...base }];
    await action.execute(dtos, 9);
    expect(manager.find).not.toHaveBeenCalled();
    expect('variants' in dtos[0]).toBe(false);
  });

  it('flag activo: adjunta a los bases (vacío si no tienen) y nunca a presentaciones/combos', async () => {
    const { action } = build('true', [
      { id: '20', product_id: '1', name: 'Verde', stock: 2, sort_order: 0 },
      { id: '21', product_id: '1', name: 'Negro', stock: 6, sort_order: 1 },
    ]);
    const dtos = [{ ...base }, { ...base2 }, { ...pres }, { ...combo }];
    await action.execute(dtos, 9);
    expect(dtos[0]).toMatchObject({
      variants: [
        { id: 20, name: 'Verde', stock: 2, sort_order: 0 },
        { id: 21, name: 'Negro', stock: 6, sort_order: 1 },
      ],
    });
    expect(dtos[1]).toMatchObject({ variants: [] });
    expect('variants' in dtos[2]).toBe(false);
    expect('variants' in dtos[3]).toBe(false);
  });

  it('lista vacía: no consulta nada', async () => {
    const { manager, action } = build('true');
    await action.execute([], 9);
    expect(manager.findOne).not.toHaveBeenCalled();
  });
});

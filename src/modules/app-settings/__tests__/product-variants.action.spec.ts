import type { DataSource, EntityManager } from 'typeorm';

import { GetProductVariantsAction } from '../actions/get-product-variants.action';
import { UpsertProductVariantsAction } from '../actions/upsert-product-variants.action';
import { APP_SETTING_KEYS } from '../entities/app-setting.entity';

/**
 * Flag `enable_product_variants`: default false (fila ausente), true/false
 * según value, y upsert por (company_id, key).
 */
describe('GetProductVariantsAction', () => {
  const build = (row: unknown): GetProductVariantsAction =>
    new GetProductVariantsAction({
      manager: { findOne: jest.fn().mockResolvedValue(row) },
    } as unknown as DataSource);

  it('default false cuando la key NO existe (feature apagada)', async () => {
    await expect(build(null).execute(42)).resolves.toEqual({ enabled: false });
  });

  it("true solo con value = 'true'", async () => {
    await expect(build({ value: 'true' }).execute(42)).resolves.toEqual({ enabled: true });
    await expect(build({ value: 'false' }).execute(42)).resolves.toEqual({ enabled: false });
    await expect(build({ value: 'yes' }).execute(42)).resolves.toEqual({ enabled: false });
  });
});

describe('UpsertProductVariantsAction', () => {
  let manager: { findOne: jest.Mock; update: jest.Mock; insert: jest.Mock };
  let action: UpsertProductVariantsAction;

  beforeEach(() => {
    manager = {
      findOne: jest.fn(),
      update: jest.fn().mockResolvedValue(undefined),
      insert: jest.fn().mockResolvedValue(undefined),
    };
    action = new UpsertProductVariantsAction({
      transaction: jest.fn((cb: (m: EntityManager) => Promise<unknown>) =>
        cb(manager as unknown as EntityManager),
      ),
    } as unknown as DataSource);
  });

  it('INSERTA la key cuando no existe', async () => {
    manager.findOne.mockResolvedValue(null);
    await expect(action.execute({ enabled: true }, 42)).resolves.toEqual({ enabled: true });
    expect(manager.insert).toHaveBeenCalledWith(expect.anything(), {
      company_id: '42',
      key: APP_SETTING_KEYS.ENABLE_PRODUCT_VARIANTS,
      value: 'true',
    });
  });

  it('ACTUALIZA la key existente (scopeada por company)', async () => {
    manager.findOne.mockResolvedValue({ id: '9' });
    await expect(action.execute({ enabled: false }, 42)).resolves.toEqual({ enabled: false });
    expect(manager.update).toHaveBeenCalledWith(
      expect.anything(),
      { id: '9', company_id: '42' },
      { value: 'false' },
    );
    expect(manager.insert).not.toHaveBeenCalled();
  });
});

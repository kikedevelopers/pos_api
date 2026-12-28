import { ConflictException, NotFoundException } from '@nestjs/common';
import { DataSource, QueryFailedError } from 'typeorm';

import { RestoreCustomerCategoryAction } from '../actions/restore-customer-category.action';

const category = { id: '3', company_id: '1', name: 'Redes', is_archived: true };

const setup = (found: object | null, update: jest.Mock = jest.fn()) => {
  const manager = { findOne: jest.fn(() => Promise.resolve(found)), update };
  return {
    manager,
    action: new RestoreCustomerCategoryAction({ manager } as unknown as DataSource),
  };
};

describe('RestoreCustomerCategoryAction', () => {
  it('la deja activa', async () => {
    const { manager, action } = setup(category);
    await expect(action.execute(3, 1)).resolves.toMatchObject({ is_archived: false });
    expect(manager.update).toHaveBeenCalledWith(
      expect.anything(),
      { id: '3' },
      { is_archived: false },
    );
  });

  it('404 si no es de la company', async () => {
    const { manager, action } = setup(null);
    await expect(action.execute(3, 1)).rejects.toThrow(NotFoundException);
    expect(manager.update).not.toHaveBeenCalled();
  });

  it('409 si ya hay otra activa con ese nombre', async () => {
    const error = new QueryFailedError('UPDATE', [], new Error('duplicate'));
    Object.assign(error, {
      code: '23505',
      constraint: 'idx_customer_categories_company_name_unique',
    });
    const { action } = setup(
      category,
      jest.fn(() => Promise.reject(error)),
    );
    await expect(action.execute(3, 1)).rejects.toThrow(ConflictException);
  });
});

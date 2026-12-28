import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { CustomerCategory } from '../entities/customer-category.entity';
import { translateCustomerCategoryConstraintError } from '../internal/constraint-errors';
import { findCustomerCategoryInCompany } from '../internal/customer-category-lookups';

/**
 * Restaura una categoría archivada (`PUT /customer-categories/:id/restore`).
 * 409 si mientras tanto se creó otra activa con el mismo nombre.
 */
@Injectable()
export class RestoreCustomerCategoryAction {
  constructor(private readonly dataSource: DataSource) {}

  async execute(id: number, companyId: number): Promise<CustomerCategory> {
    const manager = this.dataSource.manager;
    const category = await findCustomerCategoryInCompany(manager, id, companyId);

    try {
      await manager.update(CustomerCategory, { id: category.id }, { is_archived: false });
    } catch (error) {
      translateCustomerCategoryConstraintError(error);
      throw error;
    }
    return { ...category, is_archived: false };
  }
}

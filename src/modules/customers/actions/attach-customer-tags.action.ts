import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { fetchCustomerTags } from '@/modules/tags/internal/customer-tags';

import type { Customer } from '../entities/customer.entity';

/**
 * Cuelga las etiquetas a clientes ya leídos. Se consultan aparte: un JOIN de
 * muchos-a-muchos rompería el `limit/offset` del listado.
 */
@Injectable()
export class AttachCustomerTagsAction {
  constructor(private readonly dataSource: DataSource) {}

  async execute<T extends Customer>(customers: T[], companyId: number): Promise<T[]> {
    const ids = customers.map((customer) => String(customer.id));
    const tags = await fetchCustomerTags(this.dataSource, ids, companyId);
    for (const customer of customers) {
      customer.tags = tags.get(String(customer.id)) ?? [];
    }
    return customers;
  }
}

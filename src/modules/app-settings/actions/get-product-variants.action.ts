import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { isProductVariantsEnabled } from '@/modules/products/internal/product-variants.helper';

import type { ProductVariantsConfigDto } from '../dto/product-variants.dto';

/**
 * Lee el flag «variantes de producto». Default `false` si la key no existe: la
 * feature nace apagada y los negocios existentes no necesitan backfill.
 */
@Injectable()
export class GetProductVariantsAction {
  constructor(private readonly dataSource: DataSource) {}

  async execute(companyId: number): Promise<ProductVariantsConfigDto> {
    return { enabled: await isProductVariantsEnabled(this.dataSource.manager, companyId) };
  }
}

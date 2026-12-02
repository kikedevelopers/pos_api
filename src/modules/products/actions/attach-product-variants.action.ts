import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import type { ProductVariantResponseDto } from '../dto/product-variant.dto';
import { ProductType } from '../entities/product.entity';
import {
  isProductVariantsEnabled,
  loadActiveVariantsByProduct,
} from '../internal/product-variants.helper';

/** Lo mínimo de un DTO de producto para decidir si lleva variantes. */
export interface VariantAttachable {
  id: number;
  parent_id: number | null;
  product_type: ProductType;
  variants?: ProductVariantResponseDto[];
}

/**
 * Adjunta `variants` a los productos BASE de una respuesta (listado del
 * inventario y detalle del formulario). Con la feature apagada no consulta nada
 * más y deja las respuestas EXACTAMENTE como estaban (sin la key `variants`).
 * Un base sin variantes recibe `variants: []`.
 */
@Injectable()
export class AttachProductVariantsAction {
  constructor(private readonly dataSource: DataSource) {}

  async execute<T extends VariantAttachable>(dtos: T[], companyId: number): Promise<T[]> {
    if (dtos.length === 0) {
      return dtos;
    }
    const manager = this.dataSource.manager;
    if (!(await isProductVariantsEnabled(manager, companyId))) {
      return dtos;
    }
    const bases = dtos.filter((d) => d.parent_id === null && d.product_type !== ProductType.COMBO);
    if (bases.length === 0) {
      return dtos;
    }
    const byProduct = await loadActiveVariantsByProduct(
      manager,
      bases.map((d) => d.id),
    );
    for (const dto of bases) {
      dto.variants = byProduct.get(dto.id) ?? [];
    }
    return dtos;
  }
}

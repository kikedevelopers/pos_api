import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

import { NumericTransformer } from '@/common/utils/numeric-transformer';
import { Company } from '@/modules/companies/entities/company.entity';

import { Product } from './product.entity';

/**
 * `product_variants` — desglose del stock de un producto BASE por variante
 * (color, talla...). Ver la migración `1747013500000-create-product-variants`.
 *
 *   - `stock` en la MISMA unidad mínima que `products.stock`.
 *   - `products.stock` sigue siendo el TOTAL (fuente única para los flujos
 *     existentes); al guardar el formulario con variantes vale Σ variantes.
 *   - Borrado lógico (`is_archived`): las líneas de venta la referencian.
 *   - Sin CHECK `stock >= 0` (paridad con `products`).
 */
@Entity('product_variants')
@Check('chk_product_variants_name_not_empty', 'length(btrim(name)) > 0')
export class ProductVariant {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint', nullable: false })
  company_id!: string;

  @ManyToOne(() => Company, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false })
  @JoinColumn({ name: 'company_id' })
  company!: Company;

  @Column({ type: 'bigint', nullable: false })
  product_id!: string;

  @ManyToOne(() => Product, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false })
  @JoinColumn({ name: 'product_id' })
  product!: Product;

  @Column({ type: 'text' })
  name!: string;

  @Column({
    type: 'numeric',
    precision: 15,
    scale: 4,
    default: 0,
    transformer: NumericTransformer,
  })
  stock!: number;

  @Column({ type: 'integer', default: 0 })
  sort_order!: number;

  @Column({ type: 'boolean', default: false })
  is_archived!: boolean;

  @Column({ type: 'text', nullable: true })
  created_by!: string | null;

  @Column({ type: 'bigint', nullable: true })
  created_by_id!: string | null;

  @Column({ type: 'text', nullable: true })
  updated_by!: string | null;

  @Column({ type: 'bigint', nullable: true })
  updated_by_id!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}

import { CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/** Puente `products` ↔ `tags`. */
@Entity({ name: 'product_tags' })
export class ProductTag {
  @PrimaryColumn({ type: 'bigint' })
  product_id!: string;

  @PrimaryColumn({ type: 'bigint' })
  tag_id!: string;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}

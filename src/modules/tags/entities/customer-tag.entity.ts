import { CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/** Puente `customers` ↔ `tags`. */
@Entity({ name: 'customer_tags' })
export class CustomerTag {
  @PrimaryColumn({ type: 'bigint' })
  customer_id!: string;

  @PrimaryColumn({ type: 'bigint' })
  tag_id!: string;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}

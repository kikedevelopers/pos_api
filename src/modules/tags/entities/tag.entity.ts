import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum TagScope {
  CUSTOMER = 'CUSTOMER',
  PRODUCT = 'PRODUCT',
}

/** Forma mínima con la que viaja una etiqueta junto a su cliente o producto. */
export interface TagRef {
  id: number;
  name: string;
}

/** Fila del catálogo tal como la administra el usuario. */
export interface TagItem extends TagRef {
  is_archived: boolean;
}

/** Catálogo de etiquetas de un negocio. Índices y FKs viven en la migración. */
@Entity({ name: 'tags' })
export class Tag {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint' })
  company_id!: string;

  @Column({ type: 'text' })
  scope!: TagScope;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'boolean', default: false })
  is_archived!: boolean;

  @Column({ type: 'text', nullable: true })
  created_by!: string | null;

  @Column({ type: 'bigint', nullable: true })
  created_by_id!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}

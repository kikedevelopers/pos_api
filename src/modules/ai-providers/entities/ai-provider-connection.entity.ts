import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

import { Company } from '@/modules/companies/entities/company.entity';

import type { AiProvider } from '../internal/ai-provider-catalog';

/**
 * Cuenta de IA propia de un negocio (una por company). Con ella activa, Place
 * y el agente de ventas consumen la cuenta del negocio y no la de PlacePOS.
 *
 * SECRETO: `api_key_ciphertext` va cifrada (AES-256-GCM) y nunca sale hacia el
 * cliente; la UI solo ve el proveedor, el modelo y los últimos 4 caracteres.
 */
@Entity('ai_provider_connections')
@Index('idx_ai_provider_connections_company_unique', ['company_id'], { unique: true })
export class AiProviderConnectionEntity {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint', nullable: false })
  company_id!: string;

  @ManyToOne(() => Company, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false })
  @JoinColumn({ name: 'company_id' })
  company!: Company;

  @Column({ type: 'varchar', length: 16 })
  provider!: AiProvider;

  @Column({ type: 'text' })
  api_key_ciphertext!: string;

  @Column({ type: 'varchar', length: 8 })
  api_key_last4!: string;

  @Column({ type: 'varchar', length: 80 })
  model!: string;

  /** Apaga la conexión sin borrarla: vuelve a la IA de PlacePOS. */
  @Column({ type: 'boolean', default: true })
  is_active!: boolean;

  @Column({ type: 'timestamptz', nullable: true })
  last_verified_at!: Date | null;

  /** Último fallo de la llave en uso (llave revocada, sin saldo…). */
  @Column({ type: 'text', nullable: true })
  last_error!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  last_error_at!: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}

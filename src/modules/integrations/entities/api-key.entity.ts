import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

import type { ApiKeyScope } from '../internal/api-key-scopes';

/**
 * `api_keys` — credencial de un tercero para la API de integraciones de UN
 * negocio (company). Ver la migración `1747013400000-create-api-keys.ts`.
 *
 * La key completa NUNCA se persiste: solo `key_id` (público), el HMAC del
 * secreto y una pista de 4 caracteres.
 */
@Entity('api_keys')
@Index('idx_api_keys_key_id_unique', ['key_id'], { unique: true })
@Index('idx_api_keys_company', ['company_id', 'created_at'])
export class ApiKey {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint' })
  company_id!: string;

  @Column({ type: 'varchar', length: 80 })
  name!: string;

  @Column({ type: 'varchar', length: 32 })
  key_id!: string;

  @Column({ type: 'char', length: 64, select: false })
  secret_hash!: string;

  @Column({ type: 'varchar', length: 8 })
  secret_hint!: string;

  @Column({ type: 'varchar', length: 8 })
  environment!: 'live' | 'test';

  @Column({ type: 'text', array: true })
  scopes!: ApiKeyScope[];

  @Column({ type: 'text', array: true })
  allowed_ips!: string[];

  @Column({ type: 'timestamptz' })
  expires_at!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  last_used_at!: Date | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  last_used_ip!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  revoked_at!: Date | null;

  @Column({ type: 'bigint', nullable: true })
  revoked_by_user_id!: string | null;

  @Column({ type: 'bigint', nullable: true })
  rotated_to_api_key_id!: string | null;

  @Column({ type: 'bigint', nullable: true })
  created_by_user_id!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}

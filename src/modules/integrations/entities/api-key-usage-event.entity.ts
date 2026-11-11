import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

import type { ApiKeyOutcome } from '../internal/api-key-outcome';

/**
 * `api_key_usage_events` — auditoría de cada petición hecha con una key
 * CONOCIDA (su `key_id` existe), aceptada o rechazada. Nunca guarda la key ni
 * la query string. Lo purga un cron por antigüedad.
 */
@Entity('api_key_usage_events')
@Index('idx_api_key_usage_events_key', ['api_key_id', 'created_at'])
@Index('idx_api_key_usage_events_created', ['created_at'])
export class ApiKeyUsageEvent {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint' })
  api_key_id!: string;

  @Column({ type: 'bigint' })
  company_id!: string;

  @Column({ type: 'varchar', length: 64 })
  ip!: string;

  @Column({ type: 'varchar', length: 10 })
  method!: string;

  @Column({ type: 'varchar', length: 200 })
  path!: string;

  @Column({ type: 'smallint' })
  status_code!: number;

  @Column({ type: 'varchar', length: 32 })
  outcome!: ApiKeyOutcome;

  @Column({ type: 'integer', nullable: true })
  duration_ms!: number | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}

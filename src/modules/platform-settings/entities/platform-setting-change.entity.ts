import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

import type { PlatformValues } from '../platform-settings.constants';

/** Historial de cambios (solo se inserta). */
@Entity('platform_setting_changes')
export class PlatformSettingChange {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'integer' })
  version!: number;

  @Column({ type: 'jsonb' })
  previous_values!: PlatformValues;

  @Column({ type: 'jsonb' })
  new_values!: PlatformValues;

  @Column({ type: 'varchar', length: 64, nullable: true })
  ip_address!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}

import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/** Fila ÚNICA (`id = 1`) con los valores comerciales vigentes. */
@Entity('platform_settings')
export class PlatformSetting {
  @PrimaryColumn({ type: 'smallint' })
  id!: number;

  @Column({ type: 'integer' })
  trial_days!: number;

  @Column({ type: 'integer' })
  monthly_price_cop!: number;

  @Column({ type: 'integer' })
  annual_price_cop!: number;

  @Column({ type: 'integer' })
  agent_monthly_price_cop!: number;

  /** Sube con cada cambio: impide pisar (o repetir) una escritura anterior. */
  @Column({ type: 'integer' })
  version!: number;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}

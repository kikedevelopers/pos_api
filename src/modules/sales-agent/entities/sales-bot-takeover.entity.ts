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

/** Toma automática (alguien respondió desde el teléfono) o manual (desde la app). */
export const TAKEOVER_MODES = ['auto', 'manual'] as const;
export type TakeoverMode = (typeof TAKEOVER_MODES)[number];

/**
 * `sales_bot_takeovers` — chats donde un HUMANO tomó el control. Una fila por
 * (negocio, canal, chat).
 *   - `auto`: una persona respondió desde el teléfono; el agente calla hasta
 *     `paused_until` (medianoche siguiente).
 *   - `manual`: alguien tomó el chat desde la app (Agente → Chats); no vence
 *     (`paused_until` = null) hasta que lo devuelve al agente.
 */
@Entity('sales_bot_takeovers')
@Index('idx_sales_bot_takeovers_chat_unique', ['company_id', 'channel', 'chat_id'], {
  unique: true,
})
export class SalesBotTakeoverEntity {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint', nullable: false })
  company_id!: string;

  @ManyToOne(() => Company, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false })
  @JoinColumn({ name: 'company_id' })
  company!: Company;

  @Column({ type: 'varchar', length: 16 })
  channel!: string;

  @Column({ type: 'text' })
  chat_id!: string;

  @Column({ type: 'varchar', length: 16, default: 'auto' })
  mode!: TakeoverMode;

  /** Fin de la pausa automática; `null` en la toma manual (no vence). */
  @Column({ type: 'timestamptz', nullable: true })
  paused_until!: Date | null;

  /** Quién tomó el chat desde la app (solo en la toma manual). */
  @Column({ type: 'bigint', nullable: true })
  taken_by_user_id!: string | null;

  @Column({ type: 'varchar', length: 120, nullable: true })
  taken_by_name!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}

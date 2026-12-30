import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** Por qué el chat quedó pendiente. */
export type PendingChatReason = 'after_hours' | 'agent_error' | 'no_reply';

/** `scheduled` = el agente saludará; `manual` = lo atiende una persona. */
export type PendingChatStatus = 'scheduled' | 'manual' | 'sent' | 'resolved';

/** `sales_agent_pending_chats` — ver la migración `1747015800000`. */
@Entity('sales_agent_pending_chats')
@Index('idx_sales_agent_pending_company', ['company_id', 'status', 'flagged_at'])
export class SalesAgentPendingChatEntity {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint' })
  company_id!: string;

  @Column({ type: 'bigint' })
  conversation_id!: string;

  @Column({ type: 'varchar', length: 16 })
  reason!: PendingChatReason;

  @Column({ type: 'varchar', length: 16 })
  status!: PendingChatStatus;

  @Column({ type: 'varchar', length: 32, nullable: true })
  detail!: string | null;

  /** Cuándo enviar el saludo (solo `scheduled`). */
  @Column({ type: 'timestamptz', nullable: true })
  send_after!: Date | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  flagged_at!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  closed_at!: Date | null;
}

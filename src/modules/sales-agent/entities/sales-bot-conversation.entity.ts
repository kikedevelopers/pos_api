import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

import type { ChatTurn } from '@/modules/ai/internal/gemini.types';
import { Company } from '@/modules/companies/entities/company.entity';

import type { SellerCart } from '../internal/cart';

/**
 * `sales_bot_conversations` — memoria de conversación del vendedor por chat.
 * Persistida para que un reinicio/deploy no haga que el agente olvide lo hablado
 * ni vuelva a saludar a mitad de la conversación.
 */
@Entity('sales_bot_conversations')
@Index('idx_sales_bot_conversations_chat_unique', ['company_id', 'channel', 'chat_id'], {
  unique: true,
})
@Index('idx_sales_bot_conversations_unanswered', ['last_message_at'], {
  where: `"last_message_author" = 'customer'`,
})
@Check('chk_sales_bot_conversations_chat_not_empty', 'length(btrim(chat_id)) > 0')
export class SalesBotConversationEntity {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint', nullable: false })
  company_id!: string;

  @ManyToOne(() => Company, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false })
  @JoinColumn({ name: 'company_id' })
  company!: Company;

  @Column({ type: 'varchar', length: 32 })
  channel!: string;

  @Column({ type: 'text' })
  chat_id!: string;

  /** Últimos turnos (cliente + vendedor). */
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  turns!: ChatTurn[];

  /** Día (YYYY-MM-DD, Colombia) del último mensaje del cliente. */
  @Column({ type: 'varchar', length: 10, nullable: true })
  last_day!: string | null;

  /** Firmas de pedidos ya cerrados en la conversación vigente. */
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  order_signatures!: string[];

  /** Pedido en curso (carrito + datos de entrega); `null` = nada en curso. */
  @Column({ type: 'jsonb', nullable: true })
  cart!: SellerCart | null;

  /** Mensajes fuera de tema seguidos (un mensaje del negocio lo reinicia). */
  @Column({ type: 'integer', default: 0 })
  off_topic_strikes!: number;

  /** En silencio por fuera de tema: el agente no responde hasta que sea algo del negocio. */
  @Column({ type: 'timestamptz', nullable: true })
  muted_at!: Date | null;

  /*
   * Datos para Agente → Chats. Los escribe SOLO `AgentChatLogService` con SQL
   * propio: `insert/update: false` evita que el `save()` de la memoria del
   * agente pise con valores viejos lo que el registro acaba de escribir.
   */

  /** Nombre visible del cliente en el canal. */
  @Column({ type: 'varchar', length: 160, nullable: true, insert: false, update: false })
  customer_display_name!: string | null;

  /** Teléfono del cliente (dígitos), si el canal lo da. */
  @Column({ type: 'varchar', length: 32, nullable: true, insert: false, update: false })
  customer_phone!: string | null;

  /** Cuenta del negocio que atiende (número de WhatsApp o @bot de Telegram). */
  @Column({ type: 'varchar', length: 120, nullable: true, insert: false, update: false })
  channel_account!: string | null;

  /** Telegram Business: conexión con la que se responde a un chat `b:`. */
  @Column({ type: 'varchar', length: 160, nullable: true, insert: false, update: false })
  telegram_business_connection_id!: string | null;

  @Column({ type: 'timestamptz', nullable: true, insert: false, update: false })
  last_message_at!: Date | null;

  @Column({ type: 'varchar', length: 160, nullable: true, insert: false, update: false })
  last_message_preview!: string | null;

  @Column({
    type: 'enum',
    enum: ['customer', 'agent', 'human', 'system'],
    enumName: 'sales_bot_message_author',
    nullable: true,
    insert: false,
    update: false,
  })
  last_message_author!: 'customer' | 'agent' | 'human' | 'system' | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}

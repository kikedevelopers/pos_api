import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { Company } from '@/modules/companies/entities/company.entity';

import { SalesBotConversationEntity } from './sales-bot-conversation.entity';

/** Quién escribió un mensaje del chat. */
export const MESSAGE_AUTHORS = ['customer', 'agent', 'human', 'system'] as const;
export type MessageAuthor = (typeof MESSAGE_AUTHORS)[number];

/**
 * `text` normal, `audio` (nota de voz), `notice` (aviso del sistema en el hilo)
 * o `image` (foto de un producto que envió el agente; `text` es su pie).
 */
export const MESSAGE_KINDS = ['text', 'audio', 'notice', 'image'] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

/**
 * `sales_bot_messages` — historial de un chat del agente (Agente → Chats).
 * La memoria del agente (`sales_bot_conversations.turns`) se recorta y vence;
 * esto es lo que se muestra. `external_message_id` evita registrar dos veces el
 * mismo mensaje del canal.
 */
@Entity('sales_bot_messages')
@Index('idx_sales_bot_messages_conversation_created', ['conversation_id', 'id'])
export class SalesBotMessageEntity {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ type: 'bigint', nullable: false })
  company_id!: string;

  @ManyToOne(() => Company, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false })
  @JoinColumn({ name: 'company_id' })
  company!: Company;

  @Column({ type: 'bigint', nullable: false })
  conversation_id!: string;

  @ManyToOne(() => SalesBotConversationEntity, {
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
    nullable: false,
  })
  @JoinColumn({ name: 'conversation_id' })
  conversation!: SalesBotConversationEntity;

  @Column({ type: 'enum', enum: MESSAGE_AUTHORS, enumName: 'sales_bot_message_author' })
  author!: MessageAuthor;

  @Column({ type: 'bigint', nullable: true })
  author_user_id!: string | null;

  @Column({ type: 'varchar', length: 120, nullable: true })
  author_name!: string | null;

  @Column({ type: 'varchar', length: 16, default: 'text' })
  kind!: MessageKind;

  @Column({ type: 'text' })
  text!: string;

  @Column({ type: 'varchar', length: 160, nullable: true })
  external_message_id!: string | null;

  /** Ruta de la foto en el almacenamiento (solo `image`); la URL se firma al leer. */
  @Column({ type: 'varchar', length: 512, nullable: true })
  media_path!: string | null;

  /** Producto de la foto (solo `image`). */
  @Column({ type: 'bigint', nullable: true })
  product_id!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}

import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * La revisión de chats sin respuesta corre cada minuto sobre las conversaciones
 * de TODOS los negocios. Sin este índice recorre la tabla completa; parcial para
 * que solo pese lo que espera respuesta.
 */
export class AddUnansweredConversationsIndex1747015900000 implements MigrationInterface {
  name = 'AddUnansweredConversationsIndex1747015900000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_sales_bot_conversations_unanswered"
        ON "sales_bot_conversations" ("last_message_at")
        WHERE "last_message_author" = 'customer'
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_sales_bot_conversations_unanswered"`);
  }
}

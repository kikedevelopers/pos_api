import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Agente → Chats: el agente envía FOTOS de productos.
 *
 *   - `kind` admite `image` (la foto del producto que envió el agente).
 *   - `media_path`: ruta del archivo en el almacenamiento de imágenes (la URL
 *     firmada se arma al leer; nunca se guarda una URL que vence).
 *   - `product_id`: de qué producto es la foto. Con el índice parcial, el
 *     agente no repite la misma foto en el mismo chat el mismo día.
 */
export class AgentChatImages1747013800000 implements MigrationInterface {
  name = 'AgentChatImages1747013800000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "sales_bot_messages"
        ADD COLUMN IF NOT EXISTS "media_path" varchar(512) NULL,
        ADD COLUMN IF NOT EXISTS "product_id" bigint NULL
    `);
    await queryRunner.query(`
      ALTER TABLE "sales_bot_messages"
        DROP CONSTRAINT IF EXISTS "chk_sales_bot_messages_kind",
        ADD CONSTRAINT "chk_sales_bot_messages_kind"
          CHECK ("kind" IN ('text', 'audio', 'notice', 'image'))
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_sales_bot_messages_conversation_product_image"
        ON "sales_bot_messages" ("conversation_id", "product_id", "created_at" DESC)
        WHERE "kind" = 'image'
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_sales_bot_messages_conversation_product_image"`,
    );
    // Las fotos no caben en el CHECK anterior: quedan como texto ("Foto: ...").
    await queryRunner.query(
      `UPDATE "sales_bot_messages" SET "kind" = 'text' WHERE "kind" = 'image'`,
    );
    await queryRunner.query(`
      ALTER TABLE "sales_bot_messages"
        DROP CONSTRAINT IF EXISTS "chk_sales_bot_messages_kind",
        ADD CONSTRAINT "chk_sales_bot_messages_kind"
          CHECK ("kind" IN ('text', 'audio', 'notice'))
    `);
    await queryRunner.query(`
      ALTER TABLE "sales_bot_messages"
        DROP COLUMN IF EXISTS "product_id",
        DROP COLUMN IF EXISTS "media_path"
    `);
  }
}

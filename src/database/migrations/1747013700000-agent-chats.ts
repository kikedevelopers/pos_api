import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Agente → Chats: el dueño ve EN VIVO las conversaciones del agente, toma el
 * control y responde él mismo.
 *
 *   - `sales_bot_messages`: registro de cada mensaje (cliente, agente, persona
 *     del negocio o aviso). La memoria del agente (`turns`) se recorta y vence;
 *     este registro es el historial que se muestra.
 *   - `sales_bot_conversations`: datos del cliente y del último mensaje para la
 *     lista, más el `business_connection_id` de Telegram Business (sin él no se
 *     puede responder a un chat `b:` desde el servidor).
 *   - `sales_bot_takeovers`: la toma MANUAL (desde la app) no vence: dura hasta
 *     que la persona devuelve el chat al agente. `paused_until` pasa a nullable.
 */
export class AgentChats1747013700000 implements MigrationInterface {
  name = 'AgentChats1747013700000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        CREATE TYPE "sales_bot_message_author" AS ENUM ('customer', 'agent', 'human', 'system');
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "sales_bot_messages" (
        "id" bigserial PRIMARY KEY,
        "company_id" bigint NOT NULL,
        "conversation_id" bigint NOT NULL,
        "author" "sales_bot_message_author" NOT NULL,
        "author_user_id" bigint NULL,
        "author_name" varchar(120) NULL,
        "kind" varchar(16) NOT NULL DEFAULT 'text',
        "text" text NOT NULL,
        "external_message_id" varchar(160) NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "fk_sales_bot_messages_company_id" FOREIGN KEY ("company_id")
          REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE,
        CONSTRAINT "fk_sales_bot_messages_conversation_id" FOREIGN KEY ("conversation_id")
          REFERENCES "sales_bot_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
        CONSTRAINT "chk_sales_bot_messages_kind" CHECK ("kind" IN ('text', 'audio', 'notice'))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_sales_bot_messages_conversation_created"
        ON "sales_bot_messages" ("conversation_id", "id" DESC)
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_sales_bot_messages_company_id"
        ON "sales_bot_messages" ("company_id")
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "idx_sales_bot_messages_external_unique"
        ON "sales_bot_messages" ("conversation_id", "external_message_id")
        WHERE "external_message_id" IS NOT NULL
    `);

    await queryRunner.query(`
      ALTER TABLE "sales_bot_conversations"
        ADD COLUMN IF NOT EXISTS "customer_display_name" varchar(160) NULL,
        ADD COLUMN IF NOT EXISTS "customer_phone" varchar(32) NULL,
        ADD COLUMN IF NOT EXISTS "channel_account" varchar(120) NULL,
        ADD COLUMN IF NOT EXISTS "telegram_business_connection_id" varchar(160) NULL,
        ADD COLUMN IF NOT EXISTS "last_message_at" timestamptz NULL,
        ADD COLUMN IF NOT EXISTS "last_message_preview" varchar(160) NULL,
        ADD COLUMN IF NOT EXISTS "last_message_author" "sales_bot_message_author" NULL
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_sales_bot_conversations_company_last_message"
        ON "sales_bot_conversations" ("company_id", "last_message_at" DESC NULLS LAST, "id" DESC)
    `);

    await queryRunner.query(`
      ALTER TABLE "sales_bot_takeovers"
        ADD COLUMN IF NOT EXISTS "mode" varchar(16) NOT NULL DEFAULT 'auto',
        ADD COLUMN IF NOT EXISTS "taken_by_user_id" bigint NULL,
        ADD COLUMN IF NOT EXISTS "taken_by_name" varchar(120) NULL,
        ALTER COLUMN "paused_until" DROP NOT NULL
    `);
    await queryRunner.query(`
      DO $$ BEGIN
        ALTER TABLE "sales_bot_takeovers"
          ADD CONSTRAINT "chk_sales_bot_takeovers_mode" CHECK (
            ("mode" = 'auto' AND "paused_until" IS NOT NULL) OR "mode" = 'manual'
          );
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Las tomas manuales no tienen fecha: se convierten en pausa hasta "ahora"
    // (ya vencida) para poder restaurar el NOT NULL.
    await queryRunner.query(`
      UPDATE "sales_bot_takeovers" SET "paused_until" = now() WHERE "paused_until" IS NULL
    `);
    await queryRunner.query(`
      ALTER TABLE "sales_bot_takeovers"
        DROP CONSTRAINT IF EXISTS "chk_sales_bot_takeovers_mode",
        ALTER COLUMN "paused_until" SET NOT NULL,
        DROP COLUMN IF EXISTS "taken_by_name",
        DROP COLUMN IF EXISTS "taken_by_user_id",
        DROP COLUMN IF EXISTS "mode"
    `);
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_sales_bot_conversations_company_last_message"`,
    );
    await queryRunner.query(`
      ALTER TABLE "sales_bot_conversations"
        DROP COLUMN IF EXISTS "last_message_author",
        DROP COLUMN IF EXISTS "last_message_preview",
        DROP COLUMN IF EXISTS "last_message_at",
        DROP COLUMN IF EXISTS "telegram_business_connection_id",
        DROP COLUMN IF EXISTS "channel_account",
        DROP COLUMN IF EXISTS "customer_phone",
        DROP COLUMN IF EXISTS "customer_display_name"
    `);
    await queryRunner.query(`DROP TABLE IF EXISTS "sales_bot_messages"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "sales_bot_message_author"`);
  }
}

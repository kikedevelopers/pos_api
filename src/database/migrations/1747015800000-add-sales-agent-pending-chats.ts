import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Agente → Pendientes: chats que quedaron sin atender (fuera de horario o por un
 * error del agente) y el ajuste para saludar al cliente cuando el negocio abre.
 * El ajuste nace APAGADO.
 */
export class AddSalesAgentPendingChats1747015800000 implements MigrationInterface {
  name = 'AddSalesAgentPendingChats1747015800000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "sales_bot_settings"
        ADD COLUMN IF NOT EXISTS "after_hours_follow_up_enabled" boolean NOT NULL DEFAULT false
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "sales_agent_pending_chats" (
        "id" BIGSERIAL PRIMARY KEY,
        "company_id" bigint NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE,
        "conversation_id" bigint NOT NULL
          REFERENCES "sales_bot_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
        "reason" varchar(16) NOT NULL,
        "status" varchar(16) NOT NULL,
        "detail" varchar(32),
        "send_after" timestamptz,
        "flagged_at" timestamptz NOT NULL DEFAULT now(),
        "closed_at" timestamptz,
        CONSTRAINT "chk_sales_agent_pending_reason"
          CHECK ("reason" IN ('after_hours', 'agent_error', 'no_reply')),
        CONSTRAINT "chk_sales_agent_pending_status"
          CHECK ("status" IN ('scheduled', 'manual', 'sent', 'resolved'))
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "idx_sales_agent_pending_open_unique"
        ON "sales_agent_pending_chats" ("conversation_id")
        WHERE "status" IN ('scheduled', 'manual')
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_sales_agent_pending_company"
        ON "sales_agent_pending_chats" ("company_id", "status", "flagged_at")
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_sales_agent_pending_conversation"
        ON "sales_agent_pending_chats" ("conversation_id", "flagged_at")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "sales_agent_pending_chats"`);
    await queryRunner.query(`
      ALTER TABLE "sales_bot_settings" DROP COLUMN IF EXISTS "after_hours_follow_up_enabled"
    `);
  }
}

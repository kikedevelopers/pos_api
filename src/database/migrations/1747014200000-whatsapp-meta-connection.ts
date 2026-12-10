import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Conexión directa con Meta ("Conectar WhatsApp"): datos de la conexión en
 * `sales_bot_configs` y `whatsapp_contact_windows`, que recuerda cuándo
 * escribió cada contacto por última vez (Meta solo permite texto libre dentro
 * de las 24 h siguientes). No cambia nada de quien conecta por QR.
 */
export class WhatsappMetaConnection1747014200000 implements MigrationInterface {
  name = 'WhatsappMetaConnection1747014200000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "sales_bot_configs"
        ADD COLUMN IF NOT EXISTS "whatsapp_connected_at" timestamptz NULL,
        ADD COLUMN IF NOT EXISTS "whatsapp_display_phone" text NULL,
        ADD COLUMN IF NOT EXISTS "whatsapp_verified_name" text NULL,
        ADD COLUMN IF NOT EXISTS "whatsapp_token_expires_at" timestamptz NULL,
        ADD COLUMN IF NOT EXISTS "whatsapp_coexistence" boolean NOT NULL DEFAULT false
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "whatsapp_contact_windows" (
        "id" BIGSERIAL PRIMARY KEY,
        "company_id" bigint NOT NULL
          REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE,
        "phone" varchar(20) NOT NULL,
        "last_inbound_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "idx_whatsapp_contact_windows_company_phone_unique"
        ON "whatsapp_contact_windows" ("company_id", "phone")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "whatsapp_contact_windows"`);
    await queryRunner.query(`
      ALTER TABLE "sales_bot_configs"
        DROP COLUMN IF EXISTS "whatsapp_connected_at",
        DROP COLUMN IF EXISTS "whatsapp_display_phone",
        DROP COLUMN IF EXISTS "whatsapp_verified_name",
        DROP COLUMN IF EXISTS "whatsapp_token_expires_at",
        DROP COLUMN IF EXISTS "whatsapp_coexistence"
    `);
  }
}

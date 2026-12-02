import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Botón flotante de WhatsApp en el catálogo público.
 *
 *   - `catalog_whatsapp_enabled` (bool, default false): si la landing
 *     (`/catalog/<slug>`) muestra el botón "Escríbenos por WhatsApp".
 *   - `catalog_whatsapp_number` (text, null): número al que abre el chat, ya
 *     NORMALIZADO a formato internacional de solo dígitos (p. ej.
 *     `573001234567`), que es lo que pide `wa.me`. Lo normaliza el service.
 *
 * Invariante: habilitado ⇒ número presente. La valida el service (para dar un
 * mensaje amable) y el CHECK es el cinturón de seguridad. El CHECK de formato
 * espeja `WHATSAPP_NUMBER_PATTERN` (8 a 15 dígitos, E.164 sin "+").
 *
 * `DEFAULT false` + número null evita backfill: ningún catálogo existente
 * empieza a mostrar el botón sin que el dueño lo active.
 */
export class AddCatalogWhatsappButton1747013600000 implements MigrationInterface {
  name = 'AddCatalogWhatsappButton1747013600000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "companies"
      ADD COLUMN IF NOT EXISTS "catalog_whatsapp_enabled" boolean NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS "catalog_whatsapp_number" text NULL
    `);

    await queryRunner.query(`
      ALTER TABLE "companies"
      ADD CONSTRAINT "CHK_companies_catalog_whatsapp_number_format"
      CHECK ("catalog_whatsapp_number" IS NULL OR "catalog_whatsapp_number" ~ '^[0-9]{8,15}$')
    `);

    await queryRunner.query(`
      ALTER TABLE "companies"
      ADD CONSTRAINT "CHK_companies_catalog_whatsapp_enabled_needs_number"
      CHECK ("catalog_whatsapp_enabled" = false OR "catalog_whatsapp_number" IS NOT NULL)
    `);

    await queryRunner.query(`
      COMMENT ON COLUMN "companies"."catalog_whatsapp_enabled" IS
      'Catálogo público: mostrar el botón flotante de WhatsApp (exige catalog_whatsapp_number).'
    `);
    await queryRunner.query(`
      COMMENT ON COLUMN "companies"."catalog_whatsapp_number" IS
      'Catálogo público: número de WhatsApp en formato internacional, solo dígitos (wa.me).'
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "companies"
      DROP CONSTRAINT IF EXISTS "CHK_companies_catalog_whatsapp_enabled_needs_number",
      DROP CONSTRAINT IF EXISTS "CHK_companies_catalog_whatsapp_number_format",
      DROP COLUMN IF EXISTS "catalog_whatsapp_number",
      DROP COLUMN IF EXISTS "catalog_whatsapp_enabled"
    `);
  }
}

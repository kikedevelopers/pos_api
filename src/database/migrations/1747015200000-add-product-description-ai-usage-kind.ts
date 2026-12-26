import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `ai_usage_events` admite el consumo de "Generar descripción con IA".
 * Conserva `rut_extraction` ("Cargar RUT", de otra rama): hay bases que ya
 * tienen filas de ese tipo.
 */
export class AddProductDescriptionAiUsageKind1747015200000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "ai_usage_events" DROP CONSTRAINT IF EXISTS "chk_ai_usage_events_kind"`,
    );
    await queryRunner.query(`
      ALTER TABLE "ai_usage_events" ADD CONSTRAINT "chk_ai_usage_events_kind"
        CHECK ("kind" IN ('chat', 'greeting', 'sales_agent', 'sales_agent_audio', 'catalog_suggest', 'rut_extraction', 'product_description'))
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DELETE FROM "ai_usage_events" WHERE "kind" = 'product_description'`);
    await queryRunner.query(
      `ALTER TABLE "ai_usage_events" DROP CONSTRAINT IF EXISTS "chk_ai_usage_events_kind"`,
    );
    await queryRunner.query(`
      ALTER TABLE "ai_usage_events" ADD CONSTRAINT "chk_ai_usage_events_kind"
        CHECK ("kind" IN ('chat', 'greeting', 'sales_agent', 'sales_agent_audio', 'catalog_suggest', 'rut_extraction'))
    `);
  }
}

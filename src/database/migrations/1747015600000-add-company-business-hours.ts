import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Horario de atención del negocio (Configuraciones → Mi Negocio → Horario).
 * `NULL` = atiende 24/7, así las companies existentes no cambian.
 */
export class AddCompanyBusinessHours1747015600000 implements MigrationInterface {
  name = 'AddCompanyBusinessHours1747015600000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "business_hours" jsonb
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "companies" DROP COLUMN IF EXISTS "business_hours"
    `);
  }
}

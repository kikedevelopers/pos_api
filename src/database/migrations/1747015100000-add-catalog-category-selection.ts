import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * El catálogo deja de usar el switch por categoría (`categories.catalog_visible`)
 * y pasa a una selección en Configuraciones → Catálogo:
 * `companies.catalog_category_ids` (NULL = "Todas").
 *
 * Backfill: quien tenía categorías ocultas conserva las visibles como selección.
 * Si no quedaba ninguna visible, se deja en "Todas".
 *
 * La columna antigua NO se borra: apps de escritorio anteriores aún la envían.
 */
export class AddCatalogCategorySelection1747015100000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "companies" ADD "catalog_category_ids" jsonb`);
    await queryRunner.query(`
      UPDATE "companies" co
         SET "catalog_category_ids" = (
           SELECT jsonb_agg(cat.id ORDER BY cat.id)
             FROM "categories" cat
            WHERE cat.company_id = co.id
              AND cat.is_archived = false
              AND cat.catalog_visible = true
         )
       WHERE EXISTS (
         SELECT 1 FROM "categories" hidden
          WHERE hidden.company_id = co.id
            AND hidden.is_archived = false
            AND hidden.catalog_visible = false
       )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "companies" DROP COLUMN "catalog_category_ids"`);
  }
}

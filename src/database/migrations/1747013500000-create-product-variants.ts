import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * VARIANTES DE PRODUCTO (colores, tallas...) — p. ej. BUSO con Verde/Negro/Gris.
 *
 * --------------------------------------------------------------------------
 * Modelo
 * --------------------------------------------------------------------------
 *
 * `product_variants`: desglose del stock de un producto BASE (dueño del stock:
 * `parent_id IS NULL`, `product_type = SIMPLE`). Cada variante guarda su propio
 * `stock` en la MISMA unidad mínima que `products.stock`.
 *
 *   - `products.stock` SIGUE siendo el total y la única fuente que leen todos
 *     los flujos existentes (informes, compras, POS, catálogo...). Las
 *     variantes son un desglose: al guardar el formulario con variantes el
 *     servidor fija `products.stock = Σ stock de variantes activas`.
 *   - Lo que entra o sale sin variante (compras, ventas antiguas, imports)
 *     mueve solo el total; la diferencia queda "sin asignar" y el formulario
 *     obliga a repartirla.
 *   - Sin CHECK `stock >= 0`: igual que `products` (el check se quitó en
 *     1747010940000), el stock puede quedar negativo si el control estricto de
 *     inventario está apagado. Un check aquí abortaría ventas que hoy pasan.
 *   - Borrado lógico (`is_archived`): las líneas de venta referencian la
 *     variante para devolver el stock a ella al anular.
 *   - Nombre único (case/espacios-insensible) entre las ACTIVAS del producto.
 *
 * `variant_id` (nullable, sin backfill) en `sale_invoice_lines` y
 * `credit_note_lines`: snapshot de la variante vendida/devuelta, hermano de
 * `packaging_value`. `NULL` = línea sin variante → comportamiento idéntico al
 * de siempre. `ON DELETE SET NULL` para no bloquear el borrado físico de un
 * producto (limpiezas de tenant).
 *
 * Aditiva y backward-compatible. El flag por negocio vive en `app_settings`
 * (`enable_product_variants`, default false: fila ausente = apagado).
 */
export class CreateProductVariants1747013500000 implements MigrationInterface {
  name = 'CreateProductVariants1747013500000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "product_variants" (
        "id" bigserial PRIMARY KEY,
        "company_id" bigint NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE,
        "product_id" bigint NOT NULL REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE,
        "name" text NOT NULL,
        "stock" numeric(15,4) NOT NULL DEFAULT 0,
        "sort_order" integer NOT NULL DEFAULT 0,
        "is_archived" boolean NOT NULL DEFAULT false,
        "created_by" text NULL,
        "created_by_id" bigint NULL,
        "updated_by" text NULL,
        "updated_by_id" bigint NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "chk_product_variants_name_not_empty" CHECK (length(btrim("name")) > 0)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_product_variants_product"
        ON "product_variants" ("product_id", "sort_order", "id")
        WHERE "is_archived" = false
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_product_variants_company"
        ON "product_variants" ("company_id")
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "idx_product_variants_name_unique"
        ON "product_variants" ("product_id", lower(btrim("name")))
        WHERE "is_archived" = false
    `);

    for (const table of ['sale_invoice_lines', 'credit_note_lines']) {
      await queryRunner.query(`
        ALTER TABLE "${table}"
          ADD COLUMN IF NOT EXISTS "variant_id" bigint NULL
          REFERENCES "product_variants"("id") ON DELETE SET NULL ON UPDATE CASCADE
      `);
      await queryRunner.query(`
        COMMENT ON COLUMN "${table}"."variant_id" IS
          'Snapshot de la variante (product_variants) vendida/devuelta. NULL = sin variante (comportamiento de siempre).'
      `);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "credit_note_lines" DROP COLUMN IF EXISTS "variant_id"`);
    await queryRunner.query(`ALTER TABLE "sale_invoice_lines" DROP COLUMN IF EXISTS "variant_id"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "product_variants"`);
  }
}

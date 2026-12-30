import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Índices de las llaves foráneas que se revisan al borrar productos (directas y
 * en cascada) y no tenían uno utilizable. Sin ellos, Postgres recorre la tabla referenciante COMPLETA (de
 * todos los negocios) por cada producto que se borra: vaciar un inventario de
 * unos miles de productos superaba el timeout de nginx (504).
 */
const INDEXES: ReadonlyArray<[table: string, column: string]> = [
  ['sale_invoice_lines', 'product_id'],
  ['purchase_lines', 'product_id'],
  ['credit_note_lines', 'product_id'],
  ['inventory_movements', 'product_id'],
  ['product_price_history', 'product_id'],
  ['inventory_shares', 'product_id'],
  // Los que había son parciales (`is_archived = false`) y la cascada no los usa.
  ['product_variants', 'product_id'],
  // Segundo nivel: al caer en cascada precios y variantes, estas columnas se
  // ponen en NULL. La de precio era el 99 % del tiempo del borrado.
  ['sale_invoice_lines', 'product_price_id'],
  ['sale_invoice_lines', 'variant_id'],
  ['credit_note_lines', 'variant_id'],
];

export class AddProductFkIndexes1747015700000 implements MigrationInterface {
  name = 'AddProductFkIndexes1747015700000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const [table, column] of INDEXES) {
      await queryRunner.query(
        `CREATE INDEX IF NOT EXISTS "idx_${table}_${column}" ON "${table}" ("${column}")`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const [table, column] of INDEXES) {
      await queryRunner.query(`DROP INDEX IF EXISTS "idx_${table}_${column}"`);
    }
  }
}

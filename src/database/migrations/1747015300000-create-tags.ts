import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Etiquetas: a diferencia de la categoría (una por cliente), un registro puede
 * llevar varias.
 *
 *   - `tags`: catálogo por negocio. `scope` separa las listas de clientes y de
 *     productos, como ya lo están sus categorías.
 *   - `customer_tags` / `product_tags`: puentes con FK reales. La PK cubre
 *     "etiquetas de X" y el índice inverso "quiénes tienen la etiqueta Y".
 *
 * `product_tags` se crea desde ya; los productos aún no la usan.
 */
export class CreateTags1747015300000 implements MigrationInterface {
  name = 'CreateTags1747015300000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE tags (
        id bigserial CONSTRAINT pk_tags PRIMARY KEY,
        company_id bigint NOT NULL
          CONSTRAINT fk_tags_company_id REFERENCES companies (id) ON DELETE RESTRICT,
        scope text NOT NULL
          CONSTRAINT chk_tags_scope CHECK (scope IN ('CUSTOMER', 'PRODUCT')),
        name text NOT NULL
          CONSTRAINT chk_tags_name_not_empty CHECK (length(btrim(name)) > 0),
        is_archived boolean NOT NULL DEFAULT false,
        created_by text,
        created_by_id bigint,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`CREATE INDEX idx_tags_company_scope ON tags (company_id, scope)`);
    await queryRunner.query(`
      CREATE UNIQUE INDEX idx_tags_company_scope_name_unique
      ON tags (company_id, scope, lower(btrim(name)))
      WHERE is_archived = false
    `);

    for (const owner of ['customer', 'product']) {
      await queryRunner.query(`
        CREATE TABLE ${owner}_tags (
          ${owner}_id bigint NOT NULL
            CONSTRAINT fk_${owner}_tags_${owner}_id REFERENCES ${owner}s (id) ON DELETE CASCADE,
          tag_id bigint NOT NULL
            CONSTRAINT fk_${owner}_tags_tag_id REFERENCES tags (id) ON DELETE CASCADE,
          created_at timestamptz NOT NULL DEFAULT now(),
          CONSTRAINT pk_${owner}_tags PRIMARY KEY (${owner}_id, tag_id)
        )
      `);
      await queryRunner.query(
        `CREATE INDEX idx_${owner}_tags_tag_id ON ${owner}_tags (tag_id, ${owner}_id)`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS product_tags');
    await queryRunner.query('DROP TABLE IF EXISTS customer_tags');
    await queryRunner.query('DROP TABLE IF EXISTS tags');
  }
}

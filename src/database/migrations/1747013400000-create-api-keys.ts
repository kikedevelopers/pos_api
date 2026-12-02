import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * API de integraciones para terceros.
 *
 * `api_keys`: credenciales que el DUEÑO emite para que un tercero consuma la API
 * de SU negocio (una company; las sucursales emiten las suyas). La key completa
 * (`ppk_<env>_<key_id>_<secret>`) se muestra UNA vez al crearla y aquí solo
 * queda:
 *   - `key_id`: identificador público, para buscarla por índice.
 *   - `secret_hash`: HMAC-SHA256 (con el pepper del servidor) del secreto.
 *   - `secret_hint`: los 4 últimos caracteres, para reconocerla en la UI.
 * Sin el pepper (variable de entorno) un volcado de esta tabla no sirve de nada.
 *
 * `allowed_ips` es OBLIGATORIA (al menos una IP/CIDR): una key filtrada no sirve
 * fuera de la red del tercero. `expires_at` también: toda key caduca.
 *
 * `api_key_usage_events`: auditoría de cada petición autenticada contra una key
 * conocida (aceptada o rechazada). Nunca guarda la key. Se purga por antigüedad.
 *
 * Índice parcial en `products` para el listado paginado por keyset del endpoint
 * de integraciones (bases activas de una company ordenadas por id).
 */
export class CreateApiKeys1747013400000 implements MigrationInterface {
  name = 'CreateApiKeys1747013400000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "api_keys" (
        "id" bigserial PRIMARY KEY,
        "company_id" bigint NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE,
        "name" varchar(80) NOT NULL,
        "key_id" varchar(32) NOT NULL,
        "secret_hash" char(64) NOT NULL,
        "secret_hint" varchar(8) NOT NULL,
        "environment" varchar(8) NOT NULL,
        "scopes" text[] NOT NULL,
        "allowed_ips" text[] NOT NULL,
        "expires_at" timestamptz NOT NULL,
        "last_used_at" timestamptz NULL,
        "last_used_ip" varchar(64) NULL,
        "revoked_at" timestamptz NULL,
        "revoked_by_user_id" bigint NULL REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
        "rotated_to_api_key_id" bigint NULL REFERENCES "api_keys"("id") ON DELETE SET NULL ON UPDATE CASCADE,
        "created_by_user_id" bigint NULL REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "chk_api_keys_name_not_empty" CHECK (length(btrim("name")) > 0),
        CONSTRAINT "chk_api_keys_scopes_not_empty" CHECK (cardinality("scopes") > 0),
        CONSTRAINT "chk_api_keys_allowed_ips_not_empty" CHECK (cardinality("allowed_ips") > 0),
        CONSTRAINT "chk_api_keys_environment" CHECK ("environment" IN ('live', 'test'))
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "idx_api_keys_key_id_unique" ON "api_keys" ("key_id")
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_api_keys_company" ON "api_keys" ("company_id", "created_at" DESC)
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "api_key_usage_events" (
        "id" bigserial PRIMARY KEY,
        "api_key_id" bigint NOT NULL REFERENCES "api_keys"("id") ON DELETE CASCADE ON UPDATE CASCADE,
        "company_id" bigint NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE,
        "ip" varchar(64) NOT NULL,
        "method" varchar(10) NOT NULL,
        "path" varchar(200) NOT NULL,
        "status_code" smallint NOT NULL,
        "outcome" varchar(32) NOT NULL,
        "duration_ms" integer NULL,
        "created_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_api_key_usage_events_key"
        ON "api_key_usage_events" ("api_key_id", "created_at" DESC)
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_api_key_usage_events_created"
        ON "api_key_usage_events" ("created_at")
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_products_company_active_bases"
        ON "products" ("company_id", "id")
        WHERE "parent_id" IS NULL AND "is_archived" = false
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_products_company_active_bases"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "api_key_usage_events"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "api_keys"`);
  }
}

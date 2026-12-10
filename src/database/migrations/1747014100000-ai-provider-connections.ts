import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * IA con la cuenta del negocio: `ai_provider_connections` guarda la API key
 * (cifrada) de Gemini, OpenAI o Claude que conecta cada company. Sin fila, todo
 * sigue usando la cuenta de Gemini de PlacePOS.
 */
export class AiProviderConnections1747014100000 implements MigrationInterface {
  name = 'AiProviderConnections1747014100000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "ai_provider_connections" (
        "id" BIGSERIAL PRIMARY KEY,
        "company_id" bigint NOT NULL
          REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE,
        "provider" varchar(16) NOT NULL
          CONSTRAINT "chk_ai_provider_connections_provider"
          CHECK ("provider" IN ('gemini', 'openai', 'anthropic')),
        "api_key_ciphertext" text NOT NULL,
        "api_key_last4" varchar(8) NOT NULL,
        "model" varchar(80) NOT NULL,
        "is_active" boolean NOT NULL DEFAULT true,
        "last_verified_at" timestamptz NULL,
        "last_error" text NULL,
        "last_error_at" timestamptz NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "idx_ai_provider_connections_company_unique"
        ON "ai_provider_connections" ("company_id")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "ai_provider_connections"`);
  }
}

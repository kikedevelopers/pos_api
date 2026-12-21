import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Los adjuntos de Place dejan de subirse al almacenamiento de Google de la
 * plataforma: su contenido se guarda (mientras están vigentes) para enviarlo a
 * la IA del propio negocio.
 */
export class AiAttachmentsContent1747014300000 implements MigrationInterface {
  name = 'AiAttachmentsContent1747014300000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "ai_attachments"
        ADD COLUMN IF NOT EXISTS "content_base64" text,
        ALTER COLUMN "gemini_file_name" DROP NOT NULL,
        ALTER COLUMN "gemini_file_uri" DROP NOT NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DELETE FROM "ai_attachments" WHERE "gemini_file_uri" IS NULL`);
    await queryRunner.query(`
      ALTER TABLE "ai_attachments"
        DROP COLUMN IF EXISTS "content_base64",
        ALTER COLUMN "gemini_file_name" SET NOT NULL,
        ALTER COLUMN "gemini_file_uri" SET NOT NULL
    `);
  }
}

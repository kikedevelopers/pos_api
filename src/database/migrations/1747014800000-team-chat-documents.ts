import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Compartir facturas en el chat: el mensaje guarda una FOTO de la tarjeta
 * (tipo, número, a quién, valor) para pintar el hilo sin consultar ventas.
 */
export class TeamChatDocuments1747014800000 implements MigrationInterface {
  name = 'TeamChatDocuments1747014800000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE team_messages
        ADD COLUMN shared_document jsonb,
        DROP CONSTRAINT chk_team_messages_body,
        ADD CONSTRAINT chk_team_messages_body CHECK (
          char_length(body) <= 4000
          AND (char_length(body) > 0 OR attachment_path IS NOT NULL OR shared_document IS NOT NULL)
        )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DELETE FROM team_messages WHERE char_length(body) = 0 AND attachment_path IS NULL`,
    );
    await queryRunner.query(`
      ALTER TABLE team_messages
        DROP CONSTRAINT chk_team_messages_body,
        ADD CONSTRAINT chk_team_messages_body CHECK (
          char_length(body) <= 4000 AND (char_length(body) > 0 OR attachment_path IS NOT NULL)
        ),
        DROP COLUMN shared_document
    `);
  }
}

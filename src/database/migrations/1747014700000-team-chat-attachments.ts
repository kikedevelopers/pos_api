import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Chats del equipo: adjuntos, borrado lógico, "recibido" (doble check) y el
 * aviso de que los mensajes viven 90 días.
 */
export class TeamChatAttachments1747014700000 implements MigrationInterface {
  name = 'TeamChatAttachments1747014700000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE team_messages
        ADD COLUMN deleted_at timestamptz,
        ADD COLUMN attachment_path text,
        ADD COLUMN attachment_name varchar(180),
        ADD COLUMN attachment_mime varchar(120),
        ADD COLUMN attachment_size integer,
        DROP CONSTRAINT chk_team_messages_body,
        ADD CONSTRAINT chk_team_messages_body CHECK (
          char_length(body) <= 4000 AND (char_length(body) > 0 OR attachment_path IS NOT NULL)
        )
    `);
    await queryRunner.query(
      'CREATE INDEX idx_team_messages_created_at ON team_messages (created_at)',
    );
    await queryRunner.query(`
      ALTER TABLE team_conversation_reads
        ADD COLUMN last_delivered_message_id bigint NOT NULL DEFAULT 0,
        ALTER COLUMN last_read_message_id SET DEFAULT 0
    `);
    await queryRunner.query('ALTER TABLE users ADD COLUMN team_chat_notice_at timestamptz');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE users DROP COLUMN team_chat_notice_at');
    await queryRunner.query(`
      ALTER TABLE team_conversation_reads
        DROP COLUMN last_delivered_message_id,
        ALTER COLUMN last_read_message_id DROP DEFAULT
    `);
    await queryRunner.query('DROP INDEX idx_team_messages_created_at');
    await queryRunner.query(`DELETE FROM team_messages WHERE char_length(body) = 0`);
    await queryRunner.query(`
      ALTER TABLE team_messages
        DROP CONSTRAINT chk_team_messages_body,
        ADD CONSTRAINT chk_team_messages_body CHECK (char_length(body) BETWEEN 1 AND 4000),
        DROP COLUMN deleted_at,
        DROP COLUMN attachment_path,
        DROP COLUMN attachment_name,
        DROP COLUMN attachment_mime,
        DROP COLUMN attachment_size
    `);
  }
}

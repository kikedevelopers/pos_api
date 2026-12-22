import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Chats del equipo (dueño y empleados con acceso, entre sucursales).
 * `company_id` es SIEMPRE el negocio PRINCIPAL: la organización completa.
 * Los ids de usuario no llevan FK: un participante puede ser de una sucursal y
 * el respaldo por tenant del principal no debe depender de esas filas.
 */
export class CreateTeamChat1747014600000 implements MigrationInterface {
  name = 'CreateTeamChat1747014600000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE users
        ADD COLUMN online_since timestamptz,
        ADD COLUMN last_seen_at timestamptz
    `);
    await queryRunner.query(`
      CREATE TABLE team_conversations (
        id bigserial PRIMARY KEY,
        company_id bigint NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        user_low_id bigint NOT NULL,
        user_high_id bigint NOT NULL,
        last_message_id bigint,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT chk_team_conversations_pair CHECK (user_low_id < user_high_id),
        CONSTRAINT uq_team_conversations_pair UNIQUE (company_id, user_low_id, user_high_id)
      )
    `);
    await queryRunner.query(`
      CREATE TABLE team_messages (
        id bigserial PRIMARY KEY,
        company_id bigint NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        conversation_id bigint NOT NULL REFERENCES team_conversations(id) ON DELETE CASCADE,
        sender_user_id bigint NOT NULL,
        body text NOT NULL,
        client_message_id varchar(64) NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT chk_team_messages_body CHECK (char_length(body) BETWEEN 1 AND 4000),
        CONSTRAINT uq_team_messages_client UNIQUE (sender_user_id, client_message_id)
      )
    `);
    await queryRunner.query(
      'CREATE INDEX idx_team_messages_conversation ON team_messages (conversation_id, id DESC)',
    );
    await queryRunner.query(`
      CREATE TABLE team_conversation_reads (
        id bigserial PRIMARY KEY,
        company_id bigint NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        conversation_id bigint NOT NULL REFERENCES team_conversations(id) ON DELETE CASCADE,
        user_id bigint NOT NULL,
        last_read_message_id bigint NOT NULL,
        CONSTRAINT uq_team_conversation_reads UNIQUE (conversation_id, user_id)
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE team_conversation_reads');
    await queryRunner.query('DROP TABLE team_messages');
    await queryRunner.query('DROP TABLE team_conversations');
    await queryRunner.query('ALTER TABLE users DROP COLUMN online_since, DROP COLUMN last_seen_at');
  }
}

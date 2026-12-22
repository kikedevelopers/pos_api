import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Hilos en el chat del equipo: una respuesta apunta al mensaje que abrió el
 * hilo. Sin FK a propósito: la limpieza de 90 días borra por lotes y el hilo
 * vence junto con su mensaje original. Lo leído se lleva POR HILO, para que
 * leer la conversación no dé por leídas respuestas que no se han abierto.
 */
export class TeamChatThreads1747014900000 implements MigrationInterface {
  name = 'TeamChatThreads1747014900000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE team_messages ADD COLUMN thread_root_id bigint');
    await queryRunner.query(`
      CREATE INDEX idx_team_messages_thread ON team_messages (thread_root_id, id)
        WHERE thread_root_id IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE TABLE team_thread_reads (
        id bigserial PRIMARY KEY,
        company_id bigint NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        root_message_id bigint NOT NULL,
        user_id bigint NOT NULL,
        last_read_message_id bigint NOT NULL,
        CONSTRAINT uq_team_thread_reads UNIQUE (root_message_id, user_id)
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE team_thread_reads');
    await queryRunner.query('DELETE FROM team_messages WHERE thread_root_id IS NOT NULL');
    await queryRunner.query('DROP INDEX idx_team_messages_thread');
    await queryRunner.query('ALTER TABLE team_messages DROP COLUMN thread_root_id');
  }
}

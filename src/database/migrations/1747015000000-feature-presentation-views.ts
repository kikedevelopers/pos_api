import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Qué presentaciones de funciones nuevas ya cerró cada dueño. Se guarda en el
 * servidor para que verla en el escritorio la apague también en la PWA.
 */
export class FeaturePresentationViews1747015000000 implements MigrationInterface {
  name = 'FeaturePresentationViews1747015000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE feature_presentation_views (
        id bigserial PRIMARY KEY,
        user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        presentation_key varchar(64) NOT NULL,
        seen_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT uq_feature_presentation_views UNIQUE (user_id, presentation_key)
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE feature_presentation_views');
  }
}

import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Precios y días de prueba ajustables desde kdevs-admin. Los CHECK repiten los
 * límites de `platform-settings.constants.ts`: ni escribiendo SQL a mano por la
 * app se puede dejar un plan en $0 o regalar miles de días.
 */
export class CreatePlatformSettings1747014500000 implements MigrationInterface {
  name = 'CreatePlatformSettings1747014500000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE platform_settings (
        id smallint PRIMARY KEY,
        trial_days integer NOT NULL,
        monthly_price_cop integer NOT NULL,
        annual_price_cop integer NOT NULL,
        agent_monthly_price_cop integer NOT NULL,
        version integer NOT NULL DEFAULT 1,
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT chk_platform_settings_singleton CHECK (id = 1),
        CONSTRAINT chk_platform_settings_trial_days CHECK (trial_days BETWEEN 1 AND 60),
        CONSTRAINT chk_platform_settings_monthly CHECK (monthly_price_cop BETWEEN 10000 AND 1000000),
        CONSTRAINT chk_platform_settings_annual CHECK (
          annual_price_cop BETWEEN 50000 AND 12000000
          AND annual_price_cop >= monthly_price_cop
          AND annual_price_cop < monthly_price_cop * 12
        ),
        CONSTRAINT chk_platform_settings_agent CHECK (agent_monthly_price_cop BETWEEN 10000 AND 1000000)
      )
    `);
    await queryRunner.query(`
      INSERT INTO platform_settings
        (id, trial_days, monthly_price_cop, annual_price_cop, agent_monthly_price_cop)
      VALUES (1, 7, 50000, 400000, 50000)
    `);
    await queryRunner.query(`
      CREATE TABLE platform_setting_changes (
        id bigserial PRIMARY KEY,
        version integer NOT NULL,
        previous_values jsonb NOT NULL,
        new_values jsonb NOT NULL,
        ip_address varchar(64),
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE platform_setting_changes');
    await queryRunner.query('DROP TABLE platform_settings');
  }
}

import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Cuánto tarda el agente en responder: `ai_usage_events.latency_ms` guarda la
 * duración de cada respuesta (de que arranca la IA a que termina). Sirve para
 * ver si una demora es de la IA o de otra etapa (el detalle va en el log
 * `agent_reply_timing`). Nulo en los eventos que no la miden.
 */
export class AiUsageLatency1747013900000 implements MigrationInterface {
  name = 'AiUsageLatency1747013900000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "ai_usage_events"
        ADD COLUMN IF NOT EXISTS "latency_ms" integer NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "ai_usage_events" DROP COLUMN IF EXISTS "latency_ms"`);
  }
}

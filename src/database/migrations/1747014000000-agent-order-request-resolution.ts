import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Tablero de pedidos del agente: la solicitud del cliente sobre un pedido ya
 * tomado ("cámbiame…") se puede marcar como ATENDIDA. Mientras no lo esté (o
 * si llega otra después), el pedido va en la columna "Cambios".
 *
 *   - `customer_request_resolved_at`: cuándo se atendió.
 *   - `customer_request_resolved_by_user_id`: quién (NULL = automático, p. ej.
 *     al editar o cobrar el ticket en el POS).
 */
export class AgentOrderRequestResolution1747014000000 implements MigrationInterface {
  name = 'AgentOrderRequestResolution1747014000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "sales_agent_orders"
        ADD COLUMN IF NOT EXISTS "customer_request_resolved_at" timestamptz NULL,
        ADD COLUMN IF NOT EXISTS "customer_request_resolved_by_user_id" bigint NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "sales_agent_orders"
        DROP COLUMN IF EXISTS "customer_request_resolved_by_user_id",
        DROP COLUMN IF EXISTS "customer_request_resolved_at"
    `);
  }
}

import type { QueryRunner } from 'typeorm';

import { AgentChats1747013700000 } from '../1747013700000-agent-chats';

/**
 * Agente → Chats: historial por conversación (multi-tenant, borra en cascada
 * con el negocio y con el chat), idempotencia por id externo y toma manual sin
 * vencimiento. Re-ejecutable.
 */
describe('AgentChats1747013700000', () => {
  const run = async (direction: 'up' | 'down') => {
    const query = jest.fn((_sql: string) => Promise.resolve([] as unknown[]));
    await new AgentChats1747013700000()[direction]({ query } as unknown as QueryRunner);
    return query.mock.calls.map((call) => String(call[0])).join('\n');
  };

  it('crea el enum de autores de forma re-ejecutable', async () => {
    const sql = await run('up');
    expect(sql).toMatch(
      /CREATE TYPE "sales_bot_message_author" AS ENUM \('customer', 'agent', 'human', 'system'\)/,
    );
    expect(sql).toMatch(/EXCEPTION WHEN duplicate_object THEN NULL/);
  });

  it('sales_bot_messages cuelga del negocio y del chat con borrado en cascada', async () => {
    const sql = await run('up');
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS "sales_bot_messages"/);
    expect(sql).toMatch(
      /fk_sales_bot_messages_company_id[\s\S]*REFERENCES "companies"[\s\S]*ON DELETE CASCADE/,
    );
    expect(sql).toMatch(
      /fk_sales_bot_messages_conversation_id[\s\S]*REFERENCES "sales_bot_conversations"[\s\S]*ON DELETE CASCADE/,
    );
    expect(sql).toMatch(/chk_sales_bot_messages_kind[\s\S]*'text', 'audio', 'notice'/);
  });

  it('un mismo mensaje del canal no se registra dos veces', async () => {
    const sql = await run('up');
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS "idx_sales_bot_messages_external_unique"[\s\S]*\("conversation_id", "external_message_id"\)[\s\S]*WHERE "external_message_id" IS NOT NULL/,
    );
  });

  it('la lista se ordena por último mensaje con índice', async () => {
    const sql = await run('up');
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS "last_message_at" timestamptz NULL/);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS "telegram_business_connection_id"/);
    expect(sql).toMatch(
      /idx_sales_bot_conversations_company_last_message[\s\S]*"last_message_at" DESC/,
    );
  });

  it('la toma manual no vence: paused_until pasa a nullable y el modo lo exige solo en auto', async () => {
    const sql = await run('up');
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS "mode" varchar\(16\) NOT NULL DEFAULT 'auto'/);
    expect(sql).toMatch(/ALTER COLUMN "paused_until" DROP NOT NULL/);
    expect(sql).toMatch(
      /chk_sales_bot_takeovers_mode[\s\S]*"mode" = 'auto' AND "paused_until" IS NOT NULL/,
    );
  });

  it('down: vence las tomas manuales antes de restaurar el NOT NULL y borra todo', async () => {
    const sql = await run('down');
    const fill = sql.indexOf('SET "paused_until" = now() WHERE "paused_until" IS NULL');
    const notNull = sql.indexOf('ALTER COLUMN "paused_until" SET NOT NULL');
    expect(fill).toBeGreaterThanOrEqual(0);
    expect(notNull).toBeGreaterThan(fill);
    expect(sql).toMatch(/DROP TABLE IF EXISTS "sales_bot_messages"/);
    expect(sql).toMatch(/DROP TYPE IF EXISTS "sales_bot_message_author"/);
  });
});

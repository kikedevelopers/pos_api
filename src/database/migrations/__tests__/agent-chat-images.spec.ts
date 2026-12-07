import type { QueryRunner } from 'typeorm';

import { AgentChatImages1747013800000 } from '../1747013800000-agent-chat-images';

describe('AgentChatImages1747013800000', () => {
  const run = async (direction: 'up' | 'down') => {
    const query = jest.fn((_sql: string) => Promise.resolve([] as unknown[]));
    await new AgentChatImages1747013800000()[direction]({ query } as unknown as QueryRunner);
    return query.mock.calls.map((call) => String(call[0])).join('\n');
  };

  it('agrega ruta de la foto y producto, de forma re-ejecutable', async () => {
    const sql = await run('up');
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS "media_path" varchar\(512\) NULL/);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS "product_id" bigint NULL/);
  });

  it('el tipo de mensaje admite image', async () => {
    const sql = await run('up');
    expect(sql).toMatch(/DROP CONSTRAINT IF EXISTS "chk_sales_bot_messages_kind"/);
    expect(sql).toMatch(/CHECK \("kind" IN \('text', 'audio', 'notice', 'image'\)\)/);
  });

  it('índice parcial para no repetir la misma foto en el chat', async () => {
    const sql = await run('up');
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS "idx_sales_bot_messages_conversation_product_image"[\s\S]*WHERE "kind" = 'image'/,
    );
  });

  it('down: las fotos vuelven a texto antes de restaurar el CHECK y se quitan las columnas', async () => {
    const sql = await run('down');
    const update = sql.indexOf(`SET "kind" = 'text' WHERE "kind" = 'image'`);
    const check = sql.indexOf(`CHECK ("kind" IN ('text', 'audio', 'notice'))`);
    expect(update).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(update);
    expect(sql).toMatch(/DROP COLUMN IF EXISTS "media_path"/);
  });
});

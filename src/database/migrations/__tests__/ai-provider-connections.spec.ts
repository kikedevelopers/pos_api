import type { QueryRunner } from 'typeorm';

import { AiProviderConnections1747014100000 } from '../1747014100000-ai-provider-connections';

describe('AiProviderConnections1747014100000', () => {
  const run = async (direction: 'up' | 'down') => {
    const query = jest.fn((_sql: string) => Promise.resolve([] as unknown[]));
    await new AiProviderConnections1747014100000()[direction]({ query } as unknown as QueryRunner);
    return query.mock.calls.map((call) => String(call[0])).join('\n');
  };

  it('crea la tabla re-ejecutable, ligada a companies con borrado en cascada', async () => {
    const sql = await run('up');
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS "ai_provider_connections"/);
    expect(sql).toMatch(/REFERENCES "companies"\("id"\) ON DELETE CASCADE/);
    expect(sql).toMatch(/CHECK \("provider" IN \('gemini', 'openai', 'anthropic'\)\)/);
    expect(sql).toMatch(/"api_key_ciphertext" text NOT NULL/);
    expect(sql).toMatch(/"is_active" boolean NOT NULL DEFAULT true/);
  });

  it('una sola conexión por negocio (índice único)', async () => {
    expect(await run('up')).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS "idx_ai_provider_connections_company_unique"\s+ON "ai_provider_connections" \("company_id"\)/,
    );
  });

  it('down elimina la tabla', async () => {
    expect(await run('down')).toMatch(/DROP TABLE IF EXISTS "ai_provider_connections"/);
  });
});

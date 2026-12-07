import type { QueryRunner } from 'typeorm';

import { AiUsageLatency1747013900000 } from '../1747013900000-ai-usage-latency';

describe('AiUsageLatency1747013900000', () => {
  const run = async (direction: 'up' | 'down') => {
    const query = jest.fn((_sql: string) => Promise.resolve([] as unknown[]));
    await new AiUsageLatency1747013900000()[direction]({ query } as unknown as QueryRunner);
    return query.mock.calls.map((call) => String(call[0])).join('\n');
  };

  it('agrega latency_ms nullable, de forma re-ejecutable', async () => {
    expect(await run('up')).toMatch(
      /ALTER TABLE "ai_usage_events"\s+ADD COLUMN IF NOT EXISTS "latency_ms" integer NULL/,
    );
  });

  it('down quita la columna', async () => {
    expect(await run('down')).toMatch(/DROP COLUMN IF EXISTS "latency_ms"/);
  });
});

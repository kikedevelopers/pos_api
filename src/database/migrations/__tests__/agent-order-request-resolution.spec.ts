import type { QueryRunner } from 'typeorm';

import { AgentOrderRequestResolution1747014000000 } from '../1747014000000-agent-order-request-resolution';

describe('AgentOrderRequestResolution1747014000000', () => {
  const run = async (direction: 'up' | 'down') => {
    const query = jest.fn((_sql: string) => Promise.resolve([] as unknown[]));
    await new AgentOrderRequestResolution1747014000000()[direction]({
      query,
    } as unknown as QueryRunner);
    return query.mock.calls.map((call) => String(call[0])).join('\n');
  };

  it('agrega cuándo y quién atendió la solicitud, re-ejecutable', async () => {
    const sql = await run('up');
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS "customer_request_resolved_at" timestamptz NULL/);
    expect(sql).toMatch(
      /ADD COLUMN IF NOT EXISTS "customer_request_resolved_by_user_id" bigint NULL/,
    );
  });

  it('down quita ambas columnas', async () => {
    const sql = await run('down');
    expect(sql).toMatch(/DROP COLUMN IF EXISTS "customer_request_resolved_at"/);
    expect(sql).toMatch(/DROP COLUMN IF EXISTS "customer_request_resolved_by_user_id"/);
  });
});

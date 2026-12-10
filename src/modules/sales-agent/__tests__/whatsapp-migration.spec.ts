import type { QueryRunner } from 'typeorm';

import { WhatsappMetaConnection1747014200000 } from '@/database/migrations/1747014200000-whatsapp-meta-connection';

const run = async (direction: 'up' | 'down'): Promise<string> => {
  const statements: string[] = [];
  const runner = {
    query: jest.fn((sql: string) => {
      statements.push(sql);
      return Promise.resolve();
    }),
  } as unknown as QueryRunner;
  await new WhatsappMetaConnection1747014200000()[direction](runner);
  return statements.join('\n');
};

describe('migración de la conexión de WhatsApp', () => {
  it('la tabla nueva tiene `id`: la exportación por negocio ordena por él', async () => {
    const sql = await run('up');
    expect(sql).toContain('"id" BIGSERIAL PRIMARY KEY');
  });

  it('un contacto es único por negocio (lo exige el upsert de la ventana)', async () => {
    const sql = await run('up');
    expect(sql).toMatch(/CREATE UNIQUE INDEX[\s\S]+\("company_id", "phone"\)/);
  });

  it('se puede revertir', async () => {
    const sql = await run('down');
    expect(sql).toContain('DROP TABLE IF EXISTS "whatsapp_contact_windows"');
    expect(sql).toContain('DROP COLUMN IF EXISTS "whatsapp_connected_at"');
  });
});

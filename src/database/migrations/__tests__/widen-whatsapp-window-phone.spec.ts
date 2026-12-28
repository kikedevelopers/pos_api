import type { QueryRunner } from 'typeorm';
import { WidenWhatsappWindowPhone1747015500000 } from '../1747015500000-widen-whatsapp-window-phone';

const run = async (direction: 'up' | 'down') => {
  const query = jest.fn(async (_sql: string): Promise<void> => undefined);
  const migration = new WidenWhatsappWindowPhone1747015500000();
  await migration[direction]({ query } as unknown as QueryRunner);
  return query.mock.calls.map(([sql]) => sql).join('\n');
};

describe('WidenWhatsappWindowPhone', () => {
  it('up: amplía la columna sin borrar datos', async () => {
    const sql = await run('up');
    expect(sql).toContain('TYPE varchar(160)');
    expect(sql).not.toMatch(/DELETE|DROP/);
  });

  it('down: quita solo lo que no cabe antes de reducir', async () => {
    const sql = await run('down');
    expect(sql).toContain('length("phone") > 20');
    expect(sql.indexOf('DELETE')).toBeLessThan(sql.indexOf('TYPE varchar(20)'));
  });
});

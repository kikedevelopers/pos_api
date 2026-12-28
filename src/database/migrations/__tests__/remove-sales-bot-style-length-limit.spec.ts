import type { QueryRunner } from 'typeorm';
import { RemoveSalesBotStyleLengthLimit1747015400000 } from '../1747015400000-remove-sales-bot-style-length-limit';

const run = async (direction: 'up' | 'down') => {
  const query = jest.fn(async (_sql: string): Promise<void> => undefined);
  const migration = new RemoveSalesBotStyleLengthLimit1747015400000();
  await migration[direction]({ query } as unknown as QueryRunner);
  return query.mock.calls.map(([sql]) => sql).join('\n');
};

describe('RemoveSalesBotStyleLengthLimit', () => {
  it('up: quita solo la restricción de longitud del estilo, sin tocar datos', async () => {
    const sql = await run('up');
    expect(sql).toContain('DROP CONSTRAINT IF EXISTS "chk_sales_bot_settings_style_len"');
    expect(sql).not.toMatch(/payment_instructions|DROP COLUMN|UPDATE|DELETE/);
  });

  it('down: repone el tope sin validar ni recortar los textos ya guardados', async () => {
    const sql = await run('down');
    expect(sql).toContain('ADD CONSTRAINT "chk_sales_bot_settings_style_len"');
    expect(sql).toContain('NOT VALID');
    expect(sql).not.toMatch(/UPDATE|DELETE/);
  });
});

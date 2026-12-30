import type { QueryRunner } from 'typeorm';

import { AddProductFkIndexes1747015700000 } from '../1747015700000-add-product-fk-indexes';

const run = async (direction: 'up' | 'down'): Promise<string[]> => {
  const query = jest.fn((_sql: string) => Promise.resolve());
  await new AddProductFkIndexes1747015700000()[direction]({ query } as unknown as QueryRunner);
  return query.mock.calls.map(([sql]) => sql);
};

describe('AddProductFkIndexes', () => {
  it.each([
    ['sale_invoice_lines', 'product_id'],
    ['purchase_lines', 'product_id'],
    ['credit_note_lines', 'product_id'],
    ['inventory_movements', 'product_id'],
    ['product_price_history', 'product_id'],
    ['inventory_shares', 'product_id'],
    ['product_variants', 'product_id'],
    ['sale_invoice_lines', 'product_price_id'],
    ['sale_invoice_lines', 'variant_id'],
    ['credit_note_lines', 'variant_id'],
  ])('indexa %s.%s', async (table, column) => {
    const sql = await run('up');
    expect(sql).toContain(
      `CREATE INDEX IF NOT EXISTS "idx_${table}_${column}" ON "${table}" ("${column}")`,
    );
  });

  it('revierte exactamente los índices que creó', async () => {
    const created = (await run('up')).map((s) => /"(idx_\w+)"/.exec(s)?.[1]);
    const dropped = (await run('down')).map((s) => /"(idx_\w+)"/.exec(s)?.[1]);
    expect(dropped).toEqual(created);
  });
});

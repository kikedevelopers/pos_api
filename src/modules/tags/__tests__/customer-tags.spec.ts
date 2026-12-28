import { BadRequestException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

import { fetchCustomerTags, replaceCustomerTags } from '../internal/customer-tags';

const managerWith = (validIds: number[], rows: unknown[] = []) => {
  const query = jest.fn((sql: string) => {
    if (sql.includes('SELECT id FROM tags')) {
      return Promise.resolve(validIds.map((id) => ({ id: String(id) })));
    }
    return Promise.resolve(sql.includes('SELECT ct.customer_id') ? rows : []);
  });
  return { manager: { query } as unknown as EntityManager, query };
};

const statements = (query: jest.Mock): string[] =>
  query.mock.calls.map(([sql]) => String(sql).trim().split(' ')[0]);

describe('replaceCustomerTags', () => {
  it('valida, borra e inserta sin repetidos', async () => {
    const { manager, query } = managerWith([4, 7]);
    await replaceCustomerTags(manager, 10, [4, 7, 4], 1);
    expect(statements(query)).toEqual(['SELECT', 'SELECT', 'DELETE', 'INSERT']);
    expect(query).toHaveBeenNthCalledWith(1, expect.any(String), ['1', 'CUSTOMER', [4, 7]]);
    expect(query).toHaveBeenNthCalledWith(4, expect.any(String), ['10', [4, 7]]);
  });

  it('con lista vacía solo quita las activas', async () => {
    const { manager, query } = managerWith([]);
    await replaceCustomerTags(manager, 10, [], 1);
    expect(statements(query)).toEqual(['SELECT', 'DELETE']);
    expect(query.mock.calls[0][0]).toContain('FOR NO KEY UPDATE');
    expect(query.mock.calls[1][0]).toContain('t.is_archived = false');
  });

  it('rechaza etiquetas ajenas, archivadas o de productos sin tocar nada', async () => {
    const { manager, query } = managerWith([4]);
    await expect(replaceCustomerTags(manager, 10, [4, 99], 1)).rejects.toThrow(BadRequestException);
    expect(statements(query)).toEqual(['SELECT']);
  });
});

describe('fetchCustomerTags', () => {
  it('agrupa por cliente con ids numéricos', async () => {
    const { manager } = managerWith(
      [],
      [
        { customer_id: '10', id: '4', name: 'Mayorista' },
        { customer_id: '10', id: '7', name: 'Redes' },
        { customer_id: '11', id: '4', name: 'Mayorista' },
      ],
    );
    const tags = await fetchCustomerTags(manager, ['10', '11', '12'], 1);
    expect(tags.get('10')).toEqual([
      { id: 4, name: 'Mayorista' },
      { id: 7, name: 'Redes' },
    ]);
    expect(tags.get('11')).toHaveLength(1);
    expect(tags.get('12')).toBeUndefined();
  });

  it('sin clientes no consulta', async () => {
    const { manager, query } = managerWith([]);
    expect((await fetchCustomerTags(manager, [], 1)).size).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });
});

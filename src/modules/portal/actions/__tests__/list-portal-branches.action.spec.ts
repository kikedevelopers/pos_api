import { ListPortalBranchesAction } from '../list-portal-branches.action';

const created = new Date('2026-06-01T12:00:00.000Z');

function build(rows: { id: string; name: string; created_at: Date }[]) {
  const qb = {
    innerJoin: jest.fn(),
    where: jest.fn(),
    orderBy: jest.fn(),
    addOrderBy: jest.fn(),
    getMany: jest.fn().mockResolvedValue(rows),
  };
  for (const step of [qb.innerJoin, qb.where, qb.orderBy, qb.addOrderBy]) {
    step.mockReturnValue(qb);
  }
  const action = new ListPortalBranchesAction({ createQueryBuilder: () => qb } as never);
  return { action, qb };
}

describe('ListPortalBranchesAction', () => {
  it('marca la principal y devuelve las sucursales', async () => {
    const { action } = build([
      { id: '42', name: 'Principal', created_at: created },
      { id: '43', name: 'La 28', created_at: created },
    ]);

    await expect(action.execute(7, 42)).resolves.toEqual([
      { id: 42, name: 'Principal', created_at: created.toISOString(), is_main: true },
      { id: 43, name: 'La 28', created_at: created.toISOString(), is_main: false },
    ]);
  });

  it('solo mira companies de las que el usuario del token es miembro', async () => {
    const { action, qb } = build([]);

    await expect(action.execute(7, 42)).resolves.toEqual([]);
    expect(qb.innerJoin).toHaveBeenCalledWith(
      expect.anything(),
      'cm',
      expect.stringContaining('cm.user_id = :userId'),
      { userId: '7' },
    );
    expect(qb.where).toHaveBeenCalledWith(expect.any(String), { companyId: '42' });
  });
});

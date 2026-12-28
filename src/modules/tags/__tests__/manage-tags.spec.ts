import { ConflictException, NotFoundException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { QueryFailedError } from 'typeorm';

import { FindTagsAction } from '../actions/find-tags.action';
import { SetTagArchivedAction } from '../actions/set-tag-archived.action';
import { UpdateTagAction } from '../actions/update-tag.action';
import { TagScope } from '../entities/tag.entity';

const tag = { id: '4', company_id: '1', scope: 'CUSTOMER', name: 'VIP', is_archived: false };

const setup = (found: object | null = tag, update: jest.Mock = jest.fn()) => {
  const manager = {
    findOne: jest.fn(() => Promise.resolve(found)),
    find: jest.fn(() => Promise.resolve([tag])),
    update,
  };
  return { manager, source: { manager } as unknown as DataSource };
};

const duplicate = new QueryFailedError(
  'UPDATE',
  [],
  Object.assign(new Error('duplicate'), { constraint: 'idx_tags_company_scope_name_unique' }),
);

describe('UpdateTagAction', () => {
  it('renombra la de la company', async () => {
    const { manager, source } = setup();
    await expect(new UpdateTagAction(source).execute(4, 'Oro', 1)).resolves.toEqual({
      id: 4,
      name: 'Oro',
      is_archived: false,
    });
    expect(manager.update).toHaveBeenCalledWith(expect.anything(), { id: '4' }, { name: 'Oro' });
    expect(manager.findOne).toHaveBeenCalledWith(expect.anything(), {
      where: expect.objectContaining({ id: '4', company_id: '1' }),
    });
  });

  it.each([
    ['no existe o es ajena', null],
    ['está archivada', { ...tag, is_archived: true }],
  ])('404 si %s', async (_case, found) => {
    const { manager, source } = setup(found);
    await expect(new UpdateTagAction(source).execute(4, 'Oro', 1)).rejects.toThrow(
      NotFoundException,
    );
    expect(manager.update).not.toHaveBeenCalled();
  });

  it('409 si el nombre ya existe', async () => {
    const { source } = setup(
      tag,
      jest.fn(() => Promise.reject(duplicate)),
    );
    await expect(new UpdateTagAction(source).execute(4, 'Oro', 1)).rejects.toThrow(
      ConflictException,
    );
  });
});

describe('SetTagArchivedAction', () => {
  it.each([[true], [false]])('deja is_archived = %s', async (flag) => {
    const { manager, source } = setup();
    const result = await new SetTagArchivedAction(source).execute(4, flag, 1);
    expect(result.is_archived).toBe(flag);
    expect(manager.update).toHaveBeenCalledWith(
      expect.anything(),
      { id: '4' },
      { is_archived: flag },
    );
  });

  it('404 si no es de la company', async () => {
    const { source } = setup(null);
    await expect(new SetTagArchivedAction(source).execute(4, true, 1)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('409 al restaurar un nombre que ya está en uso', async () => {
    const { source } = setup(
      { ...tag, is_archived: true },
      jest.fn(() => Promise.reject(duplicate)),
    );
    await expect(new SetTagArchivedAction(source).execute(4, false, 1)).rejects.toThrow(
      ConflictException,
    );
  });
});

describe('FindTagsAction con archivadas', () => {
  it('no filtra por estado', async () => {
    const { manager, source } = setup();
    await new FindTagsAction(source).execute(TagScope.CUSTOMER, 1, true);
    expect(manager.find).toHaveBeenCalledWith(expect.anything(), {
      where: { company_id: '1', scope: 'CUSTOMER' },
      order: { name: 'ASC' },
    });
  });
});

import { ConflictException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { DataSource } from 'typeorm';
import { QueryFailedError } from 'typeorm';

import { CreateTagAction } from '../actions/create-tag.action';
import { FindTagsAction } from '../actions/find-tags.action';
import { CreateTagDto } from '../dto/create-tag.dto';
import { TagScope } from '../entities/tag.entity';

const actor = { id: 5, fullName: 'Ana Ruiz' };
const dto = { name: 'Mayorista', scope: TagScope.CUSTOMER };

const sourceWith = (save: jest.Mock) => {
  const create = jest.fn((_entity: unknown, input: object) => input);
  return { source: { manager: { create, save } } as unknown as DataSource, create };
};

const uniqueViolation = (constraint: string) =>
  new QueryFailedError('INSERT', [], Object.assign(new Error('duplicate'), { constraint }));

describe('CreateTagAction', () => {
  it('toma company y autor del contexto', async () => {
    const save = jest.fn((_e: unknown, tag: object) => Promise.resolve({ ...tag, id: '4' }));
    const { source, create } = sourceWith(save);
    await expect(new CreateTagAction(source).execute(dto, 1, actor)).resolves.toEqual({
      id: 4,
      name: 'Mayorista',
      is_archived: false,
    });
    expect(create.mock.calls[0][1]).toMatchObject({
      company_id: '1',
      scope: 'CUSTOMER',
      created_by: 'Ana Ruiz',
      created_by_id: '5',
    });
  });

  it('409 si el nombre ya existe', async () => {
    const save = jest.fn(() =>
      Promise.reject(uniqueViolation('idx_tags_company_scope_name_unique')),
    );
    await expect(
      new CreateTagAction(sourceWith(save).source).execute(dto, 1, actor),
    ).rejects.toThrow(ConflictException);
  });

  it('propaga cualquier otro error', async () => {
    const save = jest.fn(() => Promise.reject(uniqueViolation('pk_tags')));
    await expect(
      new CreateTagAction(sourceWith(save).source).execute(dto, 1, actor),
    ).rejects.toThrow(QueryFailedError);
  });
});

describe('FindTagsAction', () => {
  it('filtra por company, ámbito y activas', async () => {
    const find = jest.fn(() =>
      Promise.resolve([{ id: '4', name: 'Mayorista', is_archived: false }]),
    );
    const source = { manager: { find } } as unknown as DataSource;
    await expect(new FindTagsAction(source).execute(TagScope.CUSTOMER, 1)).resolves.toEqual([
      { id: 4, name: 'Mayorista', is_archived: false },
    ]);
    expect(find).toHaveBeenCalledWith(expect.anything(), {
      where: { company_id: '1', scope: 'CUSTOMER', is_archived: false },
      order: { name: 'ASC' },
    });
  });
});

describe('CreateTagDto', () => {
  const errorsFor = async (input: object) =>
    (await validate(plainToInstance(CreateTagDto, input))).map((e) => e.property);

  it('limpia espacios del nombre', () => {
    expect(plainToInstance(CreateTagDto, { name: '  Al   por mayor ' }).name).toBe('Al por mayor');
  });

  it('acepta una etiqueta de cliente', async () => {
    await expect(errorsFor(dto)).resolves.toEqual([]);
  });

  it.each([
    [{ name: '   ', scope: 'CUSTOMER' }, 'name'],
    [{ name: 'x'.repeat(41), scope: 'CUSTOMER' }, 'name'],
    [{ name: 'VIP', scope: 'PRODUCT' }, 'scope'],
    [{ name: 'VIP' }, 'scope'],
  ])('rechaza %j', async (input, property) => {
    await expect(errorsFor(input)).resolves.toContain(property);
  });
});

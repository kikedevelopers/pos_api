import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DataSource, type EntityManager } from 'typeorm';

import { AttachCustomerTagsAction } from '../actions/attach-customer-tags.action';
import { CreateCustomerAction } from '../actions/create-customer.action';
import { UpdateCustomerAction } from '../actions/update-customer.action';
import { CustomersService } from '../customers.service';
import { CreateCustomerDto } from '../dto/create-customer.dto';
import { toCustomerResponseDto } from '../dto/customer-response.dto';
import type { Customer } from '../entities/customer.entity';

const existing = { id: '10', company_id: '1', name: 'Alonso' } as Customer;

const setup = () => {
  const query = jest.fn((sql: string) =>
    Promise.resolve(sql.includes('SELECT id FROM tags') ? [{ id: '4' }] : []),
  );
  const manager = {
    query,
    create: jest.fn((_e: unknown, input: object) => input),
    save: jest.fn((_e: unknown, input: object) => Promise.resolve({ ...input, id: '10' })),
    findOne: jest.fn(() => Promise.resolve(existing)),
    update: jest.fn(),
  } as unknown as EntityManager;
  const source = {
    query,
    transaction: (work: (m: EntityManager) => unknown) => work(manager),
  } as unknown as DataSource;
  const writes = () => query.mock.calls.filter(([sql]) => /customer_tags/.test(String(sql))).length;
  return { source, manager, query, writes };
};

const actor = { id: 5, fullName: 'Ana' };

describe('etiquetas al crear y editar clientes', () => {
  it('al crear con etiquetas las guarda', async () => {
    const { source, writes } = setup();
    await new CreateCustomerAction(source).execute({ name: 'A', tag_ids: [4] }, 1, actor);
    expect(writes()).toBe(2);
  });

  it.each([[undefined], [[]]])('al crear con %j no toca el puente', async (tag_ids) => {
    const { source, writes } = setup();
    await new CreateCustomerAction(source).execute({ name: 'A', tag_ids }, 1, actor);
    expect(writes()).toBe(0);
  });

  it('al editar solo etiquetas las reemplaza sin actualizar el perfil', async () => {
    const { source, manager, writes } = setup();
    await new UpdateCustomerAction(source).execute(10, { tag_ids: [4] }, 1);
    expect(writes()).toBe(2);
    expect(manager.update).not.toHaveBeenCalled();
  });

  it('al editar con [] las quita', async () => {
    const { source, writes } = setup();
    await new UpdateCustomerAction(source).execute(10, { tag_ids: [] }, 1);
    expect(writes()).toBe(1);
  });

  it('al editar sin tag_ids no las toca', async () => {
    const { source, writes } = setup();
    await new UpdateCustomerAction(source).execute(10, { name: 'B' }, 1);
    expect(writes()).toBe(0);
  });
});

describe('respuesta del cliente', () => {
  const base = { ...existing, category_id: null, created_at: new Date() } as Customer;

  it('cuelga las etiquetas y deja [] a quien no tiene', async () => {
    const query = jest.fn(() => Promise.resolve([{ customer_id: '10', id: '4', name: 'VIP' }]));
    const attach = new AttachCustomerTagsAction({ query } as unknown as DataSource);
    const [first, second] = await attach.execute([{ ...base }, { ...base, id: '11' }], 1);
    expect(toCustomerResponseDto(first).tags).toEqual([{ id: 4, name: 'VIP' }]);
    expect(toCustomerResponseDto(second).tags).toEqual([]);
  });

  it('sin cargar etiquetas proyecta []', () => {
    expect(toCustomerResponseDto({ ...base, tags: undefined }).tags).toEqual([]);
  });
});

describe('tag_ids en el DTO', () => {
  const invalid = async (tag_ids: unknown) => {
    const errors = await validate(plainToInstance(CreateCustomerDto, { name: 'A', tag_ids }));
    return errors.some((e) => e.property === 'tag_ids');
  };

  it.each([[[1, 2]], [[]], [undefined]])('acepta %j', async (value) => {
    await expect(invalid(value)).resolves.toBe(false);
  });

  it.each([
    [null],
    ['1'],
    [[0]],
    [[-1]],
    [[1.5]],
    [['1']],
    [Array.from({ length: 21 }, (_, i) => i + 1)],
  ])('rechaza %j', async (value) => {
    await expect(invalid(value)).resolves.toBe(true);
  });
});

describe('CustomersService adjunta etiquetas', () => {
  const action = (result: unknown) => ({ execute: jest.fn(() => Promise.resolve(result)) });
  const attach = action(undefined);
  const customer = { ...existing };
  const one = action(customer);
  const service = new CustomersService(
    ...([
      action([customer]),
      one,
      one,
      one,
      null,
      null,
      null,
      one,
      null,
      null,
      attach,
    ] as unknown as ConstructorParameters<typeof CustomersService>),
  );

  beforeEach(() => {
    attach.execute.mockReset().mockResolvedValue([customer] as never);
  });

  it.each([
    ['findOne', () => service.findOne(10, 1)],
    ['create', () => service.create({ name: 'A' }, 1, actor)],
    ['update', () => service.update(10, {}, 1)],
    ['archive', () => service.archive(10, true, 1)],
  ])('en %s', async (_name, call) => {
    await expect(call()).resolves.toBe(customer);
    expect(attach.execute).toHaveBeenCalledWith([customer], 1);
  });

  it('en el listado', async () => {
    await service.findAll(1);
    expect(attach.execute).toHaveBeenCalledWith([customer], 1);
  });
});

describe('categoría archivada que el cliente ya tiene', () => {
  const run = async (category_id: number) => {
    const manager = {
      findOne: jest.fn((entity: { name: string }) =>
        Promise.resolve(
          entity.name === 'Customer'
            ? { ...existing, category_id: '3' }
            : { id: String(category_id), is_archived: true },
        ),
      ),
      update: jest.fn(),
    };
    const source = {
      transaction: (work: (m: unknown) => unknown) => work(manager),
    } as unknown as DataSource;
    await new UpdateCustomerAction(source).execute(10, { name: 'B', category_id }, 1);
    return manager;
  };

  it('no impide editar otros datos', async () => {
    const manager = await run(3);
    expect(manager.update).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      name: 'B',
    });
  });

  it('asignar OTRA archivada sigue prohibido', async () => {
    await expect(run(8)).rejects.toThrow('archivada');
  });
});

import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { NotFoundException } from '@nestjs/common';

import type { AuthUser } from '@/common/types/jwt-payload.type';

import { ListShareableQueryDto, SendTeamMessageDto } from '../dto/team-chat.dto';
import { SharedDocumentViewer, withoutProfit } from '../internal/shared-document-viewer';

jest.mock('@/modules/sales/dto/sale-response.dto', () => ({
  toSaleResponseDto: () => ({
    total: 1000,
    cost: 400,
    profit: 600,
    margin: 60,
    lines: [{ id: 1, total: 1000, unitCost: 400 }],
    documents: [{ cost: 1 }],
  }),
}));

const errorsOf = async (cls: new () => object, value: object): Promise<number> =>
  (await validate(plainToInstance(cls, value) as object)).length;

describe('validación al compartir', () => {
  const message = (document: unknown) => ({ client_message_id: 'abcdefgh1', document });

  it('acepta los cuatro tipos', async () => {
    for (const kind of ['SALE', 'ORDER', 'CREDIT', 'PURCHASE']) {
      expect(await errorsOf(SendTeamMessageDto, message({ kind, id: 1 }))).toBe(0);
      expect(await errorsOf(ListShareableQueryDto, { kind })).toBe(0);
    }
  });

  it.each([{ kind: 'LOAN', id: 1 }, { kind: 'SALE', id: 0 }, { kind: 'SALE' }, 'SALE'])(
    'rechaza %p',
    async (document) => {
      expect(await errorsOf(SendTeamMessageDto, message(document))).toBeGreaterThan(0);
    },
  );

  it('rechaza listar sin tipo, con búsqueda enorme o cursor inválido', async () => {
    expect(await errorsOf(ListShareableQueryDto, {})).toBeGreaterThan(0);
    expect(await errorsOf(ListShareableQueryDto, { kind: 'SALE', q: 'a'.repeat(101) })).toBe(1);
    expect(await errorsOf(ListShareableQueryDto, { kind: 'SALE', before_id: 'x' })).toBe(1);
  });
});

describe('withoutProfit', () => {
  it('pone en cero costos y ganancias a cualquier profundidad y respeta lo demás', () => {
    const date = new Date();
    expect(
      withoutProfit({ total: 5, unitCost: 2, lines: [{ profit: 3, name: 'x' }], date, n: null }),
    ).toEqual({ total: 5, unitCost: 0, lines: [{ profit: 0, name: 'x' }], date, n: null });
  });
});

describe('SharedDocumentViewer', () => {
  const actor = { user_id: 5, type: 'employee', company_id: 1 } as AuthUser;
  const notes = [{ id: '1' }];
  const build = (options: {
    row?: boolean;
    canViewProfit?: boolean;
    creditNotes?: unknown[];
    permissions?: string[];
    createdBy?: string;
  }) => {
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('FROM team_messages')) {
        return options.row === false
          ? []
          : [{ shared_document: { kind: 'SALE', id: 8, company_id: 2 } }];
      }
      if (sql.includes('FROM companies')) {
        return [{ name: 'Sucursal' }];
      }
      return [{ can_view_profit: options.canViewProfit ?? false }];
    });
    const sales = {
      findOne: jest.fn(async () => ({
        creditNotes: options.creditNotes ?? [],
        sale: { created_by_id: options.createdBy ?? '77', assigned_to_user_id: null },
      })),
      getConsolidated: jest.fn(async () => ({
        total: 700,
        cost: 300,
        profit: 400,
        margin: 57,
        lines: [{ name: 'neto', total: 700 }],
      })),
    };
    const directory = {
      read: jest.fn(async () => ({ root_company_id: 1, members: [{ user_id: 5 }] })),
    };
    const viewer = new SharedDocumentViewer(
      { query } as never,
      directory as never,
      sales as never,
      {} as never,
      { execute: async () => options.permissions ?? [] } as never,
    );
    return { viewer, sales, query, directory };
  };

  it('lee la venta en SU sucursal y, con notas, muestra el neto', async () => {
    const { viewer, sales } = build({ creditNotes: notes, canViewProfit: true });

    const detail = await viewer.open(actor, 1, 3);

    expect(sales.findOne).toHaveBeenCalledWith(8, 2);
    expect(detail.has_notes).toBe(true);
    expect(detail.sale).toMatchObject({ total: 700, profit: 400, documents: [] });
    expect(detail.company).toEqual({ name: 'Sucursal' });
  });

  it('sin permiso de ganancia no viajan costos', async () => {
    const { viewer } = build({});

    const detail = await viewer.open(actor, 1, 3);

    expect(detail.has_notes).toBe(false);
    expect(detail.sale).toMatchObject({ total: 1000, cost: 0, profit: 0, margin: 0 });
    expect(detail.sale!.lines[0]).toMatchObject({ unitCost: 0 });
  });

  it('solo se puede gestionar lo de la propia sucursal y al alcance de esa persona', async () => {
    const manage = async (options: Parameters<typeof build>[0], company: number) =>
      (await build(options).viewer.open(actor, company, 3)).can_manage;

    // La venta compartida es de la sucursal 2.
    expect(await manage({ permissions: ['canViewAllSales'] }, 2)).toBe(true);
    expect(await manage({ createdBy: '5' }, 2)).toBe(true);
    expect(await manage({}, 2)).toBe(false);
    expect(await manage({ permissions: ['canViewAllSales'], createdBy: '5' }, 1)).toBe(false);
  });

  it('sin el mensaje, o sin ser del equipo, no consulta ventas', async () => {
    const missing = build({ row: false });
    await expect(missing.viewer.open(actor, 1, 3)).rejects.toBeInstanceOf(NotFoundException);
    expect(missing.sales.findOne).not.toHaveBeenCalled();

    const outsider = build({});
    await expect(outsider.viewer.open({ ...actor, user_id: 99 }, 1, 3)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(outsider.query).not.toHaveBeenCalled();
  });
});

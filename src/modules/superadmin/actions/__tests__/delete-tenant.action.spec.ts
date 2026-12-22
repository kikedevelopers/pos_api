import { BadRequestException, NotFoundException } from '@nestjs/common';

import { DeleteTenantAction } from '../delete-tenant.action';

// ---------------------------------------------------------------------------
// Borrado COMPLETO de un tenant: confirmación por nombre, sucursales
// arrastradas, purga explícita (no cascada) y limpieza fuera de la BD.
// La purga en sí se prueba en `tenant-purge.service.spec.ts` y, contra
// Postgres real, en `test/superadmin-delete-tenant.e2e-spec.ts`.
// ---------------------------------------------------------------------------

interface Options {
  company: Record<string, unknown> | null;
  /** Sucursales que devuelve la consulta por owner. */
  branchIds?: string[];
  purgeError?: Error;
  imagesError?: Error;
  telegramError?: Error;
}

function build(opts: Options) {
  const query = jest.fn((sql: string, _params?: unknown[]) => {
    if (sql.includes('company_members')) {
      return Promise.resolve((opts.branchIds ?? []).map((id) => ({ id })));
    }
    return Promise.resolve([]);
  });
  const qb = {
    setLock: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    getOne: jest.fn().mockResolvedValue(opts.company),
  };
  const manager = {
    getRepository: () => ({ createQueryBuilder: () => qb }),
    query,
  };
  const dataSource = {
    transaction: jest.fn((cb: (m: unknown) => Promise<unknown>) => cb(manager)),
  };
  const purge = jest.fn((_m: unknown, ids: string[]) =>
    opts.purgeError
      ? Promise.reject(opts.purgeError)
      : Promise.resolve({ deleted_by_table: { companies: ids.length }, deleted_rows: 42 }),
  );
  const removeAllForCompany = jest.fn((_id: number) =>
    opts.imagesError ? Promise.reject(opts.imagesError) : Promise.resolve(),
  );
  const removeChatMedia = jest.fn((_id: number) => Promise.resolve());
  const refresh = jest.fn((_id: number) =>
    opts.telegramError ? Promise.reject(opts.telegramError) : Promise.resolve(),
  );
  const action = new DeleteTenantAction(
    dataSource as never,
    { removeAllForCompany, removeChatMedia } as never,
    { purge } as never,
    { refresh } as never,
  );
  return { action, query, qb, dataSource, purge, removeAllForCompany, removeChatMedia, refresh };
}

const PRINCIPAL = { id: '8', name: 'Esencia & Grano', is_branch: false };
const SUCURSAL = { id: '12', name: 'Esencia & Grano Sur', is_branch: true };

describe('DeleteTenantAction', () => {
  describe('guardas antes de borrar', () => {
    it('404 si la company no existe (no abre el camino destructivo)', async () => {
      const { action, purge } = build({ company: null });

      await expect(action.execute(999, 'Lo que sea')).rejects.toBeInstanceOf(NotFoundException);
      expect(purge).not.toHaveBeenCalled();
    });

    it.each([
      ['otro nombre', 'Otro negocio'],
      ['vacío', ''],
      ['mayúsculas distintas', 'esencia & grano'],
      ['nombre parcial', 'Esencia'],
    ])('400 si la confirmación no coincide (%s) y no purga nada', async (_label, confirmation) => {
      const { action, purge, removeAllForCompany } = build({ company: PRINCIPAL });

      await expect(action.execute(8, confirmation)).rejects.toBeInstanceOf(BadRequestException);
      expect(purge).not.toHaveBeenCalled();
      expect(removeAllForCompany).not.toHaveBeenCalled();
    });

    it('400 si la confirmación no es texto', async () => {
      const { action, purge } = build({ company: PRINCIPAL });

      await expect(action.execute(8, undefined as never)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(purge).not.toHaveBeenCalled();
    });

    it('tolera espacios sobrantes alrededor del nombre', async () => {
      const { action, purge } = build({ company: PRINCIPAL });

      await action.execute(8, '  Esencia & Grano  ');

      expect(purge).toHaveBeenCalled();
    });

    it('bloquea la fila de la company (FOR UPDATE) antes de decidir', async () => {
      const { action, qb, query } = build({ company: PRINCIPAL });

      await action.execute(8, 'Esencia & Grano');

      expect(qb.setLock).toHaveBeenCalledWith('pessimistic_write');
      expect(qb.where).toHaveBeenCalledWith('c.id = :id', { id: '8' });
      expect(String(query.mock.calls[0][0])).toContain('lock_timeout');
    });
  });

  describe('alcance del borrado', () => {
    it('purga el negocio principal sin sucursales', async () => {
      const { action, purge } = build({ company: PRINCIPAL, branchIds: [] });

      const result = await action.execute(8, 'Esencia & Grano');

      expect(purge).toHaveBeenCalledWith(expect.anything(), ['8']);
      expect(result).toEqual({ deleted_company_ids: [8], deleted_rows: 42 });
    });

    it('borrar el principal ARRASTRA sus sucursales', async () => {
      const { action, purge } = build({ company: PRINCIPAL, branchIds: ['12', '30'] });

      const result = await action.execute(8, 'Esencia & Grano');

      expect(purge).toHaveBeenCalledWith(expect.anything(), ['8', '12', '30']);
      expect(result.deleted_company_ids).toEqual([8, 12, 30]);
    });

    it('no duplica ids si la consulta devuelve una sucursal repetida', async () => {
      const { action, purge } = build({ company: PRINCIPAL, branchIds: ['12', '12'] });

      await action.execute(8, 'Esencia & Grano');

      expect(purge).toHaveBeenCalledWith(expect.anything(), ['8', '12']);
    });

    it('busca y BLOQUEA las sucursales por el owner del principal', async () => {
      const { action, query } = build({ company: PRINCIPAL, branchIds: ['12'] });

      await action.execute(8, 'Esencia & Grano');

      const call = query.mock.calls.find(([sql]) => String(sql).includes('company_members'))!;
      const sql = String(call[0]);
      expect(sql).toContain('u.company_id = $1');
      expect(sql).toContain('c.is_branch = true');
      expect(sql).toContain('FOR UPDATE OF c');
      expect(call[1]).toEqual([8]);
    });

    it('borrar una SUCURSAL no toca al negocio principal', async () => {
      const { action, purge, query } = build({ company: SUCURSAL });

      await action.execute(12, 'Esencia & Grano Sur');

      expect(purge).toHaveBeenCalledWith(expect.anything(), ['12']);
      expect(query.mock.calls.some(([sql]) => String(sql).includes('company_members'))).toBe(false);
    });

    it('todo ocurre en UNA transacción', async () => {
      const { action, dataSource, purge } = build({ company: PRINCIPAL, branchIds: ['12'] });

      await action.execute(8, 'Esencia & Grano');

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(purge).toHaveBeenCalledTimes(1);
    });
  });

  describe('limpieza fuera de la BD', () => {
    it('limpia del bucket las imágenes del tenant y de sus sucursales', async () => {
      const { action, removeAllForCompany, removeChatMedia } = build({
        company: PRINCIPAL,
        branchIds: ['12', '30'],
      });

      await action.execute(8, 'Esencia & Grano');

      expect(removeAllForCompany.mock.calls.map(([id]) => id)).toEqual([8, 12, 30]);
      expect(removeChatMedia.mock.calls.map(([id]) => id)).toEqual([8, 12, 30]);
    });

    it('detiene el bot de Telegram de cada company borrada', async () => {
      const { action, refresh } = build({ company: PRINCIPAL, branchIds: ['12'] });

      await action.execute(8, 'Esencia & Grano');

      expect(refresh.mock.calls.map(([id]) => id)).toEqual([8, 12]);
    });

    it('si la purga falla, no toca bucket ni bots (el tenant sigue intacto)', async () => {
      const { action, removeAllForCompany, refresh } = build({
        company: PRINCIPAL,
        purgeError: new Error('boom'),
      });

      await expect(action.execute(8, 'Esencia & Grano')).rejects.toThrow('boom');
      expect(removeAllForCompany).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
    });

    it('un fallo al detener el bot no revierte ni rompe el resultado', async () => {
      const { action } = build({
        company: PRINCIPAL,
        telegramError: new Error('telegram caído'),
      });

      await expect(action.execute(8, 'Esencia & Grano')).resolves.toEqual({
        deleted_company_ids: [8],
        deleted_rows: 42,
      });
    });
  });
});

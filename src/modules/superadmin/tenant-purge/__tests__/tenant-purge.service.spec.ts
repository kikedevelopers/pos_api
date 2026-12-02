import { InternalServerErrorException } from '@nestjs/common';

import { quoteIdent, TenantPurgeService } from '../tenant-purge.service';

// ---------------------------------------------------------------------------
// Executor de la purga con un `manager` falso que simula Postgres a nivel de
// SQL: responde al catálogo, registra cada sentencia y permite inyectar
// violaciones de FK en DELETEs concretos.
// ---------------------------------------------------------------------------

interface FakeFk {
  constraint: string;
  table: string;
  columns: string[];
  ref_table: string;
  delete_rule: string;
  nullable: boolean;
}

interface Options {
  fks: FakeFk[];
  loose?: Array<{ table: string; column: string }>;
  /** Cuántas veces falla con FK el DELETE de cada tabla antes de pasar. */
  failTimes?: Record<string, number>;
  /** Error no-FK a lanzar en el DELETE de una tabla. */
  hardError?: { table: string; error: Error };
  /** Filas por tabla que el DELETE reporta borradas. */
  affected?: Record<string, number>;
  /** Tablas que el chequeo final reporta con restos. */
  leftovers?: string[];
}

function fkError(table: string) {
  return Object.assign(new Error(`violates foreign key constraint on ${table}`), {
    driverError: { code: '23503' },
  });
}

function build(opts: Options) {
  const failTimes = { ...(opts.failTimes ?? {}) };
  const statements: string[] = [];
  const query = jest.fn((sql: string, _params?: unknown[]) => {
    statements.push(sql.replace(/\s+/g, ' ').trim());
    // Orden importa: la consulta de ids sueltos también menciona pg_constraint.
    if (sql.includes('FROM pg_attribute a')) return Promise.resolve(opts.loose ?? []);
    if (sql.includes('FROM pg_constraint con')) return Promise.resolve(opts.fks);
    if (sql.includes('UNION ALL') || sql.includes('WHERE EXISTS')) {
      return Promise.resolve((opts.leftovers ?? []).map((table) => ({ table })));
    }
    const del = /^\s*DELETE FROM "([^"]+)"/.exec(sql);
    if (del) {
      const table = del[1];
      if (opts.hardError?.table === table) return Promise.reject(opts.hardError.error);
      if ((failTimes[table] ?? 0) > 0) {
        failTimes[table] -= 1;
        return Promise.reject(fkError(table));
      }
      return Promise.resolve([[], opts.affected?.[table] ?? 1]);
    }
    return Promise.resolve([[], 0]);
  });
  return { service: new TenantPurgeService(), manager: { query } as never, query, statements };
}

const tenantFk = (table: string, rule = 'c'): FakeFk => ({
  constraint: `fk_${table}_company_id`,
  table,
  columns: ['company_id'],
  ref_table: 'companies',
  delete_rule: rule,
  nullable: false,
});

const deletes = (statements: string[]) =>
  statements.filter((s) => s.startsWith('DELETE FROM')).map((s) => /"([^"]+)"/.exec(s)![1]);

describe('TenantPurgeService', () => {
  it('sin ids no toca la BD', async () => {
    const { service, manager, query } = build({ fks: [tenantFk('roles')] });

    await expect(service.purge(manager, [])).resolves.toEqual({
      deleted_by_table: {},
      deleted_rows: 0,
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('borra cada tabla del tenant, luego companies, y suma lo borrado', async () => {
    const { service, manager, statements, query } = build({
      fks: [tenantFk('roles', 'r'), tenantFk('customers')],
      affected: { roles: 3, customers: 10, companies: 2 },
    });

    const result = await service.purge(manager, ['8', '12']);

    expect(deletes(statements)).toEqual(['customers', 'roles', 'companies']);
    expect(result).toEqual({
      deleted_by_table: { customers: 10, roles: 3, companies: 2 },
      deleted_rows: 15,
    });
    // Siempre parametrizado con el array de ids, nunca interpolado.
    for (const [sql, params] of query.mock.calls) {
      if (String(sql).startsWith('DELETE')) expect(params).toEqual([['8', '12']]);
    }
  });

  it('filtra por TODAS las columnas hacia companies (source O target)', async () => {
    const { service, manager, statements } = build({
      fks: [
        { ...tenantFk('inventory_shares', 'r'), columns: ['source_company_id'] },
        { ...tenantFk('inventory_shares', 'r'), columns: ['target_company_id'] },
      ],
    });

    await service.purge(manager, ['8']);

    expect(statements).toContain(
      'DELETE FROM "inventory_shares" WHERE ("source_company_id" = ANY($1::bigint[]) OR "target_company_id" = ANY($1::bigint[]))',
    );
  });

  it('no cuenta tablas sin filas borradas', async () => {
    const { service, manager } = build({
      fks: [tenantFk('roles'), tenantFk('kanban_boards')],
      affected: { roles: 0, kanban_boards: 4, companies: 1 },
    });

    const result = await service.purge(manager, ['8']);

    expect(result.deleted_by_table).toEqual({ kanban_boards: 4, companies: 1 });
  });

  it('cada DELETE va en su SAVEPOINT y se libera al tener éxito', async () => {
    const { service, manager, statements } = build({ fks: [tenantFk('roles')] });

    await service.purge(manager, ['8']);

    const i = statements.findIndex((s) => s.startsWith('DELETE FROM "roles"'));
    expect(statements[i - 1]).toMatch(/^SAVEPOINT tenant_purge_\d+$/);
    expect(statements[i + 1]).toMatch(/^RELEASE SAVEPOINT tenant_purge_\d+$/);
  });

  it('una violación de FK deshace SOLO ese paso y se reintenta en otra vuelta', async () => {
    const { service, manager, statements } = build({
      fks: [tenantFk('a_table'), tenantFk('b_table')],
      failTimes: { a_table: 1 },
    });

    const result = await service.purge(manager, ['8']);

    expect(deletes(statements)).toEqual(['a_table', 'b_table', 'a_table', 'companies']);
    expect(statements.some((s) => s.startsWith('ROLLBACK TO SAVEPOINT'))).toBe(true);
    expect(result.deleted_by_table).toMatchObject({ a_table: 1, b_table: 1 });
  });

  it('si una vuelta entera no avanza, aborta con 500 y NO borra companies', async () => {
    const { service, manager, statements } = build({
      fks: [tenantFk('a_table'), tenantFk('b_table')],
      failTimes: { a_table: 99, b_table: 99 },
    });

    await expect(service.purge(manager, ['8'])).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
    expect(deletes(statements)).not.toContain('companies');
  });

  it('un error que NO es de FK se propaga tal cual (la transacción se revierte)', async () => {
    const boom = new Error('connection lost');
    const { service, manager, statements } = build({
      fks: [tenantFk('a_table'), tenantFk('b_table')],
      hardError: { table: 'a_table', error: boom },
    });

    await expect(service.purge(manager, ['8'])).rejects.toBe(boom);
    expect(deletes(statements)).not.toContain('companies');
  });

  it('anula las auto-referencias RESTRICT antes de cualquier DELETE', async () => {
    const { service, manager, statements } = build({
      fks: [
        tenantFk('electronic_documents', 'r'),
        {
          constraint: 'ref',
          table: 'electronic_documents',
          columns: ['referenced_document_id'],
          ref_table: 'electronic_documents',
          delete_rule: 'r',
          nullable: true,
        },
      ],
    });

    await service.purge(manager, ['8']);

    const update = statements.findIndex((s) =>
      s.startsWith('UPDATE "electronic_documents" SET "referenced_document_id" = NULL'),
    );
    const firstDelete = statements.findIndex((s) => s.startsWith('DELETE'));
    expect(update).toBeGreaterThanOrEqual(0);
    expect(update).toBeLessThan(firstDelete);
  });

  it('anula ids sueltos (columnas *company_id sin FK) DESPUÉS de borrar companies', async () => {
    const { service, manager, statements, query } = build({
      fks: [tenantFk('products')],
      loose: [{ table: 'products', column: 'cloned_from_company_id' }],
    });

    await service.purge(manager, ['8']);

    const companies = statements.findIndex((s) => s.startsWith('DELETE FROM "companies"'));
    const loose = statements.findIndex((s) =>
      s.startsWith('UPDATE "products" SET "cloned_from_company_id" = NULL'),
    );
    expect(loose).toBeGreaterThan(companies);
    const call = query.mock.calls.find(([sql]) => String(sql).includes('cloned_from_company_id'));
    expect(call?.[1]).toEqual([['8']]);
  });

  it('si queda CUALQUIER fila del tenant, lanza 500 (y el llamador revierte)', async () => {
    const { service, manager } = build({
      fks: [tenantFk('roles')],
      leftovers: ['roles'],
    });

    await expect(service.purge(manager, ['8'])).rejects.toThrow(/roles/);
  });

  it('la verificación final incluye companies y todas las tablas del plan', async () => {
    const { service, manager, statements } = build({
      fks: [tenantFk('roles'), tenantFk('customers')],
    });

    await service.purge(manager, ['8']);

    const check = statements.find((s) => s.includes('UNION ALL'))!;
    expect(check).toContain('FROM "roles"');
    expect(check).toContain('FROM "customers"');
    expect(check).toContain('FROM companies WHERE id = ANY($1::bigint[])');
  });
});

describe('quoteIdent', () => {
  it('envuelve en comillas dobles', () => {
    expect(quoteIdent('sale_invoices')).toBe('"sale_invoices"');
  });

  it('escapa comillas internas (un nombre hostil no rompe el SQL)', () => {
    expect(quoteIdent('x"; DROP TABLE users; --')).toBe('"x""; DROP TABLE users; --"');
  });
});

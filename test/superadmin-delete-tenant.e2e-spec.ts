import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { DataSource } from 'typeorm';

import { DeleteTenantAction } from '@/modules/superadmin/actions/delete-tenant.action';
import { TenantPurgeService } from '@/modules/superadmin/tenant-purge/tenant-purge.service';

import {
  cleanupCompany,
  createDisposableBranch,
  createDisposableCompany,
  insertCompanyMember,
  insertOwnerUser,
  tryInitDataSource,
} from './helpers/e2e-db';

/**
 * Regresión (e2e, pos_db): «Eliminar registro» en kdevs fallaba con 500
 * (`fk_roles_company_id` RESTRICT). El borrado se apoyaba en la cascada de la
 * BD y varias FKs a `companies` son RESTRICT (roles, anticipos, categorías de
 * cliente, kanban, inventory_shares, documentos electrónicos...).
 *
 * Fija contra Postgres REAL que:
 *  - un tenant con filas en tablas RESTRICT se borra por completo;
 *  - arrastra su sucursal;
 *  - no queda NINGUNA fila en NINGUNA tabla con FK a companies (catálogo vivo);
 *  - un negocio ajeno no se toca, salvo el id suelto `cloned_from_company_id`
 *    que apuntaba al tenant borrado, que queda en NULL;
 *  - confirmación errónea o company inexistente no borran nada.
 *
 * Skip limpio si no hay BD. Companies desechables, cleanup total en afterAll.
 */

const PRINCIPAL = '__E2E_DELETE_TENANT_MAIN__';
const BRANCH = '__E2E_DELETE_TENANT_BRANCH__';
const OTHER = '__E2E_DELETE_TENANT_OTHER__';

type IdRow = { id: string };

describe('Borrado completo de tenant desde superadmin (e2e, pos_db)', () => {
  let ds: DataSource | null = null;
  let principal_id = 0;
  let branch_id = 0;
  let other_id = 0;
  let other_product_id = 0;
  const images_removed: number[] = [];
  const bots_refreshed: number[] = [];

  const db = (): DataSource => {
    if (!ds) throw new Error('pos_db no inicializada');
    return ds;
  };

  const insertId = async (sql: string, params: unknown[]): Promise<number> => {
    const rows = await db().query<IdRow[]>(sql, params);
    return parseInt(rows[0].id, 10);
  };

  const action = () =>
    new DeleteTenantAction(
      db(),
      {
        removeChatMedia: () => Promise.resolve(),
        removeAllForCompany: (id: number) => {
          images_removed.push(id);
          return Promise.resolve();
        },
      } as never,
      new TenantPurgeService(),
      {
        refresh: (id: number) => {
          bots_refreshed.push(id);
          return Promise.resolve();
        },
      } as never,
    );

  /** Toda (tabla, columna) con FK a companies, leída del catálogo vivo. */
  const companyFkColumns = async () =>
    db().query<Array<{ table: string; column: string }>>(
      `SELECT cl.relname AS table, a.attname AS column
       FROM pg_constraint con
       JOIN pg_class cl ON cl.oid = con.conrelid
       JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
       WHERE con.contype = 'f' AND con.confrelid = 'companies'::regclass
         AND array_length(con.conkey, 1) = 1`,
    );

  /** Filas del conjunto de companies en cada tabla con FK a companies (solo > 0). */
  const leftoversFor = async (ids: number[]): Promise<Record<string, number>> => {
    const out: Record<string, number> = {};
    for (const { table, column } of await companyFkColumns()) {
      const r = await db().query<Array<{ n: number }>>(
        `SELECT count(*)::int AS n FROM "${table}" WHERE "${column}" = ANY($1::bigint[])`,
        [ids.map(String)],
      );
      if (r[0].n > 0) out[`${table}.${column}`] = r[0].n;
    }
    const c = await db().query<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM companies WHERE id = ANY($1::bigint[])`,
      [ids.map(String)],
    );
    if (c[0].n > 0) out.companies = c[0].n;
    return out;
  };

  const seedTenantData = async (company_id: number, tag: string) => {
    const cid = String(company_id);
    // roles: FK RESTRICT a companies (la que disparaba el 500 original).
    await db().query(`INSERT INTO roles (company_id, name) VALUES ($1, $2)`, [cid, `Rol ${tag}`]);
    // customer_categories: RESTRICT a companies.
    const category_id = await insertId(
      `INSERT INTO customer_categories (company_id, name) VALUES ($1, $2) RETURNING id`,
      [cid, `Cat ${tag}`],
    );
    // customers → customer_categories (SET NULL).
    const customer_id = await insertId(
      `INSERT INTO customers (company_id, name, category_id) VALUES ($1, $2, $3) RETURNING id`,
      [cid, `Cliente ${tag}`, String(category_id)],
    );
    // customer_advances: RESTRICT a companies Y a customers.
    await db().query(
      `INSERT INTO customer_advances (company_id, customer_id, amount, description, destination_type, destination_id)
       VALUES ($1, $2, 1000, 'anticipo e2e', 'cash_register', 1)`,
      [cid, String(customer_id)],
    );
    // kanban_boards: RESTRICT a companies.
    await db().query(`INSERT INTO kanban_boards (company_id, title, position) VALUES ($1, $2, 1)`, [
      cid,
      `Tablero ${tag}`,
    ]);
    // products: base + presentación (parent_id NO ACTION auto-referenciado).
    const base_id = await insertId(
      `INSERT INTO products (company_id, name) VALUES ($1, $2) RETURNING id`,
      [cid, `Base ${tag}`],
    );
    await db().query(`INSERT INTO products (company_id, name, parent_id) VALUES ($1, $2, $3)`, [
      cid,
      `Presentación ${tag}`,
      String(base_id),
    ]);
  };

  beforeAll(async () => {
    ds = await tryInitDataSource();
    if (!ds) return;

    principal_id = await createDisposableCompany(ds, PRINCIPAL);
    branch_id = await createDisposableBranch(ds, BRANCH);
    other_id = await createDisposableCompany(ds, OTHER);

    const owner_id = await insertOwnerUser(ds, principal_id, 'delete_tenant_owner');
    await insertCompanyMember(ds, owner_id, principal_id);
    await insertCompanyMember(ds, owner_id, branch_id);
    await insertOwnerUser(ds, other_id, 'delete_tenant_other');

    await seedTenantData(principal_id, 'principal');
    await seedTenantData(branch_id, 'sucursal');
    await seedTenantData(other_id, 'ajeno');

    // inventory_shares: RESTRICT por source Y por target.
    await ds.query(
      `INSERT INTO inventory_shares (source_company_id, target_company_id) VALUES ($1, $2)`,
      [String(principal_id), String(branch_id)],
    );
    // Id suelto (sin FK) en un negocio AJENO que apunta a la sucursal.
    other_product_id = await insertId(
      `INSERT INTO products (company_id, name, cloned_from_company_id) VALUES ($1, 'Clonado', $2) RETURNING id`,
      [String(other_id), String(branch_id)],
    );
  }, 60_000);

  afterAll(async () => {
    if (!ds) return;
    for (const id of [principal_id, branch_id, other_id]) {
      if (id) await action().execute(id, (await companyName(id)) ?? '').catch(() => undefined);
    }
    // Red de seguridad por si el borrado bajo prueba quedó a medias.
    for (const id of [principal_id, branch_id, other_id]) {
      if (id) await cleanupCompany(ds, id).catch(() => undefined);
    }
    await ds.destroy();
  }, 60_000);

  const companyName = async (id: number): Promise<string | null> => {
    const r = await db().query<Array<{ name: string }>>(`SELECT name FROM companies WHERE id = $1`, [
      String(id),
    ]);
    return r[0]?.name ?? null;
  };

  const itDb = (name: string, fn: () => Promise<void>) =>
    it(name, async () => {
      if (!ds) return; // Sin BD: skip limpio.
      await fn();
    });

  itDb('el fixture realmente tiene filas en tablas RESTRICT (precondición)', async () => {
    const before = await leftoversFor([principal_id, branch_id]);
    expect(before['roles.company_id']).toBe(2);
    expect(before['customer_advances.company_id']).toBe(2);
    expect(before['customer_categories.company_id']).toBe(2);
    expect(before['kanban_boards.company_id']).toBe(2);
    expect(before['inventory_shares.source_company_id']).toBe(1);
    expect(before.companies).toBe(2);
  });

  itDb('company inexistente → 404 y no borra nada', async () => {
    await expect(action().execute(2_000_000_000, 'Nadie')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  itDb('confirmación incorrecta → 400 y el tenant queda INTACTO', async () => {
    const before = await leftoversFor([principal_id, branch_id]);

    await expect(action().execute(principal_id, BRANCH)).rejects.toBeInstanceOf(
      BadRequestException,
    );

    expect(await leftoversFor([principal_id, branch_id])).toEqual(before);
    expect(images_removed).toEqual([]);
  });

  itDb('borra el principal y su sucursal SIN dejar ni una fila en ninguna tabla', async () => {
    const result = await action().execute(principal_id, PRINCIPAL);

    expect(result.deleted_company_ids.sort()).toEqual([principal_id, branch_id].sort());
    // 7 filas sembradas por company ×2 + 1 share + 2 membresías + 1 owner + 2 companies.
    expect(result.deleted_rows).toBe(20);
    expect(await leftoversFor([principal_id, branch_id])).toEqual({});
    // Usuarios del tenant (owner) desaparecen también.
    const users = await db().query<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM users WHERE email LIKE '__e2e_delete_tenant_owner_%'`,
    );
    expect(users[0].n).toBe(0);
    // Limpieza fuera de la BD para ambas companies.
    expect(images_removed.sort()).toEqual([principal_id, branch_id].sort());
    expect(bots_refreshed.sort()).toEqual([principal_id, branch_id].sort());
  });

  itDb('el negocio AJENO queda intacto (solo se anula el id suelto al borrado)', async () => {
    const other = await leftoversFor([other_id]);
    expect(other.companies).toBe(1);
    expect(other['roles.company_id']).toBe(1);
    expect(other['customer_advances.company_id']).toBe(1);
    expect(other['products.company_id']).toBe(3);

    const r = await db().query<Array<{ cloned_from_company_id: string | null }>>(
      `SELECT cloned_from_company_id FROM products WHERE id = $1`,
      [String(other_product_id)],
    );
    expect(r[0].cloned_from_company_id).toBeNull();
  });
});

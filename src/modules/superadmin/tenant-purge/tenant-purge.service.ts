import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

import {
  buildPurgePlan,
  COMPANIES_TABLE,
  type FkDeleteRule,
  type ForeignKeyInfo,
  type PurgeStep,
} from './tenant-purge.planner';

/** Código SQLSTATE de violación de FK en Postgres. */
const FK_VIOLATION = '23503';

export interface TenantPurgeResult {
  /** Filas borradas por tabla (solo tablas con filas > 0). */
  deleted_by_table: Record<string, number>;
  deleted_rows: number;
}

/** Comillas dobles de identificador SQL (los nombres vienen del catálogo, pero no se confía). */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** `(col_a = ANY($1::bigint[]) OR col_b = ANY($1::bigint[]))` */
function tenantCondition(step: PurgeStep): string {
  return `(${step.company_columns
    .map((c) => `${quoteIdent(c)} = ANY($1::bigint[])`)
    .join(' OR ')})`;
}

/**
 * `manager.query` de TypeORM (Postgres) devuelve `[rows, rowCount]` en
 * UPDATE/DELETE, no las filas. Se toleran ambas formas por robustez.
 */
function affectedOf(result: unknown): number {
  if (Array.isArray(result) && result.length === 2 && typeof result[1] === 'number') {
    return result[1];
  }
  return Array.isArray(result) ? result.length : 0;
}

function sqlStateOf(error: unknown): string | undefined {
  const e = error as { code?: string; driverError?: { code?: string } };
  return e?.driverError?.code ?? e?.code;
}

/**
 * Purga TODAS las filas de un conjunto de companies, en cualquier tabla, sin
 * depender de que las FKs a `companies` sean `ON DELETE CASCADE`.
 *
 * Debe ejecutarse DENTRO de la transacción del llamador: si algo falla, el
 * rollback deja el tenant intacto (todo o nada). Pasos:
 *
 *  1. Lee el catálogo (`pg_constraint`) y arma el plan (`buildPurgePlan`).
 *  2. Anula auto-referencias RESTRICT del tenant.
 *  3. Borra tabla por tabla en el orden del plan. Cada DELETE va en un
 *     SAVEPOINT: si choca con una FK (orden no deducible, p. ej. un ciclo),
 *     se deshace SOLO ese paso y se reintenta en la siguiente vuelta. Si una
 *     vuelta entera no avanza, aborta con el constraint culpable.
 *  4. Borra las filas de `companies`.
 *  5. Anula referencias "sueltas" (columnas `*company_id` SIN FK, p. ej.
 *     `products.cloned_from_company_id` en otro negocio) para no dejar ni el id.
 *  6. Verifica que NINGUNA tabla conserve filas del tenant; si queda algo,
 *     lanza y la transacción se revierte.
 */
@Injectable()
export class TenantPurgeService {
  private readonly logger = new Logger(TenantPurgeService.name);

  async purge(manager: EntityManager, companyIds: string[]): Promise<TenantPurgeResult> {
    if (companyIds.length === 0) {
      return { deleted_by_table: {}, deleted_rows: 0 };
    }
    const params = [companyIds];
    const plan = buildPurgePlan(await this.readForeignKeys(manager));
    if (plan.cyclic_tables.length > 0) {
      this.logger.warn({
        event: 'tenant_purge.cycle',
        tables: plan.cyclic_tables,
        message: 'Ciclo de FKs sin orden deducible; se resolverá por reintentos.',
      });
    }

    for (const step of plan.nullify) {
      await manager.query(
        `UPDATE ${quoteIdent(step.table)} SET ${quoteIdent(step.column)} = NULL
         WHERE ${tenantCondition(step)} AND ${quoteIdent(step.column)} IS NOT NULL`,
        params,
      );
    }

    const deletedByTable: Record<string, number> = {};
    let pending = plan.delete_order;
    let lastError: unknown = null;
    let savepointSeq = 0;
    while (pending.length > 0) {
      const blocked: PurgeStep[] = [];
      for (const step of pending) {
        const savepoint = `tenant_purge_${++savepointSeq}`;
        await manager.query(`SAVEPOINT ${savepoint}`);
        try {
          const result = await manager.query(
            `DELETE FROM ${quoteIdent(step.table)} WHERE ${tenantCondition(step)}`,
            params,
          );
          await manager.query(`RELEASE SAVEPOINT ${savepoint}`);
          const n = affectedOf(result);
          if (n > 0) deletedByTable[step.table] = (deletedByTable[step.table] ?? 0) + n;
        } catch (error) {
          await manager.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          if (sqlStateOf(error) !== FK_VIOLATION) throw error;
          lastError = error;
          blocked.push(step);
        }
      }
      if (blocked.length === pending.length) {
        const detail = (lastError as Error | null)?.message ?? 'desconocido';
        this.logger.error({
          event: 'tenant_purge.blocked',
          tables: blocked.map((s) => s.table),
          detail,
        });
        throw new InternalServerErrorException(
          `No se pudo purgar el tenant: dependencias sin resolver en ${blocked
            .map((s) => s.table)
            .join(', ')} (${detail}).`,
        );
      }
      pending = blocked;
    }

    const companiesResult = await manager.query(
      `DELETE FROM ${quoteIdent(COMPANIES_TABLE)} WHERE id = ANY($1::bigint[])`,
      params,
    );
    const companiesDeleted = affectedOf(companiesResult);
    if (companiesDeleted > 0) deletedByTable[COMPANIES_TABLE] = companiesDeleted;

    for (const loose of await this.readLooseCompanyColumns(manager)) {
      await manager.query(
        `UPDATE ${quoteIdent(loose.table)} SET ${quoteIdent(loose.column)} = NULL
         WHERE ${quoteIdent(loose.column)} = ANY($1::bigint[])`,
        params,
      );
    }

    await this.assertNothingLeft(manager, plan.delete_order, companyIds);

    const deletedRows = Object.values(deletedByTable).reduce((a, b) => a + b, 0);
    return { deleted_by_table: deletedByTable, deleted_rows: deletedRows };
  }

  /** Todas las FKs del schema actual, con sus columnas en orden y su regla ON DELETE. */
  private async readForeignKeys(manager: EntityManager): Promise<ForeignKeyInfo[]> {
    const rows = await manager.query<
      Array<{
        constraint: string;
        table: string;
        columns: string[];
        ref_table: string;
        delete_rule: string;
        nullable: boolean;
      }>
    >(
      `SELECT con.conname AS constraint,
              cl.relname AS table,
              array_agg(a.attname::text ORDER BY k.ord) AS columns,
              rcl.relname AS ref_table,
              con.confdeltype::text AS delete_rule,
              bool_and(NOT a.attnotnull) AS nullable
       FROM pg_constraint con
       JOIN pg_class cl ON cl.oid = con.conrelid
       JOIN pg_namespace ns ON ns.oid = cl.relnamespace
       JOIN pg_class rcl ON rcl.oid = con.confrelid
       JOIN pg_namespace rns ON rns.oid = rcl.relnamespace
       CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
       JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
       WHERE con.contype = 'f'
         AND ns.nspname = current_schema()
         AND rns.nspname = current_schema()
       GROUP BY con.conname, cl.relname, rcl.relname, con.confdeltype`,
    );
    return rows.map((r) => ({
      constraint: r.constraint,
      table: r.table,
      columns: r.columns,
      ref_table: r.ref_table,
      delete_rule: r.delete_rule as FkDeleteRule,
      nullable: r.nullable,
    }));
  }

  /** Columnas `*company_id` que NO tienen FK (ids sueltos que la cascada no ve). */
  private async readLooseCompanyColumns(
    manager: EntityManager,
  ): Promise<Array<{ table: string; column: string }>> {
    return manager.query(
      `SELECT cl.relname AS table, a.attname AS column
       FROM pg_attribute a
       JOIN pg_class cl ON cl.oid = a.attrelid AND cl.relkind = 'r'
       JOIN pg_namespace ns ON ns.oid = cl.relnamespace AND ns.nspname = current_schema()
       WHERE a.attnum > 0 AND NOT a.attisdropped AND NOT a.attnotnull
         AND a.attname LIKE '%company\\_id' ESCAPE '\\'
         AND format_type(a.atttypid, a.atttypmod) IN ('bigint', 'integer')
         AND NOT EXISTS (
           SELECT 1 FROM pg_constraint con
           WHERE con.contype = 'f' AND con.conrelid = a.attrelid AND a.attnum = ANY(con.conkey)
         )
       ORDER BY 1, 2`,
    );
  }

  /** Red de seguridad final: si alguna tabla conserva filas del tenant, aborta. */
  private async assertNothingLeft(
    manager: EntityManager,
    steps: PurgeStep[],
    companyIds: string[],
  ): Promise<void> {
    const checks = [
      ...steps.map(
        (s) =>
          `SELECT ${`'${s.table.replace(/'/g, "''")}'`} AS table WHERE EXISTS (SELECT 1 FROM ${quoteIdent(s.table)} WHERE ${tenantCondition(s)})`,
      ),
      `SELECT 'companies' AS table WHERE EXISTS (SELECT 1 FROM companies WHERE id = ANY($1::bigint[]))`,
    ];
    const leftovers = await manager.query<Array<{ table: string }>>(checks.join(' UNION ALL '), [
      companyIds,
    ]);
    if (leftovers.length > 0) {
      const tables = leftovers.map((r) => r.table);
      this.logger.error({ event: 'tenant_purge.leftovers', tables });
      throw new InternalServerErrorException(
        `La purga dejó filas del tenant en: ${tables.join(', ')}. Se revirtió todo.`,
      );
    }
  }
}

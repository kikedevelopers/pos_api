/**
 * Planificador PURO de la purga de un tenant (sin BD: recibe el catálogo de
 * FKs ya leído y devuelve el plan). Separado del executor para poder probar el
 * orden con cualquier grafo sin levantar Postgres.
 *
 * POR QUÉ EXISTE. El borrado de un tenant se apoyaba en la cascada de la BD
 * (`DELETE FROM companies` → `ON DELETE CASCADE` en todo). Esa garantía se
 * rompe en silencio cada vez que una migración nueva crea una FK a `companies`
 * con `RESTRICT` (roles, anticipos, documentos electrónicos, kanban...): el
 * borrado entero falla con 500. En vez de confiar en que cada migración futura
 * recuerde la cascada, el plan se DERIVA del catálogo en cada ejecución: toda
 * tabla con FK a `companies` entra sola, y el orden respeta sus FKs.
 *
 * MODELO.
 *  - "Tabla del tenant" = tabla con al menos una columna con FK a `companies`.
 *    Sus filas del tenant son las que tienen CUALQUIERA de esas columnas en el
 *    conjunto de ids a borrar (p. ej. `inventory_shares` por source O target).
 *  - Arista de orden: una FK `hijo → padre` que NO cascada ni anula (`NO
 *    ACTION` / `RESTRICT`) obliga a borrar el hijo ANTES que el padre.
 *  - Arista transitiva por cascada: si `hijo → X` es restrictiva y X cae por
 *    CASCADE cuando se borra Y, el hijo también debe ir antes que Y (borrar Y
 *    arrastraría X y chocaría con el hijo).
 *  - Auto-referencias `RESTRICT` con columna anulable (p. ej. un documento que
 *    referencia a otro del mismo tenant) se anulan antes: RESTRICT se verifica
 *    fila a fila y un único DELETE de ambas puede fallar. `NO ACTION` se
 *    verifica al final de la sentencia, así que no lo necesita.
 *  - Un ciclo entre tablas distintas no tiene orden válido: esas tablas van al
 *    final y el executor las reintenta (con SAVEPOINT) hasta que no avance.
 */

/** Regla `ON DELETE` tal como la guarda `pg_constraint.confdeltype`. */
export type FkDeleteRule = 'a' | 'r' | 'c' | 'n' | 'd';

export interface ForeignKeyInfo {
  constraint: string;
  table: string;
  /** Columnas de la FK (en orden). Para FKs simples, una sola. */
  columns: string[];
  ref_table: string;
  delete_rule: FkDeleteRule;
  /** true si TODAS las columnas de la FK aceptan NULL. */
  nullable: boolean;
}

export interface PurgeStep {
  table: string;
  /** Columnas con FK a `companies` por las que se filtran las filas del tenant. */
  company_columns: string[];
}

export interface NullifyStep extends PurgeStep {
  /** Columna auto-referenciada a anular antes de borrar. */
  column: string;
}

export interface PurgePlan {
  nullify: NullifyStep[];
  /** Orden de borrado: hijos primero. `companies` NUNCA está aquí (va al final aparte). */
  delete_order: PurgeStep[];
  /** Tablas que quedaron en un ciclo (sin orden garantizado); informativo. */
  cyclic_tables: string[];
}

export const COMPANIES_TABLE = 'companies';

/** Reglas que obligan a borrar el hijo antes que el padre. */
function isBlocking(rule: FkDeleteRule): boolean {
  return rule === 'a' || rule === 'r';
}

export function buildPurgePlan(fks: ForeignKeyInfo[]): PurgePlan {
  // 1) Tablas del tenant y sus columnas hacia companies.
  const companyColumns = new Map<string, Set<string>>();
  for (const fk of fks) {
    if (fk.ref_table !== COMPANIES_TABLE || fk.table === COMPANIES_TABLE) continue;
    if (fk.columns.length !== 1) continue; // ninguna FK compuesta apunta a companies
    const set = companyColumns.get(fk.table) ?? new Set<string>();
    set.add(fk.columns[0]);
    companyColumns.set(fk.table, set);
  }
  const tenantTables = [...companyColumns.keys()].sort();
  const tenantSet = new Set(tenantTables);
  const columnsOf = (table: string) => [...(companyColumns.get(table) ?? [])].sort();

  // 2) Padres por CASCADE: cascadeParents(X) = tablas cuyo borrado arrastra X.
  const cascadeParents = new Map<string, Set<string>>();
  for (const fk of fks) {
    if (fk.delete_rule !== 'c' || fk.table === fk.ref_table) continue;
    const set = cascadeParents.get(fk.table) ?? new Set<string>();
    set.add(fk.ref_table);
    cascadeParents.set(fk.table, set);
  }
  /** X y todo lo que, al borrarse, arrastra a X por cascada (transitivo). */
  const cascadeClosure = (start: string): Set<string> => {
    const seen = new Set<string>([start]);
    const stack = [start];
    while (stack.length) {
      const cur = stack.pop()!;
      for (const p of cascadeParents.get(cur) ?? []) {
        if (!seen.has(p)) {
          seen.add(p);
          stack.push(p);
        }
      }
    }
    return seen;
  };

  // 3) Aristas de orden (hijo debe ir antes que padre) y auto-referencias.
  const mustPrecede = new Map<string, Set<string>>(); // child -> parents
  const nullify: NullifyStep[] = [];
  for (const fk of fks) {
    if (!isBlocking(fk.delete_rule) || !tenantSet.has(fk.table)) continue;
    if (fk.table === fk.ref_table) {
      if (fk.delete_rule === 'r' && fk.nullable && fk.columns.length === 1) {
        nullify.push({
          table: fk.table,
          column: fk.columns[0],
          company_columns: columnsOf(fk.table),
        });
      }
      continue;
    }
    for (const parent of cascadeClosure(fk.ref_table)) {
      if (parent === fk.table || !tenantSet.has(parent)) continue;
      const set = mustPrecede.get(fk.table) ?? new Set<string>();
      set.add(parent);
      mustPrecede.set(fk.table, set);
    }
  }

  // 4) Kahn: una tabla se borra cuando ya no queda ningún hijo pendiente que
  //    deba ir antes que ella. Desempate alfabético → plan determinista.
  const pendingChildren = new Map<string, number>(tenantTables.map((t) => [t, 0]));
  for (const [, parents] of mustPrecede) {
    for (const p of parents) pendingChildren.set(p, (pendingChildren.get(p) ?? 0) + 1);
  }
  const ready = tenantTables.filter((t) => pendingChildren.get(t) === 0);
  const order: string[] = [];
  const done = new Set<string>();
  while (ready.length) {
    ready.sort();
    const t = ready.shift()!;
    order.push(t);
    done.add(t);
    for (const p of mustPrecede.get(t) ?? []) {
      const left = (pendingChildren.get(p) ?? 0) - 1;
      pendingChildren.set(p, left);
      if (left === 0 && !done.has(p)) ready.push(p);
    }
  }
  const cyclic = tenantTables.filter((t) => !done.has(t));

  nullify.sort((a, b) => `${a.table}.${a.column}`.localeCompare(`${b.table}.${b.column}`));
  return {
    nullify,
    delete_order: [...order, ...cyclic].map((table) => ({
      table,
      company_columns: columnsOf(table),
    })),
    cyclic_tables: cyclic,
  };
}

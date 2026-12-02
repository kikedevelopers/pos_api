import { buildPurgePlan, type FkDeleteRule, type ForeignKeyInfo } from '../tenant-purge.planner';

// ---------------------------------------------------------------------------
// Plan de la purga de un tenant. El grafo se deriva del catálogo de Postgres en
// cada ejecución; aquí se prueba con grafos sintéticos que reproducen los casos
// reales que rompían el borrado por cascada (FKs RESTRICT a companies, RESTRICT
// internos, auto-referencias, ciclos).
// ---------------------------------------------------------------------------

function fk(
  table: string,
  column: string,
  ref_table: string,
  delete_rule: FkDeleteRule,
  nullable = false,
): ForeignKeyInfo {
  return {
    constraint: `fk_${table}_${column}`,
    table,
    columns: [column],
    ref_table,
    delete_rule,
    nullable,
  };
}

const order = (fks: ForeignKeyInfo[]) => buildPurgePlan(fks).delete_order.map((s) => s.table);
const before = (list: string[], a: string, b: string) => list.indexOf(a) < list.indexOf(b);

describe('buildPurgePlan', () => {
  it('incluye TODA tabla con FK a companies, sea cual sea su regla ON DELETE', () => {
    const plan = buildPurgePlan([
      fk('roles', 'company_id', 'companies', 'r'),
      fk('sales', 'company_id', 'companies', 'c'),
      fk('kanban_boards', 'company_id', 'companies', 'a'),
      fk('notes', 'company_id', 'companies', 'n', true),
    ]);

    expect(plan.delete_order.map((s) => s.table).sort()).toEqual([
      'kanban_boards',
      'notes',
      'roles',
      'sales',
    ]);
  });

  it('nunca incluye companies ni tablas sin FK a companies', () => {
    const tables = order([
      fk('users', 'company_id', 'companies', 'c'),
      fk('password_reset_tokens', 'user_id', 'users', 'c'),
      fk('companies', 'parent_id', 'companies', 'n', true),
    ]);

    expect(tables).toEqual(['users']);
  });

  it('agrupa varias columnas hacia companies de una misma tabla (source O target)', () => {
    const plan = buildPurgePlan([
      fk('inventory_shares', 'target_company_id', 'companies', 'r'),
      fk('inventory_shares', 'source_company_id', 'companies', 'r'),
    ]);

    expect(plan.delete_order).toEqual([
      { table: 'inventory_shares', company_columns: ['source_company_id', 'target_company_id'] },
    ]);
  });

  it('ignora FKs compuestas hacia companies (no identifican al tenant por sí solas)', () => {
    const plan = buildPurgePlan([
      { ...fk('weird', 'a', 'companies', 'c'), columns: ['a', 'b'] },
      fk('roles', 'company_id', 'companies', 'r'),
    ]);

    expect(plan.delete_order.map((s) => s.table)).toEqual(['roles']);
  });

  it.each<FkDeleteRule>(['r', 'a'])(
    'una FK %s hijo→padre obliga a borrar el hijo ANTES que el padre',
    (rule) => {
      // electronic_documents → sale_invoices (RESTRICT) en el esquema real.
      const tables = order([
        fk('sale_invoices', 'company_id', 'companies', 'c'),
        fk('electronic_documents', 'company_id', 'companies', 'r'),
        fk('electronic_documents', 'sale_invoice_id', 'sale_invoices', rule),
      ]);

      expect(before(tables, 'electronic_documents', 'sale_invoices')).toBe(true);
    },
  );

  it.each<FkDeleteRule>(['c', 'n', 'd'])('una FK %s no impone orden', (rule) => {
    const plan = buildPurgePlan([
      fk('a_parent', 'company_id', 'companies', 'c'),
      fk('z_child', 'company_id', 'companies', 'c'),
      fk('z_child', 'parent_id', 'a_parent', rule, true),
    ]);

    // Sin restricción: orden alfabético determinista.
    expect(plan.delete_order.map((s) => s.table)).toEqual(['a_parent', 'z_child']);
    expect(plan.cyclic_tables).toEqual([]);
  });

  it('respeta cadenas largas de dependencias', () => {
    const tables = order([
      fk('a', 'company_id', 'companies', 'r'),
      fk('b', 'company_id', 'companies', 'r'),
      fk('c', 'company_id', 'companies', 'r'),
      fk('a', 'b_id', 'b', 'r'),
      fk('b', 'c_id', 'c', 'a'),
    ]);

    expect(tables).toEqual(['a', 'b', 'c']);
  });

  it('orden TRANSITIVO por cascada: si borrar Y arrastra X, el hijo restrictivo de X va antes que Y', () => {
    // credit_note_lines → sale_invoice_lines (RESTRICT), y sale_invoice_lines
    // cae por CASCADE al borrar sale_invoices (que es lo que se borra por
    // company). Borrar sale_invoices antes chocaría con credit_note_lines.
    const tables = order([
      fk('a_sale_invoices', 'company_id', 'companies', 'c'),
      fk('sale_invoice_lines', 'company_id', 'companies', 'c'),
      fk('sale_invoice_lines', 'sale_invoice_id', 'a_sale_invoices', 'c'),
      fk('z_credit_note_lines', 'company_id', 'companies', 'c'),
      fk('z_credit_note_lines', 'line_id', 'sale_invoice_lines', 'r'),
    ]);

    expect(before(tables, 'z_credit_note_lines', 'a_sale_invoices')).toBe(true);
    expect(before(tables, 'z_credit_note_lines', 'sale_invoice_lines')).toBe(true);
  });

  it('el orden transitivo atraviesa tablas que NO son del tenant', () => {
    // X (sin company_id) cae por cascada desde parent; child → X es RESTRICT.
    const tables = order([
      fk('a_parent', 'company_id', 'companies', 'c'),
      fk('x_no_tenant', 'parent_id', 'a_parent', 'c'),
      fk('z_child', 'company_id', 'companies', 'c'),
      fk('z_child', 'x_id', 'x_no_tenant', 'r'),
    ]);

    expect(before(tables, 'z_child', 'a_parent')).toBe(true);
  });

  it('auto-referencia RESTRICT anulable → se anula antes de borrar', () => {
    const plan = buildPurgePlan([
      fk('electronic_documents', 'company_id', 'companies', 'r'),
      fk('electronic_documents', 'referenced_document_id', 'electronic_documents', 'r', true),
    ]);

    expect(plan.nullify).toEqual([
      {
        table: 'electronic_documents',
        column: 'referenced_document_id',
        company_columns: ['company_id'],
      },
    ]);
    expect(plan.cyclic_tables).toEqual([]);
  });

  it('auto-referencia NO ACTION no se anula (se verifica al final de la sentencia)', () => {
    const plan = buildPurgePlan([
      fk('products', 'company_id', 'companies', 'c'),
      fk('products', 'parent_id', 'products', 'a', true),
    ]);

    expect(plan.nullify).toEqual([]);
    expect(plan.delete_order.map((s) => s.table)).toEqual(['products']);
  });

  it('auto-referencia RESTRICT NO anulable no se intenta anular (rompería el NOT NULL)', () => {
    const plan = buildPurgePlan([
      fk('t', 'company_id', 'companies', 'c'),
      fk('t', 'self_id', 't', 'r', false),
    ]);

    expect(plan.nullify).toEqual([]);
  });

  it('auto-referencias de tablas ajenas al tenant no se anulan', () => {
    const plan = buildPurgePlan([fk('global', 'self_id', 'global', 'r', true)]);

    expect(plan.nullify).toEqual([]);
    expect(plan.delete_order).toEqual([]);
  });

  it('un ciclo entre tablas distintas no se pierde: va al final y se marca', () => {
    const plan = buildPurgePlan([
      fk('a', 'company_id', 'companies', 'c'),
      fk('b', 'company_id', 'companies', 'c'),
      fk('free', 'company_id', 'companies', 'c'),
      fk('a', 'b_id', 'b', 'r'),
      fk('b', 'a_id', 'a', 'r'),
    ]);

    expect(plan.cyclic_tables).toEqual(['a', 'b']);
    expect(plan.delete_order.map((s) => s.table)).toEqual(['free', 'a', 'b']);
  });

  it('es determinista sin importar el orden de entrada del catálogo', () => {
    const fks = [
      fk('roles', 'company_id', 'companies', 'r'),
      fk('employees', 'company_id', 'companies', 'c'),
      fk('employees', 'role_id', 'roles', 'n', true),
      fk('customers', 'company_id', 'companies', 'c'),
      fk('customer_advances', 'company_id', 'companies', 'r'),
      fk('customer_advances', 'customer_id', 'customers', 'r'),
    ];

    expect(order([...fks].reverse())).toEqual(order(fks));
  });

  it('catálogo vacío → plan vacío', () => {
    expect(buildPurgePlan([])).toEqual({ nullify: [], delete_order: [], cyclic_tables: [] });
  });
});

/**
 * SQL compartido por las acciones de inventario del panel superadmin
 * (`get-tenant-inventory` y `clear-tenant-inventory`), para que el resumen que
 * ve el admin y lo que realmente ocurre al vaciar se calculen con la MISMA
 * definición de "protegido".
 *
 * Todas las consultas reciben `$1 = company_id`.
 */

/** Productos de la company. Base de las CTE de protección (resumen completo). */
export const PRODUCT_TREE_CTE = `
WITH RECURSIVE prod AS (
  SELECT id, parent_id, is_archived, stock, cost
  FROM products
  WHERE company_id = $1
)`;

/** Igual, pero solo los productos de un lote (`$2 = ids`). */
export const BATCH_TREE_CTE = `
WITH RECURSIVE prod AS (
  SELECT id, parent_id, is_archived, stock, cost
  FROM products
  WHERE company_id = $1 AND id = ANY($2::bigint[])
)`;

/**
 * Siguiente lote del vaciado: hasta `$3` árboles COMPLETOS (raíz + presentaciones)
 * cuya raíz va después del cursor `$2`, con sus filas bloqueadas para que no
 * entre una venta entre la clasificación y el borrado. `depth` corta jerarquías
 * cíclicas.
 */
export const LOCK_BATCH_SQL = `
WITH RECURSIVE roots AS (
  SELECT p.id
  FROM products p
  WHERE p.company_id = $1
    AND p.id > $2
    AND (p.parent_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM products parent WHERE parent.id = p.parent_id AND parent.company_id = $1))
  ORDER BY p.id
  LIMIT $3
),
members AS (
  SELECT id, id AS root_id, 0 AS depth FROM roots
  UNION ALL
  SELECT child.id, m.root_id, m.depth + 1
  FROM products child
  JOIN members m ON child.parent_id = m.id
  WHERE child.company_id = $1 AND m.depth < 10
)
SELECT p.id, m.root_id
FROM members m
JOIN products p ON p.id = m.id
FOR UPDATE OF p`;

/** ¿La columna `ref` tiene líneas de venta, compra, nota o movimientos? */
const hasBusinessHistory = (ref: string): string => `(
         EXISTS (SELECT 1 FROM sale_invoice_lines  sl WHERE sl.product_id = ${ref})
      OR EXISTS (SELECT 1 FROM purchase_lines      pl WHERE pl.product_id = ${ref})
      OR EXISTS (SELECT 1 FROM credit_note_lines   cl WHERE cl.product_id = ${ref})
      OR EXISTS (SELECT 1 FROM inventory_movements im WHERE im.product_id = ${ref}))`;

/**
 * Marca cada producto como "protegido" (no se puede borrar, se archiva).
 *
 * Un producto está protegido si él mismo tiene historial de NEGOCIO —líneas de
 * venta, de compra, de nota de ajuste o movimientos de inventario— o si lo tiene
 * cualquier otro miembro de su ÁRBOL (base + presentaciones, a cualquier
 * profundidad). También lo está el componente de un combo con historial, para
 * no dejar ese combo archivado sin su composición. La propagación al árbol completo no es un capricho: `products.
 * parent_id` es FK NO ACTION, así que borrar un base cuyas presentaciones
 * sobreviven archivadas reventaría con violación de llave foránea.
 *
 * `product_cost_history` y `product_price_history` NO protegen: son historial
 * interno del producto y se borran con él (ver `clear-tenant-inventory`).
 *
 * La recursión lleva `depth` como cinturón de seguridad ante una jerarquía
 * cíclica (A → B → A) que colgaría la consulta.
 */
export const PRODUCT_PROTECTION_CTE = `
own_history AS (
  SELECT p.id,
         (${hasBusinessHistory('p.id')}
       OR EXISTS (SELECT 1 FROM combo_components cc
                   WHERE cc.component_product_id = p.id
                     AND ${hasBusinessHistory('cc.combo_product_id')})) AS has_history
  FROM prod p
),
-- Raíz del árbol de cada producto (un producto sin padre —o cuyo padre no está
-- en esta company— es su propia raíz).
tree AS (
  SELECT p.id, p.id AS root_id, 0 AS depth
  FROM prod p
  WHERE p.parent_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM prod parent WHERE parent.id = p.parent_id)
  UNION ALL
  SELECT child.id, t.root_id, t.depth + 1
  FROM prod child
  JOIN tree t ON child.parent_id = t.id
  WHERE t.depth < 10
),
root_history AS (
  SELECT t.root_id, bool_or(h.has_history) AS protected
  FROM tree t
  JOIN own_history h ON h.id = t.id
  GROUP BY t.root_id
),
protection AS (
  SELECT p.id,
         coalesce(rh.protected, h.has_history, false) AS protected
  FROM prod p
  LEFT JOIN tree t         ON t.id = p.id
  LEFT JOIN root_history rh ON rh.root_id = t.root_id
  LEFT JOIN own_history h   ON h.id = p.id
)`;

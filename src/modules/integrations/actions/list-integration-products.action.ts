import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { preciseNumber } from '@/common/utils/precision';
import { ProductImagesService } from '@/modules/product-images/product-images.service';
import {
  comboStockFromComponents,
  loadComboComponentsByCombo,
  type ComboComponentView,
} from '@/modules/products/internal/combo-components.helper';
import {
  computeChildStockDisplay,
  computeStockDisplay,
} from '@/modules/products/internal/compute-stock-display';

import type {
  IntegrationPresentationDto,
  IntegrationProductDto,
  IntegrationProductsPageDto,
} from '../dto/integration-product-response.dto';
import {
  INTEGRATION_PRODUCTS_DEFAULT_LIMIT,
  INTEGRATION_PRODUCTS_MAX_LIMIT,
} from '../dto/integration-products-query.dto';

/** Fila cruda del SQL. `pg` devuelve numeric/bigint como string. */
export interface RawIntegrationProductRow {
  id: string;
  parent_id: string | null;
  name: string;
  description: string | null;
  product_type: 'SIMPLE' | 'COMBO';
  sku_code: string | null;
  bar_code: string | null;
  stock: string | number;
  show_in_pos: boolean;
  image_path: string | null;
  created_at: Date | string;
  packaging_id: string | null;
  packaging_name: string | null;
  packaging_value: string | number | null;
  category_id: string | null;
  category_name: string | null;
  tax_code: string | null;
  tax_name: string | null;
  tax_rate: string | number | null;
  prices: RawPrice[] | null;
  has_more: boolean;
}

interface RawPrice {
  id: string | number;
  name: string | null;
  sale_price: string | number;
  iva_percentage: string | number;
  taxable_base: string | number;
  tax_amount: string | number;
}

/**
 * SQL del listado. Exportado para el test e2e y para el EXPLAIN.
 *
 * Diseño para rendimiento (una sola ida a la BD por página):
 *
 *   1. `page_plus`: keyset sobre `idx_products_company_active_bases`
 *      (`company_id, id` parcial `parent_id IS NULL AND NOT is_archived`) →
 *      Index Only Scan que se detiene en `limit + 1` filas, sin OFFSET ni
 *      ordenar en memoria. La fila extra solo dice si hay más páginas.
 *   2. `items`: las bases salen YA leídas del keyset (sin volver a la tabla) y
 *      sus presentaciones activas por `idx_products_parent_id` (UNION ALL, nada
 *      de `OR`, sin re-join contra `products` de todos los tenants).
 *   3. Precios agregados con `json_agg` en un LATERAL correlacionado
 *      (`idx_product_prices_product_id`): 1 fila por producto, sin fan-out.
 *   4. Imagen EFECTIVA resuelta en SQL (presentación vinculada → la del base,
 *      que ya viene en la página: sin self-join).
 *
 * Aislamiento: `company_id = $1` en las bases Y en las presentaciones. `$1`
 * siempre sale de la API key, nunca de la petición. Solo productos PROPIOS del
 * negocio: lo compartido por el principal no se expone desde la sucursal.
 */
export function buildIntegrationProductsSql(
  companyId: number,
  limit: number,
  startingAfter: number,
): { sql: string; params: unknown[] } {
  const columns = (alias: string): string => `
        ${alias}.id, ${alias}.parent_id, ${alias}.name, ${alias}.description,
        ${alias}.product_type, ${alias}.sku_code, ${alias}.bar_code, ${alias}.stock,
        ${alias}.show_in_pos, ${alias}.created_at, ${alias}.packaging_id,
        ${alias}.category_id, ${alias}.tax_rate_id`;
  const sql = `
    WITH page_plus AS MATERIALIZED (
      SELECT ${columns('b')}, b.image
        FROM products b
       WHERE b.company_id = $1
         AND b.parent_id IS NULL
         AND b.is_archived = false
         AND b.id > $2
       ORDER BY b.id
       LIMIT $3 + 1
    ),
    page AS MATERIALIZED (
      SELECT * FROM page_plus ORDER BY id LIMIT $3
    ),
    items AS (
      SELECT ${columns('pg')}, pg.image AS image_path
        FROM page pg
      UNION ALL
      SELECT ${columns('c')},
             -- Imagen EFECTIVA: la presentación vinculada usa la de su base.
             CASE WHEN c.use_parent_image = true THEN pg.image ELSE c.image END AS image_path
        FROM page pg
        JOIN products c ON c.parent_id = pg.id
       WHERE c.company_id = $1
         AND c.is_archived = false
    )
    SELECT
      i.id, i.parent_id, i.name, i.description, i.product_type, i.sku_code,
      i.bar_code, i.stock, i.show_in_pos, i.image_path, i.created_at,
      pk.id                   AS packaging_id,
      pk.name                 AS packaging_name,
      pk.value                AS packaging_value,
      cat.id                  AS category_id,
      cat.name                AS category_name,
      tr.code                 AS tax_code,
      tr.name                 AS tax_name,
      tr.rate                 AS tax_rate,
      COALESCE(pr.prices, '[]'::json) AS prices,
      (SELECT count(*) FROM page_plus) > $3 AS has_more
    FROM items i
    LEFT JOIN packagings pk ON pk.id = i.packaging_id
    LEFT JOIN categories cat ON cat.id = i.category_id
    LEFT JOIN tax_rates  tr  ON tr.id = i.tax_rate_id
    LEFT JOIN LATERAL (
      SELECT json_agg(
        json_build_object(
          'id',             pp.id,
          'name',           pp.name,
          'sale_price',     pp.sale_price,
          'iva_percentage', pp.iva_percentage,
          'taxable_base',   pp.taxable_base,
          'tax_amount',     pp.tax_amount
        ) ORDER BY pp.id
      ) AS prices
      FROM product_prices pp
      WHERE pp.product_id = i.id
    ) pr ON TRUE
    ORDER BY COALESCE(i.parent_id, i.id), i.parent_id NULLS FIRST, i.id
  `;
  return { sql, params: [String(companyId), String(startingAfter), limit] };
}

/**
 * `GET /integrations/v1/products` — inventario COMPLETO de un negocio para un
 * tercero: cada producto base con sus `presentations` anidadas.
 *
 * Por página: 1 consulta principal + (solo si hay combos) 1 de recetas + 1 lote
 * de firma de imágenes contra el caché en memoria.
 */
@Injectable()
export class ListIntegrationProductsAction {
  constructor(
    private readonly dataSource: DataSource,
    private readonly productImages: ProductImagesService,
  ) {}

  async execute(
    companyId: number,
    query: { limit?: number; starting_after?: number },
  ): Promise<IntegrationProductsPageDto> {
    const limit = Math.min(
      Math.max(1, query.limit ?? INTEGRATION_PRODUCTS_DEFAULT_LIMIT),
      INTEGRATION_PRODUCTS_MAX_LIMIT,
    );
    const startingAfter = query.starting_after ?? 0;
    const { sql, params } = buildIntegrationProductsSql(companyId, limit, startingAfter);

    // JIT apagado: una consulta de pocas cientos de filas nunca amortiza la
    // compilación (mismo hallazgo que en `FindAllProductsAction`).
    const rows = await this.dataSource.transaction(async (manager) => {
      await manager.query('SET LOCAL jit = off');
      return manager.query<RawIntegrationProductRow[]>(sql, params);
    });

    const comboIds = rows.filter((r) => r.product_type === 'COMBO').map((r) => Number(r.id));
    const recipes =
      comboIds.length > 0
        ? await loadComboComponentsByCombo(this.dataSource.manager, companyId, comboIds)
        : new Map<number, ComboComponentView[]>();

    const imageUrls = await this.productImages.resolveUrls(
      rows.map((r) => r.image_path),
      companyId,
    );

    return assembleIntegrationProductsPage(rows, recipes, imageUrls);
  }
}

/**
 * Arma la página: bases en orden de id con sus presentaciones anidadas.
 * Exportada para tests unitarios (pura, sin BD).
 */
export function assembleIntegrationProductsPage(
  rows: readonly RawIntegrationProductRow[],
  recipes: ReadonlyMap<number, ComboComponentView[]>,
  imageUrls: ReadonlyMap<string, string>,
): IntegrationProductsPageDto {
  const bases: IntegrationProductDto[] = [];
  const baseById = new Map<string, { dto: IntegrationProductDto; stock: number }>();
  const children: RawIntegrationProductRow[] = [];

  for (const row of rows) {
    if (row.parent_id !== null) {
      children.push(row);
      continue;
    }
    const stock = Number(row.stock);
    const isCombo = row.product_type === 'COMBO';
    const recipe = isCombo ? (recipes.get(Number(row.id)) ?? []) : null;
    const dto: IntegrationProductDto = {
      ...toItem(row, imageUrls),
      stock: recipe
        ? comboStockFromComponents(recipe)
        : computeStockDisplay(stock, nullableNumber(row.packaging_value)),
      product_type: isCombo ? 'COMBO' : 'SIMPLE',
      ...(recipe
        ? {
            components: recipe.map((c) => ({
              product_id: c.component_product_id,
              name: c.name,
              quantity: Number(c.quantity),
            })),
          }
        : {}),
      presentations: [],
    };
    bases.push(dto);
    baseById.set(row.id, { dto, stock });
  }

  for (const row of children) {
    const parent = baseById.get(row.parent_id as string);
    if (!parent) {
      continue;
    }
    parent.dto.presentations.push({
      ...toItem(row, imageUrls),
      stock: computeChildStockDisplay(
        parent.stock,
        Number(row.stock),
        nullableNumber(row.packaging_value),
      ),
    });
  }

  const hasMore = rows.length > 0 && rows[0].has_more === true;
  const last = bases[bases.length - 1];
  return {
    data: bases,
    has_more: hasMore,
    next_starting_after: hasMore && last ? last.id : null,
  };
}

function toItem(
  row: RawIntegrationProductRow,
  imageUrls: ReadonlyMap<string, string>,
): IntegrationPresentationDto {
  return {
    id: Number(row.id),
    name: row.name,
    description: row.description ?? null,
    sku_code: row.sku_code ?? null,
    bar_code: row.bar_code ?? null,
    category:
      row.category_id !== null
        ? { id: Number(row.category_id), name: row.category_name ?? '' }
        : null,
    packaging:
      row.packaging_id !== null
        ? {
            id: Number(row.packaging_id),
            name: row.packaging_name ?? '',
            value: Number(row.packaging_value ?? 0),
          }
        : null,
    tax_rate:
      row.tax_code !== null
        ? {
            code: row.tax_code,
            name: row.tax_name ?? '',
            rate: preciseNumber(row.tax_rate ?? 0, 2),
          }
        : null,
    stock: 0,
    show_in_pos: row.show_in_pos === true,
    image_url: row.image_path ? (imageUrls.get(row.image_path) ?? null) : null,
    prices: (row.prices ?? []).map((price) => ({
      id: Number(price.id),
      name: price.name ?? '',
      sale_price: preciseNumber(price.sale_price ?? 0, 2),
      iva_percentage: preciseNumber(price.iva_percentage ?? 0, 4),
      taxable_base: preciseNumber(price.taxable_base ?? 0, 2),
      tax_amount: preciseNumber(price.tax_amount ?? 0, 2),
    })),
    created_at: (row.created_at instanceof Date
      ? row.created_at
      : new Date(row.created_at)
    ).toISOString(),
  };
}

function nullableNumber(value: string | number | null): number | null {
  return value === null || value === undefined ? null : Number(value);
}

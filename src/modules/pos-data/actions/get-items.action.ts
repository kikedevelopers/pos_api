import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

import { ProductType } from '@/modules/products/entities/product.entity';
import {
  accessibleCompanyIdsSql,
  accessibleProductsPredicate,
} from '@/modules/products/internal/accessible-products.helper';
import {
  comboStockFromComponents,
  loadComboRecipes,
} from '@/modules/products/internal/combo-components.helper';
import {
  computeChildStockDisplay,
  computeStockDisplay,
} from '@/modules/products/internal/compute-stock-display';
import {
  isProductVariantsEnabled,
  loadActiveVariantsByProduct,
} from '@/modules/products/internal/product-variants.helper';

/**
 * Item normalizado expuesto al frontend POS. Réplica del shape PlacePos
 * `normalizeProduct` pero SIN `stock`/`hash`/`is_purchasable` (no existen
 * en el modelo actual — ver TODO en `Product.entity.ts`).
 */
export interface PosItem {
  id: number;
  name: string;
  cost: number;
  bar_code: string;
  sku_code: string;
  parent_id: number | null;
  packaging_id: number | null;
  /**
   * Tipo del producto. El POS lo usa para etiquetar la tarjeta ("Combo" vs
   * "Base"/"Presentación"). Un COMBO no tiene stock propio: se vende
   * explotando su receta contra el stock de los componentes.
   */
  product_type: ProductType;
  packaging: { id: number; name: string; value: number; is_auto: boolean } | null;
  prices: { id: number; sale_price: number; profit: number; margin: number }[];
  /**
   * Padre de una presentación. `stock` va CRUDO (unidad mínima) porque el
   * caché optimista del POS lo usa como base para recalcular la
   * disponibilidad de los hermanos tras vender — espejo de PlacePos
   * (`PosProductParent`), donde este campo siempre viajó.
   */
  parent: { id: number; name: string; stock: number; cost: number } | null;
  /**
   * Stock que ve el usuario, en la MISMA unidad que el módulo de inventario
   * (`stock_display`): paquetes para un base con empaque, unidades derivadas
   * del padre para una presentación, y unidades armables para un combo.
   */
  stock: number;
  /**
   * FASE 2 (COMPARTIR): `true` si el producto NO es de la company activa sino
   * compartido por el principal. El front lo muestra como solo-lectura.
   */
  is_shared: boolean;
  /** Company DUEÑA real del producto (el principal si es compartido). */
  owner_company_id: number;
  /** Ruta del objeto en el bucket. `null` si el item no tiene imagen. */
  image: string | null;
  /**
   * URL firmada temporal para pintar la imagen en la tarjeta del POS. La
   * resuelve en lote `PosDataService` contra el caché en memoria. `null` = sin
   * imagen o firma no disponible (el POS pinta el placeholder).
   */
  image_url: string | null;
  /**
   * Descripción libre del producto. La usa el modal de detalle del catálogo
   * (PWA); el POS no la muestra en la tarjeta. `null` si nunca se cargó.
   */
  description: string | null;
  /**
   * VARIANTES del producto dueño del stock (una presentación hereda las de su
   * base). Solo viaja si la company dueña tiene la feature activa y el producto
   * tiene variantes; ausente en cualquier otro caso (payload idéntico al de
   * siempre).
   */
  variants?: PosItemVariant[];
}

/** Variante vendible en el POS. */
export interface PosItemVariant {
  id: number;
  name: string;
  /** Disponibilidad en la MISMA unidad que `PosItem.stock` de este item. */
  stock: number;
  /** Stock CRUDO en unidad mínima (base para el caché optimista del POS). */
  stock_units: number;
}

/**
 * VARIANTES: adjunta a cada item (no combo) las variantes ACTIVAS de su
 * producto dueño del stock, convirtiendo su stock a la unidad del item (igual
 * que `stock`: paquetes del base, o unidades de la presentación). No-op si
 * ninguna company dueña tiene la feature activa.
 */
export async function attachPosItemVariants(
  manager: EntityManager,
  items: PosItem[],
): Promise<PosItem[]> {
  const candidates = items.filter((i) => i.product_type !== ProductType.COMBO);
  if (candidates.length === 0) {
    return items;
  }
  const owners = [...new Set(candidates.map((i) => i.owner_company_id))];
  const enabledOwners = new Set<number>();
  for (const owner of owners) {
    if (await isProductVariantsEnabled(manager, owner)) {
      enabledOwners.add(owner);
    }
  }
  if (enabledOwners.size === 0) {
    return items;
  }
  const eligible = candidates.filter((i) => enabledOwners.has(i.owner_company_id));
  const byProduct = await loadActiveVariantsByProduct(
    manager,
    eligible.map((i) => i.parent_id ?? i.id),
  );
  for (const item of eligible) {
    const variants = byProduct.get(item.parent_id ?? item.id);
    if (!variants || variants.length === 0) {
      continue;
    }
    const packagingValue = item.packaging?.value ?? null;
    item.variants = variants.map((v) => ({
      id: v.id,
      name: v.name,
      stock: computeStockDisplay(v.stock, packagingValue),
      stock_units: v.stock,
    }));
  }
  return items;
}

/**
 * `GET /pos-data/items`. Listado pre-agregado de items vendibles en POS.
 *
 * Espejo PlacePos (`pos-data.routes.ts → GET /items`), incluido el cálculo del
 * stock mostrado, que sigue las MISMAS tres reglas del inventario
 * (`toProductResponseDto`) para que el POS y el inventario nunca discrepen:
 *
 *   - base:         `stock / packaging.value`
 *   - presentación: `stock_del_PADRE / packaging.value_del_HIJO`
 *   - combo:        unidades armables con el stock de sus componentes
 *
 * Filtramos `show_in_pos = true` para PADRES e hijos, con el truco de PlacePos
 * para mostrar hijos cuando el padre está oculto.
 *
 * Multi-tenancy: `repo.find({ where: { company_id, ... } })` filtra por el
 * tenant del JWT.
 */
/**
 * Fila cruda del SQL de items POS. `bigint`/`numeric` llegan como `string`
 * desde el driver `pg`; `created_at` como `Date`; `prices` como array JSON ya
 * parseado. El LATERAL agrega los precios en 1 fila por producto.
 */
interface RawPosItemRow {
  id: string;
  name: string;
  cost: string | number;
  bar_code: string | null;
  sku_code: string | null;
  parent_id: string | null;
  packaging_id: string | null;
  product_type: ProductType | null;
  packaging__id: string | null;
  packaging__name: string | null;
  packaging__value: string | number | null;
  packaging__is_auto: boolean | null;
  show_in_pos: boolean;
  created_at: Date | string;
  /** Stock CRUDO en unidad mínima; el post-proceso lo convierte a display. */
  stock: string | number;
  company_id: string;
  image: string | null;
  use_parent_image: boolean | null;
  description: string | null;
  prices:
    | {
        id: number | string;
        sale_price: number | string;
        profit: number | string;
        margin: number | string;
      }[]
    | null;
}

/**
 * SQL de `GET /pos-data/items`. Exportado para los tests de equivalencia.
 *
 * 1 FILA POR PRODUCTO. `prices` agregado vía LEFT JOIN LATERAL correlacionado
 * (usa `idx_product_prices_product_id`), packaging como LEFT JOIN escalar. NO
 * se hidratan entidades TypeORM.
 *
 * Optimización (oct 2026) — mismas filas y mismos valores que antes
 * (verificado contra la consulta anterior en todas las companies):
 *   - `p.company_id IN (companies candidatas)` antes del predicado de acceso:
 *     usa el índice por company en vez de evaluar el `OR` del predicado sobre
 *     el catálogo de TODOS los tenants. El predicado sigue siendo el gate.
 *   - Precios con `json_agg` (texto) en vez de `jsonb`: el mapeo los
 *     reconstruye con claves explícitas y `Number(...)`, salida idéntica.
 *   - `ORDER BY p.id`: los empates de `created_at` (imports masivos) ya no
 *     dependen del plan; el orden final lo siguen poniendo los `sort` de JS.
 */
export function buildPosItemsSql(companyId: number): { sql: string; params: unknown[] } {
  // FASE 2: WHERE de visibilidad = propios + compartidos (predicado reusable).
  const accessPred = accessibleProductsPredicate('p', companyId, 1);
  const sql = `
    SELECT
      p.id            AS id,
      p.name          AS name,
      p.cost          AS cost,
      p.bar_code      AS bar_code,
      p.sku_code      AS sku_code,
      p.parent_id     AS parent_id,
      p.packaging_id  AS packaging_id,
      p.product_type  AS product_type,
      p.show_in_pos   AS show_in_pos,
      p.created_at    AS created_at,
      p.stock         AS stock,
      p.company_id    AS company_id,
      p.image         AS image,
      p.use_parent_image AS use_parent_image,
      p.description   AS description,
      pk.id           AS packaging__id,
      pk.name         AS packaging__name,
      pk.value        AS packaging__value,
      pk.is_auto      AS packaging__is_auto,
      COALESCE(pr.prices, '[]'::json) AS prices
    FROM products p
    LEFT JOIN packagings pk ON pk.id = p.packaging_id
    LEFT JOIN LATERAL (
      SELECT json_agg(
        json_build_object(
          'id',         pp.id,
          'sale_price', pp.sale_price,
          'profit',     pp.profit,
          'margin',     pp.margin
        ) ORDER BY pp.id
      ) AS prices
      FROM product_prices pp
      WHERE pp.product_id = p.id
    ) pr ON TRUE
    WHERE p.company_id IN (${accessibleCompanyIdsSql('$1')})
      AND ${accessPred.sql}
      AND p.is_archived = false
    ORDER BY p.id
  `;
  return { sql, params: [...accessPred.params] };
}

@Injectable()
export class GetItemsAction {
  constructor(private readonly dataSource: DataSource) {}

  async execute(companyId: number): Promise<PosItem[]> {
    const { sql, params } = buildPosItemsSql(companyId);

    // JIT apagado SOLO para esta consulta: con el `OR` del predicado de acceso
    // el planificador sobreestima el costo y Postgres compilaba la consulta a
    // código nativo en CADA carga del POS (más de la mitad del tiempo, puro
    // CPU). Una consulta de ~2.500 filas nunca amortiza esa compilación.
    // `SET LOCAL` muere con la transacción.
    const rows = await this.dataSource.transaction(async (manager) => {
      await manager.query('SET LOCAL jit = off');
      return manager.query<RawPosItemRow[]>(sql, params);
    });

    const normalized = rows.map((p) => ({
      id: Number(p.id),
      name: p.name,
      cost: Number(p.cost),
      bar_code: p.bar_code ?? '',
      sku_code: p.sku_code ?? '',
      parent_id: p.parent_id ? Number(p.parent_id) : null,
      packaging_id: p.packaging_id ? Number(p.packaging_id) : null,
      // Fallback a SIMPLE: la columna es NOT NULL con default, pero el mapeo
      // no debe romperse si la fila llega de un dump antiguo.
      product_type: p.product_type ?? ProductType.SIMPLE,
      packaging:
        p.packaging__id !== null
          ? {
              id: Number(p.packaging__id),
              name: p.packaging__name as string,
              value: Number(p.packaging__value),
              // Los empaques "auto" (peso/monto variable) tienen nombre UUID
              // interno: el POS necesita la bandera para mostrar una etiqueta
              // genérica en vez del UUID.
              is_auto: p.packaging__is_auto === true,
            }
          : null,
      show_in_pos: p.show_in_pos,
      created_at: p.created_at instanceof Date ? p.created_at : new Date(p.created_at),
      prices: (p.prices ?? []).map((pr) => ({
        id: Number(pr.id),
        sale_price: Number(pr.sale_price),
        profit: Number(pr.profit),
        margin: Number(pr.margin),
      })),
      // Stock CRUDO (unidad mínima). El display se calcula abajo, cuando ya
      // se conoce la relación padre/hijo y la receta de los combos.
      stock: Number(p.stock),
      owner_company_id: Number(p.company_id),
      is_shared: Number(p.company_id) !== companyId,
      image: p.image ?? null,
      use_parent_image: p.use_parent_image === true,
      description: p.description ?? null,
    }));

    const allParents = normalized.filter((p) => p.parent_id === null);
    const parentMap = new Map(allParents.map((p) => [p.id, p]));

    const childrenByParent = new Map<number, typeof normalized>();
    for (const child of normalized.filter((p) => p.parent_id !== null && p.show_in_pos)) {
      if (child.parent_id === null) {
        continue;
      }
      if (!parentMap.has(child.parent_id)) {
        continue;
      }
      const list = childrenByParent.get(child.parent_id) ?? [];
      list.push(child);
      childrenByParent.set(child.parent_id, list);
    }
    childrenByParent.forEach((children) =>
      children.sort((a, b) => a.created_at.getTime() - b.created_at.getTime()),
    );

    const orderedParents = allParents
      .filter((p) => p.show_in_pos || (childrenByParent.get(p.id)?.length ?? 0) > 0)
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime());

    // Recetas de los combos VISIBLES: sin ellas su stock saldría 0, que no es
    // "dato ausente" sino dato falso (el inventario mostraría otra cifra).
    // Sin combos no cuesta ni una query.
    const recipeByCombo = await loadComboRecipes(
      this.dataSource.manager,
      orderedParents
        .filter((p) => p.show_in_pos && p.product_type === ProductType.COMBO)
        .map((p) => ({ id: p.id, owner_company_id: p.owner_company_id })),
      companyId,
    );

    const items: PosItem[] = [];
    for (const parent of orderedParents) {
      const children = (childrenByParent.get(parent.id) ?? []).map((child) => {
        return {
          id: child.id,
          name: child.name,
          cost: child.cost,
          bar_code: child.bar_code,
          sku_code: child.sku_code,
          parent_id: child.parent_id,
          packaging_id: child.packaging_id,
          product_type: child.product_type,
          packaging: child.packaging,
          prices: child.prices,
          // Presentación: su disponibilidad sale del stock del PADRE dividido
          // por SU propio packaging_value (el hijo no tiene stock propio).
          stock: computeChildStockDisplay(
            parent.stock,
            child.stock,
            child.packaging?.value ?? null,
          ),
          parent: {
            id: parent.id,
            name: parent.name,
            stock: parent.stock,
            cost: parent.cost,
          },
          is_shared: child.is_shared,
          owner_company_id: child.owner_company_id,
          // Presentación vinculada: pinta la imagen del BASE (no tiene propia).
          // La firma se resuelve en lote fuera de esta action (PosDataService).
          image: child.use_parent_image ? parent.image : child.image,
          image_url: null,
          description: child.description,
        };
      });
      if (parent.show_in_pos) {
        items.push({
          id: parent.id,
          name: parent.name,
          cost: parent.cost,
          bar_code: parent.bar_code,
          sku_code: parent.sku_code,
          parent_id: parent.parent_id,
          packaging_id: parent.packaging_id,
          product_type: parent.product_type,
          packaging: parent.packaging,
          prices: parent.prices,
          // Un COMBO no tiene stock propio: su disponibilidad son las unidades
          // armables con la receta. El resto usa stock / packaging.value.
          stock:
            parent.product_type === ProductType.COMBO
              ? comboStockFromComponents(recipeByCombo.get(parent.id) ?? [])
              : computeStockDisplay(parent.stock, parent.packaging?.value ?? null),
          parent: null,
          is_shared: parent.is_shared,
          owner_company_id: parent.owner_company_id,
          image: parent.image,
          image_url: null,
          description: parent.description,
        });
      }
      items.push(...children);
    }

    return attachPosItemVariants(this.dataSource.manager, items);
  }
}

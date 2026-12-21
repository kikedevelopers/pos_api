import { Injectable } from '@nestjs/common';
import { DataSource, QueryFailedError, type EntityManager } from 'typeorm';

import { calculateMargin, calculateProfit, preciseNumber } from '@/common/utils/precision';
import {
  normalizeNameSql,
  resolveCategoryIdByName,
} from '@/modules/categories/internal/category-lookups';
import { normalizeExternalImageUrl } from '@/modules/product-images/internal/external-image-url';
import { ProductImagesService } from '@/modules/product-images/product-images.service';
import { PG_UNIQUE_VIOLATION } from '@/modules/categories/internal/constraint-errors';
import {
  propagateComponentCostToCombos,
  propagateParentCostToChildren,
} from '@/modules/purchases/internal/recalculate-product-costs.helper';

import type { BulkItemDto, BulkProductsResponseDto } from '../dto/bulk-products.dto';
import { Packaging } from '@/modules/packagings/entities/packaging.entity';
import { Product, ProductType } from '../entities/product.entity';
import { ProductPrice } from '../entities/product-price.entity';
import { adjustInventory } from '../internal/adjust-inventory.helper';
import { assertNotUsedInActiveCombos } from '../internal/combo-components.helper';
import { toMinimalStock } from '../internal/compute-stock-display';
import { propagateCategoryToChildren } from '../internal/propagate-category.helper';
import { translateProductConstraintError } from '../internal/constraint-errors';

import type { ProductCreator } from './create-product.action';

/**
 * Procesa una batch de items. Endpoint `POST /inventory/bulk`.
 *
 * Espejo de la lógica de importación masiva de PlacePos
 * (`inventory.routes.ts` → `processBulkItem`), pero AISLADA por `company_id`.
 *
 * --------------------------------------------------------------------------
 * Reglas por item (paridad PlacePos)
 * --------------------------------------------------------------------------
 *
 *   - `cost = item.cost ?? 0`.
 *   - `validPrices` = `prices` con `sale_price > 0`, recalculando
 *     `profit`/`margin` con Big.js (el server es la fuente de verdad).
 *   - `tieneCodigo = !!(sku_code?.trim() || bar_code?.trim())`.
 *   - Si `tieneCodigo` → busca un producto activo de la company de forma
 *     SECUENCIAL priorizando SKU: primero por `sku_code` (si vino), y si no
 *     hay match, por `bar_code` (si vino). Existe → UPDATE; no → CREATE.
 *     (Evita el match cruzado SKU↔barcode del `OR` que podía tocar el
 *     producto equivocado — hallazgo adversarial #1.)
 *   - Si NO `tieneCodigo` → CREATE (no se puede identificar a quién actualizar).
 *   - CREATE sin precios válidos → conflict `'No tiene precios válidos.'`.
 *   - CREATE: `category` find-or-create por nombre (scoped). `show_in_pos`
 *     default `true` / `is_purchasable` default `false` cuando `undefined`.
 *   - UPDATE: `category`/`show_in_pos`/`is_purchasable`/`stock`/`product_type`
 *     se SETEAN si vienen y se PRESERVAN si `undefined`. Los precios se
 *     reemplazan SOLO si `validPrices.length > 0`.
 *   - NO-OP → `skipped`: si el estado resuelto coincide con el existente en
 *     TODOS los campos que el bulk puede cambiar, no se escribe nada (ni
 *     inventario) y se cuenta como `skipped` (hallazgo adversarial #2).
 *   - Stock en UPDATE: se ajusta de forma AUDITADA (delta vs stock actual)
 *     vía `adjustInventory` con reason `BULK_IMPORT` cuando `item.stock`
 *     viene definido y difiere del actual.
 *
 * --------------------------------------------------------------------------
 * Aislamiento de errores
 * --------------------------------------------------------------------------
 *
 * Cada item se procesa en su PROPIA transacción. Si uno falla, los otros se
 * procesan igual (PlacePos hace lo mismo: un try/catch por iteración). Las
 * violaciones de unicidad de Postgres (23505) se traducen a un `conflict`
 * con mensaje claro vía `translateProductConstraintError`.
 *
 * Multi-tenant: TODA query filtra por `company_id`.
 *
 * Imagen (columna "URL imagen"): ausente → no se toca; vacía → se quita la que
 * tenga; con enlace → se guarda el enlace. El archivo del bucket que quede sin
 * dueño se borra DESPUÉS de confirmar la transacción del item.
 */
@Injectable()
export class BulkProcessProductsAction {
  constructor(
    private readonly dataSource: DataSource,
    private readonly productImagesService: ProductImagesService,
  ) {}

  async execute(
    items: BulkItemDto[],
    companyId: number,
    actor: ProductCreator,
  ): Promise<BulkProductsResponseDto> {
    const stats: BulkProductsResponseDto = {
      created: 0,
      updated: 0,
      skipped: 0,
      conflicts: [],
    };

    // Procesar BASES antes que PRESENTACIONES: una presentación resuelve su padre
    // por nombre en la BD, así que el base debe estar creado/commiteado antes
    // (cada item va en su propia transacción). El front además ordena bases-primero
    // globalmente. Orden estable (índice) para no alterar el resto del lote.
    const ordered = items
      .map((item, idx) => ({ item, idx }))
      .sort((a, b) => {
        const aPres = a.item.base_name !== undefined && !!a.item.base_name.trim();
        const bPres = b.item.base_name !== undefined && !!b.item.base_name.trim();
        if (aPres === bPres) {
          return a.idx - b.idx;
        }
        return aPres ? 1 : -1;
      })
      .map((x) => x.item);

    for (const item of ordered) {
      try {
        const outcome = await this.processOne(item, companyId, actor);
        // Solo con la fila ya confirmada: si hubiera rollback, el archivo tendría
        // que seguir ahí. `removeImages` ignora los enlaces externos.
        if (outcome.kind === 'updated' && outcome.released_image) {
          await this.productImagesService.removeImages([outcome.released_image], companyId);
        }
        if (outcome.kind === 'created') {
          stats.created += 1;
        } else if (outcome.kind === 'updated') {
          stats.updated += 1;
        } else if (outcome.kind === 'skipped') {
          stats.skipped += 1;
        } else if (outcome.kind === 'conflict') {
          stats.conflicts.push({ name: item.name || 'unknown', reason: outcome.reason });
        }
      } catch (err) {
        stats.conflicts.push({
          name: item.name || 'unknown',
          reason: extractConflictReason(err),
        });
      }
    }

    return stats;
  }

  private async processOne(
    item: BulkItemDto,
    companyId: number,
    actor: ProductCreator,
  ): Promise<BulkOutcome> {
    return this.dataSource.transaction<BulkOutcome>(async (manager) => {
      const trimmedName = item.name?.trim();
      if (!trimmedName) {
        return { kind: 'conflict', reason: 'Nombre vacío.' };
      }

      // undefined = no tocar; null = quitar; string = enlace ya normalizado.
      // Se valida ANTES de escribir: un enlace mal escrito jamás borra la foto.
      let image: string | null | undefined;
      if (item.image_url !== undefined && item.image_url !== null) {
        const raw = item.image_url.trim();
        image = raw ? normalizeExternalImageUrl(raw) : null;
        if (raw && !image) {
          return { kind: 'conflict', reason: 'El enlace de la imagen no es válido.' };
        }
      }

      const sku = item.sku_code?.trim() || null;
      const bar = item.bar_code?.trim() || null;

      // Match por SKU → barcode → NOMBRE (find-or-nothing). Un producto SIN
      // código solo se identifica por nombre; si existe → UPDATE.
      const existing = await findExistingByCode(manager, companyId, sku, bar, trimmedName);

      // Costo efectivo: si la fila trae costo válido se usa; si se OMITE en un
      // update (fila que solo actualiza otros campos) se PRESERVA el existente
      // para no pisarlo a 0. En create sin costo → 0.
      const cost =
        item.cost != null && Number.isFinite(item.cost) ? item.cost : existing ? existing.cost : 0;
      const validPrices = buildBulkPrices(item.prices, cost);

      const ctx: ItemContext = { trimmedName, cost, sku, bar, validPrices, image };

      // La importación masiva NO sabe expresar una receta: un COMBO se queda
      // fuera del lote (se reporta como conflicto) en vez de ser degradado a
      // producto simple y perder su receta y su costo derivado.
      if (existing?.product_type === ProductType.COMBO) {
        return {
          kind: 'conflict',
          reason: 'Es un combo: se edita desde su formulario, no por importación.',
        };
      }

      if (existing) {
        return this.applyUpdate(manager, companyId, actor, existing, item, ctx);
      }

      return this.applyCreate(manager, companyId, actor, item, ctx);
    });
  }

  /**
   * CREATE de un producto nuevo. Falla con conflict si no trae precios
   * válidos (paridad PlacePos).
   */
  private async applyCreate(
    manager: EntityManager,
    companyId: number,
    actor: ProductCreator,
    item: BulkItemDto,
    ctx: ItemContext,
  ): Promise<BulkOutcome> {
    if (ctx.validPrices.length === 0) {
      return { kind: 'conflict', reason: 'No tiene precios válidos.' };
    }

    const h = await resolveHierarchy(manager, item, null, companyId, actor);
    const isPresentation = h.kind === 'presentation';

    // Presentación: costo DERIVADO del base, stock 0 (se deriva del padre),
    // categoría HEREDADA, parent_id/packaging_id; precios recalculados contra el
    // costo derivado. Base: categoría find-or-create, empaque opcional, stock
    // (paquetes) → mínima con el valor del empaque.
    const resolvedCost = isPresentation ? (h.derivedCost as number) : ctx.cost;
    const resolvedStock = isPresentation ? 0 : toMinimalStock(item.stock ?? 0, h.packagingValue);
    const resolvedCategoryId = isPresentation
      ? (h.inheritedCategoryId ?? null)
      : await resolveCategoryIdByName(manager, item.category, companyId);
    const resolvedParentId = isPresentation ? (h.parentId as string) : null;
    const resolvedPackagingId = isPresentation
      ? (h.packagingIdFromColumn as string)
      : (h.packagingIdFromColumn ?? null);
    // Precios: para presentación, profit/margin contra el costo DERIVADO.
    const pricesToInsert = isPresentation
      ? ctx.validPrices.map((p) => ({
          sale_price: p.sale_price,
          profit: calculateProfit(p.sale_price, resolvedCost),
          margin: calculateMargin(p.sale_price, resolvedCost),
        }))
      : ctx.validPrices;

    let created: Product;
    try {
      created = await manager.save(
        Product,
        manager.create(Product, {
          company_id: String(companyId),
          name: ctx.trimmedName,
          description: item.description?.trim() || null,
          sku_code: ctx.sku,
          bar_code: ctx.bar,
          category_id: resolvedCategoryId,
          parent_id: resolvedParentId,
          packaging_id: resolvedPackagingId,
          cost: resolvedCost,
          stock: resolvedStock,
          // El Excel no lleva receta: la importación solo crea productos
          // simples y presentaciones, nunca combos.
          product_type: ProductType.SIMPLE,
          image: ctx.image ?? null,
          show_in_pos: item.show_in_pos === undefined ? true : item.show_in_pos,
          is_purchasable: item.is_purchasable === undefined ? false : item.is_purchasable,
          is_archived: false,
          created_by: actor.fullName,
          created_by_id: String(actor.id),
        }),
      );
    } catch (error) {
      translateProductConstraintError(error);
      throw error;
    }

    await manager.insert(
      ProductPrice,
      pricesToInsert.map((p) => buildPriceInsert(p, companyId, created.id, actor)),
    );

    return { kind: 'created' };
  }

  /**
   * UPDATE de un producto existente identificado por código. Preserva los
   * campos `undefined`; reemplaza precios solo si hay `validPrices`.
   *
   * HALLAZGO #2: si el estado resuelto coincide en TODOS los campos que el
   * bulk puede cambiar (name, sku_code, bar_code, cost, stock, product_type,
   * show_in_pos, is_purchasable, category_id y el set de precios), se cuenta
   * como `skipped` SIN tocar la BD ni el inventario. Un re-import idéntico no
   * debe inflar `updated` ni generar movimientos de inventario espurios.
   */
  private async applyUpdate(
    manager: EntityManager,
    companyId: number,
    actor: ProductCreator,
    existing: ExistingProduct,
    item: BulkItemDto,
    ctx: ItemContext,
  ): Promise<BulkOutcome> {
    // Estado resuelto de los flags/tipo (aplicando la semántica de preservación).
    // Un COMBO nunca llega aquí (se filtra antes); el import solo maneja
    // productos simples y presentaciones.
    const resolvedType = ProductType.SIMPLE;
    const resolvedShowInPos =
      item.show_in_pos === undefined ? existing.show_in_pos : item.show_in_pos;
    const resolvedIsPurchasable =
      item.is_purchasable === undefined ? existing.is_purchasable : item.is_purchasable;

    // Jerarquía (columnas "Base"/"Empaque"): resuelve base/presentación/preservar
    // y los campos derivados. Ver resolveHierarchy.
    const h = await resolveHierarchy(manager, item, existing, companyId, actor);
    const isPresentation = h.kind === 'presentation';

    // El formulario ya impide convertir en presentación un producto que
    // alimenta la receta de un combo; el import debe respetar la misma regla.
    // Si no, la línea expandida (que viaja en unidad mínima) se aplicaría sobre
    // el padre NUEVO: descuento del producto equivocado y en otra magnitud.
    if (isPresentation && existing.parent_id === null) {
      await assertNotUsedInActiveCombos(
        manager,
        companyId,
        [Number(existing.id)],
        'convertir en presentación',
      );
    }

    // parent_id: presentación → base.id; base → null; preservar → el actual.
    const resolvedParentId = isPresentation
      ? (h.parentId as string)
      : h.kind === 'base'
        ? null
        : existing.parent_id;
    // packaging_id: presentación/base con columna Empaque → el resuelto; sin
    // columna → preservar el actual.
    const resolvedPackagingId = isPresentation
      ? (h.packagingIdFromColumn as string)
      : h.packagingIdFromColumn !== undefined
        ? h.packagingIdFromColumn
        : existing.packaging_id;
    // cost: presentación DERIVADO; base/preservar → passthrough del Excel.
    const resolvedCost = isPresentation ? (h.derivedCost as number) : ctx.cost;
    // stock: presentación = 0 (se deriva del padre); base/preservar = paquetes →
    // mínima con el valor del empaque a usar. Si item.stock undefined → preservar.
    const resolvedStock = isPresentation
      ? 0
      : item.stock === undefined
        ? existing.stock
        : toMinimalStock(item.stock, h.packagingValue);

    // category: presentación HEREDA del padre; base/preservar → find-or-create
    // (solo si trae categoría) o preservar.
    const itemHasCategory = !(item.category === undefined || item.category.trim() === '');
    const resolvedCategoryId = isPresentation
      ? (h.inheritedCategoryId ?? null)
      : itemHasCategory
        ? await resolveCategoryIdByName(manager, item.category, companyId)
        : existing.category_id;

    // description: undefined/'' → PRESERVAR la actual; con valor → reemplazar (trim).
    const itemHasDescription = !(item.description === undefined || item.description.trim() === '');
    const resolvedDescription = itemHasDescription
      ? item.description!.trim()
      : existing.description;

    // sku_code/bar_code: preserve-on-empty. null → preservar; con valor → reemplazar.
    const resolvedSku = ctx.sku ?? existing.sku_code;
    const resolvedBar = ctx.bar ?? existing.bar_code;

    // Precios a escribir (presentación: profit/margin contra el costo DERIVADO).
    const resolvedPrices = isPresentation
      ? ctx.validPrices.map((p) => ({
          sale_price: p.sale_price,
          profit: calculateProfit(p.sale_price, resolvedCost),
          margin: calculateMargin(p.sale_price, resolvedCost),
        }))
      : ctx.validPrices;

    // Imagen: una presentación vinculada a la del base no tiene foto propia, así
    // que una celda vacía la deja como está; un enlace propio la desvincula.
    const resolvedImage = ctx.image === undefined ? existing.image : ctx.image;
    const unlinksParentImage = !!ctx.image && existing.use_parent_image;
    const imageChanged = resolvedImage !== existing.image || unlinksParentImage;

    // ----- Detección de no-op (skipped) ANTES de cualquier escritura. -----
    const existingSalePrices = await loadSalePrices(manager, companyId, existing.id);
    const isNoOp =
      !imageChanged &&
      existing.name === ctx.trimmedName &&
      existing.description === resolvedDescription &&
      existing.sku_code === resolvedSku &&
      existing.bar_code === resolvedBar &&
      preciseNumber(existing.cost, 2) === preciseNumber(resolvedCost, 2) &&
      preciseNumber(existing.stock, 4) === preciseNumber(resolvedStock, 4) &&
      existing.product_type === resolvedType &&
      existing.show_in_pos === resolvedShowInPos &&
      existing.is_purchasable === resolvedIsPurchasable &&
      existing.category_id === resolvedCategoryId &&
      existing.parent_id === resolvedParentId &&
      existing.packaging_id === resolvedPackagingId &&
      (ctx.validPrices.length === 0 ||
        salePriceSetsEqual(
          existingSalePrices,
          ctx.validPrices.map((p) => p.sale_price),
        ));

    if (isNoOp) {
      return { kind: 'skipped' };
    }

    try {
      await manager.update(
        Product,
        { id: existing.id, company_id: String(companyId) },
        {
          name: ctx.trimmedName,
          description: resolvedDescription,
          sku_code: resolvedSku,
          bar_code: resolvedBar,
          category_id: resolvedCategoryId,
          parent_id: resolvedParentId,
          packaging_id: resolvedPackagingId,
          cost: resolvedCost,
          product_type: resolvedType,
          show_in_pos: resolvedShowInPos,
          is_purchasable: resolvedIsPurchasable,
          // Presentación: su stock es DERIVADO del padre → se fija a 0 DIRECTO
          // (sin movimiento auditado). NO se rutea por adjustInventory: ese
          // helper agrupa el delta por `parent_id ?? id`, y como el parent_id ya
          // quedó seteado arriba, el descuento caería sobre el PADRE (bug). Para
          // base/preserve el stock se ajusta auditado más abajo.
          ...(isPresentation ? { stock: 0 } : {}),
          ...(imageChanged ? { image: resolvedImage, image_purge_at: null } : {}),
          ...(unlinksParentImage ? { use_parent_image: false } : {}),
          updated_by: actor.fullName,
          updated_by_id: String(actor.id),
        },
      );
    } catch (error) {
      translateProductConstraintError(error);
      throw error;
    }

    // Stock: base/preservar → si item.stock definido y difiere, ajuste AUDITADO.
    // Presentación NO entra aquí: su stock 0 ya se fijó directo en el update de
    // arriba (evita que adjustInventory descuente del padre). Si item.stock es
    // undefined (y no presentación), se preserva.
    if (!isPresentation && item.stock !== undefined) {
      await applyAuditedStockChange(
        manager,
        companyId,
        Number(existing.id),
        existing.stock,
        resolvedStock,
        actor,
      );
    }

    // Precios: reemplazo total SOLO si hay validPrices. Si no, se preservan.
    if (resolvedPrices.length > 0) {
      await manager.delete(ProductPrice, {
        product_id: existing.id,
        company_id: String(companyId),
      });
      await manager.insert(
        ProductPrice,
        resolvedPrices.map((p) => buildPriceInsert(p, companyId, existing.id, actor)),
      );
    }

    // Si cambió la CATEGORÍA de un producto BASE, sus presentaciones la siguen
    // (están amarradas a la del base, igual que en el form).
    if (
      resolvedParentId === null &&
      existing.category_id !== resolvedCategoryId
    ) {
      await propagateCategoryToChildren({
        manager,
        companyId,
        parentId: Number(existing.id),
        categoryId: resolvedCategoryId === null ? null : Number(resolvedCategoryId),
      });
    }

    // Si cambió el costo de un producto BASE (parent NULL), propagar a sus
    // presentaciones. Una presentación no tiene presentaciones → no propaga.
    if (
      resolvedParentId === null &&
      preciseNumber(existing.cost, 2) !== preciseNumber(resolvedCost, 2)
    ) {
      await propagateParentCostToChildren({
        manager,
        companyId,
        parentId: Number(existing.id),
        parentCost: resolvedCost,
        actor,
      });
      // …y a los combos que llevan este producto en su receta. El import es
      // justo el camino por el que se actualizan cientos de costos de golpe:
      // sin esto el combo se queda con el costo (y el margen) viejos.
      await propagateComponentCostToCombos({
        manager,
        companyId,
        componentId: Number(existing.id),
        actor,
      });
    }

    return {
      kind: 'updated',
      released_image: resolvedImage !== existing.image ? existing.image : null,
    };
  }
}

/**
 * Contexto derivado del item (normalizado una vez por iteración).
 */
interface ItemContext {
  trimmedName: string;
  cost: number;
  sku: string | null;
  bar: string | null;
  validPrices: BulkValidPrice[];
  image: string | null | undefined;
}

interface BulkValidPrice {
  sale_price: number;
  profit: number;
  margin: number;
}

interface ExistingProduct {
  id: string;
  name: string;
  description: string | null;
  sku_code: string | null;
  bar_code: string | null;
  category_id: string | null;
  parent_id: string | null;
  packaging_id: string | null;
  product_type: ProductType;
  show_in_pos: boolean;
  is_purchasable: boolean;
  stock: number;
  cost: number;
  image: string | null;
  use_parent_image: boolean;
}

type BulkOutcome =
  | { kind: 'created' }
  | { kind: 'updated'; released_image: string | null }
  | { kind: 'skipped' }
  | { kind: 'conflict'; reason: string };

/**
 * Filtra precios con `sale_price > 0` y recalcula profit/margin con Big.js.
 * Espejo de `buildBulkPrices` de PlacePos.
 */
function buildBulkPrices(prices: BulkItemDto['prices'], cost: number): BulkValidPrice[] {
  return (prices ?? [])
    .filter((p) => p.sale_price > 0)
    .map((p) => ({
      sale_price: p.sale_price,
      profit: calculateProfit(p.sale_price, cost),
      margin: calculateMargin(p.sale_price, cost),
    }));
}

/**
 * Busca un producto ACTIVO de la company por código de forma SECUENCIAL,
 * priorizando SKU:
 *   1. Si vino `sku` → `sku_code = :sku AND company_id AND is_archived=false`.
 *      Si hay match, ese gana.
 *   2. Si no hubo match por SKU y vino `bar` → `bar_code = :bar AND company_id
 *      AND is_archived=false`.
 *
 * HALLAZGO #1 (paridad adversarial PlacePos): el match anterior usaba
 * `(sku_code = sku) OR (bar_code = bc)`, que con una fila que trae AMBOS
 * códigos apuntando a productos DISTINTOS de la misma company podía actualizar
 * el producto equivocado o disparar un 23505 confuso. La búsqueda secuencial
 * resuelve la ambigüedad de forma determinista (SKU manda).
 *
 * Devuelve los campos necesarios para el UPDATE y para la detección de no-op
 * (HALLAZGO #2). El filtro por `company_id` + `is_archived = false` se apoya en
 * los índices únicos parciales per-company.
 */
async function findExistingByCode(
  manager: EntityManager,
  companyId: number,
  sku: string | null,
  bar: string | null,
  name: string | null,
): Promise<ExistingProduct | null> {
  if (sku) {
    const bySku = await findByCodeColumn(manager, companyId, 'sku_code', sku);
    if (bySku) {
      return bySku;
    }
  }
  if (bar) {
    const byBar = await findByCodeColumn(manager, companyId, 'bar_code', bar);
    if (byBar) {
      return byBar;
    }
  }
  // Sin match por código: match por NOMBRE (normalizado acento/case-insensible,
  // igual que el front). Un producto sin SKU/barcode solo se identifica por
  // nombre; si existe → UPDATE en vez de intentar crear un duplicado. Aislado
  // por company (nombres únicos por tenant).
  const trimmedName = name?.trim();
  if (trimmedName) {
    return findByName(manager, companyId, trimmedName);
  }
  return null;
}

const EXISTING_PRODUCT_COLUMNS = [
  'p.id',
  'p.name',
  'p.description',
  'p.sku_code',
  'p.bar_code',
  'p.category_id',
  'p.parent_id',
  'p.packaging_id',
  'p.product_type',
  'p.show_in_pos',
  'p.is_purchasable',
  'p.stock',
  'p.cost',
  'p.image',
  'p.use_parent_image',
];

function mapExistingRow(row: Product): ExistingProduct {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    sku_code: row.sku_code,
    bar_code: row.bar_code,
    category_id: row.category_id,
    parent_id: row.parent_id,
    packaging_id: row.packaging_id,
    product_type: row.product_type,
    show_in_pos: row.show_in_pos,
    is_purchasable: row.is_purchasable,
    stock: Number(row.stock),
    cost: Number(row.cost),
    image: row.image ?? null,
    use_parent_image: row.use_parent_image === true,
  };
}

/**
 * Lookup de un producto activo de la company por una columna de código
 * (`sku_code` o `bar_code`). Devuelve la proyección completa para UPDATE/no-op.
 */
async function findByCodeColumn(
  manager: EntityManager,
  companyId: number,
  column: 'sku_code' | 'bar_code',
  value: string,
): Promise<ExistingProduct | null> {
  const row = await manager
    .getRepository(Product)
    .createQueryBuilder('p')
    .select(EXISTING_PRODUCT_COLUMNS)
    .where('p.company_id = :companyId', { companyId: String(companyId) })
    .andWhere('p.is_archived = false')
    .andWhere(`p.${column} = :value`, { value })
    .getOne();

  return row ? mapExistingRow(row) : null;
}

/**
 * Lookup de un producto activo de la company por NOMBRE (normalizado
 * acento/case-insensible con `normalizeNameSql`, igual que el match del front).
 */
async function findByName(
  manager: EntityManager,
  companyId: number,
  name: string,
): Promise<ExistingProduct | null> {
  const row = await manager
    .getRepository(Product)
    .createQueryBuilder('p')
    .select(EXISTING_PRODUCT_COLUMNS)
    .where('p.company_id = :companyId', { companyId: String(companyId) })
    .andWhere('p.is_archived = false')
    .andWhere(`${normalizeNameSql('p.name')} = ${normalizeNameSql(':name')}`, {
      name,
    })
    .getOne();

  return row ? mapExistingRow(row) : null;
}

/**
 * Carga los `sale_price` actuales de un producto (normalizados a number con 2
 * decimales) para la detección de no-op del UPDATE. Scoped por company.
 */
async function loadSalePrices(
  manager: EntityManager,
  companyId: number,
  productId: string,
): Promise<number[]> {
  const rows = await manager.find(ProductPrice, {
    where: { product_id: productId, company_id: String(companyId) },
    select: { sale_price: true },
  });
  return rows.map((r) => preciseNumber(r.sale_price, 2));
}

/**
 * Compara dos conjuntos (multiset) de `sale_price` ignorando el orden. Se
 * normalizan a 2 decimales para evitar falsos negativos por ruido numérico.
 */
function salePriceSetsEqual(existing: number[], incoming: number[]): boolean {
  if (existing.length !== incoming.length) {
    return false;
  }
  const norm = (xs: number[]): number[] => xs.map((x) => preciseNumber(x, 2)).sort((a, b) => a - b);
  const a = norm(existing);
  const b = norm(incoming);
  return a.every((value, i) => value === b[i]);
}

/**
 * Construye el shape de inserción de un `ProductPrice` (denormaliza
 * `company_id`, copia profit/margin ya recalculados con Big.js).
 */
function buildPriceInsert(
  price: BulkValidPrice,
  companyId: number,
  productId: string,
  actor: ProductCreator,
): Partial<ProductPrice> {
  return {
    company_id: String(companyId),
    product_id: productId,
    name: '',
    sale_price: price.sale_price,
    profit: price.profit,
    margin: price.margin,
    iva_percentage: 0,
    // El import Excel no trae IVA: el producto queda Exento → toda la venta es
    // base, IVA 0. Mantiene la invariante base + iva = sale_price y evita el
    // NOT NULL de las columnas fiscales. (La tarifa se asigna luego desde el
    // formulario de producto, que además propaga a las presentaciones.)
    taxable_base: price.sale_price,
    tax_amount: 0,
    created_by: actor.fullName,
    created_by_id: String(actor.id),
  };
}

/**
 * Ajusta el stock de un producto al `targetStock` indicado, registrando un
 * movimiento auditado en `inventory_movements` (reason `BULK_IMPORT`). El
 * helper `adjustInventory` razona en términos de DELTAS (DEDUCT/RETURN), así
 * que calculamos la diferencia y elegimos la dirección. Si no hay diferencia,
 * no hace nada.
 *
 * Como `adjustInventory` multiplica la cantidad por `packaging.value`, le
 * pasamos `packaging_value: 1` para que el delta se aplique 1:1 en la unidad
 * base de stock (el target ya viene en unidad mínima).
 */
async function applyAuditedStockChange(
  manager: EntityManager,
  companyId: number,
  productId: number,
  currentStock: number,
  targetStock: number,
  actor: ProductCreator,
): Promise<void> {
  const delta = targetStock - currentStock;
  if (delta === 0) {
    return;
  }
  await adjustInventory(
    manager,
    companyId,
    [{ item_id: productId, quantity: Math.abs(delta), packaging_value: 1 }],
    delta > 0 ? 'RETURN' : 'DEDUCT',
    {
      reason: 'BULK_IMPORT',
      referenceType: 'manual',
      description: 'Ajuste de stock por importación masiva.',
      overrideStock: true,
      actorName: actor.fullName,
      actorUserId: actor.id,
    },
  );
}

/** Error de negocio de un item del lote → se cuenta como `conflict` (no aborta). */
class BulkItemError extends Error {}

/**
 * find-or-create de un EMPAQUE por nombre, scoped company. Espejo de
 * `resolvePackagingIdByName` de placepos. Match por `lower(btrim(name))` para
 * ALINEARSE con el índice único `idx_packagings_company_name_unique`
 * (company_id, lower(btrim(name))) — NO accent-insensitive, o divergiría del
 * índice. Empaque NOMBRADO gestionable → `is_auto = false`. Maneja la carrera
 * 23505 re-buscando el ganador. Dentro de la transacción del caller.
 */
async function resolvePackagingIdByName(
  manager: EntityManager,
  name: string,
  value: number,
  companyId: number,
  actor: ProductCreator,
): Promise<string> {
  const trimmed = name.trim();
  const find = async (): Promise<string | null> => {
    const row = await manager
      .getRepository(Packaging)
      .createQueryBuilder('pk')
      .select('pk.id', 'id')
      .where('pk.company_id = :cid', { cid: String(companyId) })
      .andWhere('pk.is_archived = false')
      .andWhere('lower(btrim(pk.name)) = lower(btrim(:name))', { name: trimmed })
      .limit(1)
      .getRawOne<{ id: string }>();
    return row?.id ?? null;
  };

  const existing = await find();
  if (existing) {
    return existing;
  }
  try {
    const created = await manager.save(
      Packaging,
      manager.create(Packaging, {
        company_id: String(companyId),
        name: trimmed,
        value,
        is_auto: false,
        is_archived: false,
        created_by: actor.fullName,
        created_by_id: String(actor.id),
      }),
    );
    return created.id;
  } catch (error) {
    if (
      error instanceof QueryFailedError &&
      (error as { code?: string }).code === PG_UNIQUE_VIOLATION
    ) {
      const winner = await find();
      if (winner) {
        return winner;
      }
    }
    throw error;
  }
}

/** Referencia a un producto BASE (para anclar presentaciones). */
interface BaseProductRef {
  id: string;
  cost: number;
  packagingValue: number; // valor del empaque del base (1 si no tiene)
  categoryId: string | null;
}

/**
 * Busca un producto BASE activo (parent_id NULL) de la company por nombre,
 * ignorando mayúsculas y acentos (mismo criterio que el front y la categoría).
 * Devuelve su costo, el valor de su empaque (1 si no tiene) y su categoría.
 */
async function findBaseByName(
  manager: EntityManager,
  name: string,
  companyId: number,
): Promise<BaseProductRef | null> {
  const trimmed = name.trim();
  if (!trimmed) {
    return null;
  }
  const row = await manager
    .getRepository(Product)
    .createQueryBuilder('p')
    .leftJoin('p.packaging', 'pk')
    .select('p.id', 'id')
    .addSelect('p.cost', 'cost')
    .addSelect('p.category_id', 'category_id')
    .addSelect('pk.value', 'pkg_value')
    .where('p.company_id = :cid', { cid: String(companyId) })
    .andWhere('p.is_archived = false')
    .andWhere('p.parent_id IS NULL')
    .andWhere(`${normalizeNameSql('p.name')} = ${normalizeNameSql(':name')}`, { name: trimmed })
    .limit(1)
    .getRawOne<{
      id: string;
      cost: string;
      category_id: string | null;
      pkg_value: string | null;
    }>();
  if (!row) {
    return null;
  }
  const pkgValue = row.pkg_value != null ? Number(row.pkg_value) || 1 : 1;
  return {
    id: row.id,
    cost: Number(row.cost),
    packagingValue: pkgValue,
    categoryId: row.category_id ?? null,
  };
}

/**
 * Resuelve la clasificación (base/presentación/preservar) y los campos de
 * jerarquía derivados de un item. Espejo de `resolveHierarchy` de placepos.
 */
interface ResolvedHierarchy {
  kind: 'base' | 'presentation' | 'preserve';
  packagingIdFromColumn: string | null | undefined; // undefined = columna "Empaque" ausente
  packagingValue: number;
  parentId?: string;
  inheritedCategoryId?: string | null;
  derivedCost?: number;
}

async function resolveHierarchy(
  manager: EntityManager,
  item: BulkItemDto,
  existing: ExistingProduct | null,
  companyId: number,
  actor: ProductCreator,
): Promise<ResolvedHierarchy> {
  const hasBaseColumn = item.base_name !== undefined;
  const isPresentation = hasBaseColumn && !!item.base_name?.trim();

  let packagingIdFromColumn: string | null | undefined;
  let packagingValue: number;
  if (item.packaging) {
    packagingIdFromColumn = await resolvePackagingIdByName(
      manager,
      item.packaging.name,
      item.packaging.value,
      companyId,
      actor,
    );
    packagingValue = item.packaging.value;
  } else {
    packagingIdFromColumn = undefined;
    packagingValue = existing?.packaging_id
      ? Number(
          (await manager.findOne(Packaging, { where: { id: existing.packaging_id } }))?.value ?? 1,
        )
      : 1;
  }

  if (!hasBaseColumn) {
    return { kind: 'preserve', packagingIdFromColumn, packagingValue };
  }
  if (!isPresentation) {
    return { kind: 'base', packagingIdFromColumn, packagingValue };
  }

  const base = await findBaseByName(manager, item.base_name as string, companyId);
  if (!base) {
    throw new BulkItemError(`Producto base "${(item.base_name as string).trim()}" no encontrado.`);
  }
  const packagingId =
    packagingIdFromColumn ?? (existing && existing.parent_id ? existing.packaging_id : null);
  if (!packagingId) {
    throw new BulkItemError('Una presentación requiere un empaque (columna "Empaque").');
  }
  const derivedCost = preciseNumber((base.cost / base.packagingValue) * packagingValue, 2);
  return {
    kind: 'presentation',
    packagingIdFromColumn: packagingId,
    packagingValue,
    parentId: base.id,
    inheritedCategoryId: base.categoryId,
    derivedCost,
  };
}

/**
 * Extrae un mensaje de conflicto legible. Para las `HttpException` traducidas
 * (UNIQUE 23505 → BadRequest), usa el `message` de la respuesta; para errores
 * crudos, el `message` del Error.
 */
function extractConflictReason(err: unknown): string {
  if (err && typeof err === 'object' && 'getResponse' in err) {
    const response = (err as { getResponse: () => unknown }).getResponse();
    if (typeof response === 'string') {
      return response;
    }
    if (response && typeof response === 'object' && 'message' in response) {
      const msg = response.message;
      if (typeof msg === 'string') {
        return msg;
      }
      if (Array.isArray(msg)) {
        return msg.join(', ');
      }
    }
  }
  return err instanceof Error ? err.message : String(err);
}

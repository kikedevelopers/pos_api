import { BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import Big from 'big.js';
import { In, type EntityManager } from 'typeorm';

import { preciseNumber } from '@/common/utils/precision';
import { APP_SETTING_KEYS, AppSetting } from '@/modules/app-settings/entities/app-setting.entity';

import { Product, ProductType } from '../entities/product.entity';
import { ProductVariant } from '../entities/product-variant.entity';

import { resolveAccessibleProducts } from './accessible-products.helper';
import { toVariantId } from './variant-of';

/**
 * VARIANTES DE PRODUCTO — helpers compartidos (formulario, POS, ventas).
 *
 * Regla de oro: `products.stock` es el TOTAL y nunca deja de serlo. Las
 * variantes son un desglose de ese total; todo flujo que no conoce variantes
 * (compras, imports, ventas sin variante) mueve solo el total y la diferencia
 * queda "sin asignar" hasta que el usuario la reparte en el formulario.
 *
 * Con el flag `enable_product_variants` apagado las variantes quedan
 * SUSPENDIDAS: no se leen, no se sincronizan y el motor no las mueve.
 */

/** Tope defensivo de variantes por producto (el formulario no llega ni cerca). */
export const MAX_VARIANTS_PER_PRODUCT = 100;

/** Variante tal como la consumen el formulario y el POS. `stock` en unidad mínima. */
export interface ProductVariantView {
  id: number;
  name: string;
  stock: number;
  sort_order: number;
}

/** Entrada del formulario. Sin `id` = variante nueva. `stock` en unidad mínima. */
export interface ProductVariantInput {
  id?: number | null;
  name: string;
  stock: number;
}

export interface VariantActor {
  id: number;
  fullName: string;
}

/**
 * Lee el flag `enable_product_variants` de la company. Fila ausente ⇒ `false`
 * (los negocios existentes no necesitan backfill: la feature nace apagada).
 */
export async function isProductVariantsEnabled(
  manager: EntityManager,
  companyId: number,
): Promise<boolean> {
  const row = await manager.findOne(AppSetting, {
    where: {
      company_id: String(companyId),
      key: APP_SETTING_KEYS.ENABLE_PRODUCT_VARIANTS,
    },
  });
  return row?.value === 'true';
}

/**
 * Variantes ACTIVAS de un conjunto de productos (dueños del stock), ordenadas
 * por `sort_order, id`. Los ids ya vienen filtrados por el caller (propios o
 * accesibles), así que no se filtra por company: un producto compartido del
 * principal expone las variantes del principal.
 */
export async function loadActiveVariantsByProduct(
  manager: EntityManager,
  productIds: number[],
): Promise<Map<number, ProductVariantView[]>> {
  const map = new Map<number, ProductVariantView[]>();
  const uniqueIds = [...new Set(productIds.map(Number))].filter((id) => id > 0);
  if (uniqueIds.length === 0) {
    return map;
  }
  const rows = await manager.find(ProductVariant, {
    where: { product_id: In(uniqueIds.map(String)), is_archived: false },
    select: { id: true, product_id: true, name: true, stock: true, sort_order: true },
    order: { sort_order: 'ASC', id: 'ASC' },
  });
  for (const row of rows) {
    const key = Number(row.product_id);
    const list = map.get(key) ?? [];
    list.push({
      id: Number(row.id),
      name: row.name,
      stock: Number(row.stock),
      sort_order: Number(row.sort_order),
    });
    map.set(key, list);
  }
  return map;
}

const normalizeName = (name: string): string => name.trim().toLowerCase();

/**
 * Sincroniza las variantes de un producto BASE con lo que manda el formulario:
 * actualiza las que traen `id`, crea las nuevas y archiva las que ya no vienen.
 *
 * Devuelve el stock TOTAL (Σ variantes, en unidad mínima) que el caller debe
 * fijar en `products.stock`, o `null` si la lista quedó vacía (el producto deja
 * de tener variantes y su stock es el que mande el formulario).
 *
 * DEBE ejecutarse dentro de la transacción del create/update del producto.
 */
export async function syncProductVariants(
  manager: EntityManager,
  args: {
    companyId: number;
    product: Pick<Product, 'id' | 'parent_id' | 'product_type'>;
    inputs: ProductVariantInput[];
    actor: VariantActor;
  },
): Promise<number | null> {
  const { companyId, product, inputs, actor } = args;
  const productId = Number(product.id);

  const cleaned = inputs.map((input) => ({
    id: toVariantId(input.id),
    name: (input.name ?? '').trim(),
    stock: Number(input.stock),
  }));

  if (cleaned.length > 0) {
    const isBase = product.parent_id === null && product.product_type !== ProductType.COMBO;
    if (!isBase) {
      throw new UnprocessableEntityException({
        message: 'Solo un producto base puede tener variantes.',
        payload: { code: 'VARIANTS_ONLY_FOR_BASE' },
      });
    }
  }
  if (cleaned.length > MAX_VARIANTS_PER_PRODUCT) {
    throw new BadRequestException(
      `Un producto admite como máximo ${MAX_VARIANTS_PER_PRODUCT} variantes.`,
    );
  }
  const seen = new Set<string>();
  for (const v of cleaned) {
    if (v.name.length === 0) {
      throw new BadRequestException('Cada variante necesita un nombre.');
    }
    if (!Number.isFinite(v.stock) || v.stock < 0) {
      throw new BadRequestException(`El stock de la variante "${v.name}" debe ser 0 o mayor.`);
    }
    const key = normalizeName(v.name);
    if (seen.has(key)) {
      throw new BadRequestException({
        message: `La variante "${v.name}" está repetida.`,
        payload: { code: 'VARIANT_NAME_DUPLICATED' },
      });
    }
    seen.add(key);
  }

  // Lock de las variantes activas del producto: el motor de inventario las
  // lockea en el mismo orden (producto primero, luego variantes por id).
  const existing = await manager
    .getRepository(ProductVariant)
    .createQueryBuilder('v')
    .setLock('pessimistic_write')
    .where('v.product_id = :productId AND v.company_id = :companyId AND v.is_archived = false', {
      productId: String(productId),
      companyId: String(companyId),
    })
    .orderBy('v.id', 'ASC')
    .getMany();
  const existingById = new Map(existing.map((v) => [Number(v.id), v]));

  for (const v of cleaned) {
    if (v.id !== null && !existingById.has(v.id)) {
      throw new UnprocessableEntityException({
        message: 'Una de las variantes ya no existe. Recarga el producto e inténtalo de nuevo.',
        payload: { code: 'VARIANT_NOT_FOUND' },
      });
    }
  }

  const audit = { updated_by: actor.fullName, updated_by_id: String(actor.id) };
  const keptIds = new Set(cleaned.filter((v) => v.id !== null).map((v) => v.id as number));
  const toArchive = existing.filter((v) => !keptIds.has(Number(v.id))).map((v) => v.id);
  if (toArchive.length > 0) {
    await manager.update(
      ProductVariant,
      { id: In(toArchive), company_id: String(companyId) },
      { is_archived: true, ...audit },
    );
  }

  // Renombres en dos fases: el índice único (producto, nombre) no es diferible
  // y un intercambio Verde↔Negro chocaría a mitad de camino.
  const renamed = cleaned.filter(
    (v) => v.id !== null && existingById.get(v.id)?.name.trim() !== v.name,
  );
  for (const v of renamed) {
    await manager.update(
      ProductVariant,
      { id: String(v.id), company_id: String(companyId) },
      { name: `__renaming__${v.id}` },
    );
  }

  let total = new Big(0);
  for (const [index, v] of cleaned.entries()) {
    const stock = new Big(v.stock).round(4, Big.roundHalfUp);
    total = total.plus(stock);
    if (v.id !== null) {
      await manager.update(
        ProductVariant,
        { id: String(v.id), company_id: String(companyId) },
        { name: v.name, stock: stock.toNumber(), sort_order: index, ...audit },
      );
    } else {
      await manager.insert(ProductVariant, {
        company_id: String(companyId),
        product_id: String(productId),
        name: v.name,
        stock: stock.toNumber(),
        sort_order: index,
        is_archived: false,
        created_by: actor.fullName,
        created_by_id: String(actor.id),
        ...audit,
      });
    }
  }

  return cleaned.length === 0 ? null : preciseNumber(total, 4);
}

/** Línea de venta mínima para resolver su variante. */
export interface VariantLineRef {
  item_id: number;
  variant_id?: number | null;
}

/**
 * Valida y resuelve la variante de cada línea de una venta/edición. Devuelve un
 * array paralelo a `lines` con el `variant_id` a persistir (o `null`).
 *
 *   - Línea sin `variant_id` ⇒ `null` (camino de siempre, sin consultas extra
 *     si ninguna línea trae variante).
 *   - Flag apagado en la company DUEÑA del stock ⇒ `null`: la variante queda
 *     suspendida y la línea se vende sin ella.
 *   - La variante DEBE pertenecer al producto dueño del stock de la línea
 *     (`parent_id ?? id`: una presentación hereda las del base). Si no, 422.
 *   - Una variante ARCHIVADA que sí pertenece se conserva como snapshot (una
 *     edición de venta reenvía la línea tal cual); el motor de inventario no
 *     mueve variantes archivadas, solo el total.
 */
export async function resolveLineVariants(
  manager: EntityManager,
  companyId: number,
  lines: VariantLineRef[],
): Promise<Array<number | null>> {
  const requested = lines.map((l) => toVariantId(l.variant_id));
  if (requested.every((v) => v === null)) {
    return requested;
  }

  const itemIds = [
    ...new Set(lines.filter((_, i) => requested[i] !== null).map((l) => Number(l.item_id))),
  ];
  const refs = await resolveAccessibleProducts(manager, companyId, itemIds);

  const flagByOwner = new Map<number, boolean>();
  const flagFor = async (ownerCompanyId: number): Promise<boolean> => {
    const cached = flagByOwner.get(ownerCompanyId);
    if (cached !== undefined) {
      return cached;
    }
    const value = await isProductVariantsEnabled(manager, ownerCompanyId);
    flagByOwner.set(ownerCompanyId, value);
    return value;
  };

  const variantIds = [...new Set(requested.filter((v): v is number => v !== null))];
  const variants = await manager.find(ProductVariant, {
    where: { id: In(variantIds.map(String)) },
    select: { id: true, product_id: true },
  });
  const productByVariant = new Map(variants.map((v) => [Number(v.id), Number(v.product_id)]));

  const result: Array<number | null> = [];
  for (const [index, line] of lines.entries()) {
    const variantId = requested[index];
    if (variantId === null) {
      result.push(null);
      continue;
    }
    const ref = refs.get(Number(line.item_id));
    if (!ref) {
      // El producto no es accesible: lo rechaza la validación de productos del
      // caller. Aquí no se inventa una variante.
      result.push(null);
      continue;
    }
    if (!(await flagFor(ref.ownerCompanyId))) {
      result.push(null);
      continue;
    }
    const targetId = ref.parentId ?? ref.id;
    if (productByVariant.get(variantId) !== targetId) {
      throw new UnprocessableEntityException({
        message: `La variante seleccionada no pertenece a ${ref.name}.`,
        payload: { code: 'INVALID_PRODUCT_VARIANT', item_id: ref.id, variant_id: variantId },
      });
    }
    result.push(variantId);
  }
  return result;
}

/**
 * Punto de entrada del create/update de producto. Si el formulario mandó
 * `variants` y el negocio tiene la feature activa, sincroniza y fija
 * `products.stock = Σ variantes`. Con el flag apagado o sin `variants` en el
 * payload es un no-op (los clientes viejos y el flujo sin variantes quedan
 * idénticos).
 */
export async function applyVariantsFromForm(
  manager: EntityManager,
  args: {
    companyId: number;
    product: Pick<Product, 'id' | 'parent_id' | 'product_type'>;
    inputs: ProductVariantInput[] | undefined;
    actor: VariantActor;
  },
): Promise<void> {
  if (args.inputs === undefined) {
    return;
  }
  if (!(await isProductVariantsEnabled(manager, args.companyId))) {
    return;
  }
  const total = await syncProductVariants(manager, {
    companyId: args.companyId,
    product: args.product,
    inputs: args.inputs,
    actor: args.actor,
  });
  if (total !== null) {
    await manager.update(
      Product,
      { id: String(args.product.id), company_id: String(args.companyId) },
      { stock: total },
    );
  }
}

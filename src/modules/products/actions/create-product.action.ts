import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { assertElectronicBillingEnabled } from '@/common/electronic-billing/electronic-billing.util';
import { calculateMargin, calculateProfit, computeTaxBreakdown } from '@/common/utils/precision';
import { resolveAutoPackagingId } from '@/modules/packagings/internal/resolve-auto-packaging.helper';

import type { CreateProductDto } from '../dto/create-product.dto';
import type { ProductPriceInputDto } from '../dto/product-price.dto';
import { Product, ProductType } from '../entities/product.entity';
import { ProductPrice } from '../entities/product-price.entity';
import { translateProductConstraintError } from '../internal/constraint-errors';
import {
  comboCostFromComponents,
  resolveComboComponents,
  syncComboComponents,
} from '../internal/combo-components.helper';
import {
  assertCategoryBelongsToCompany,
  assertPackagingBelongsToCompany,
  assertParentBelongsToCompany,
  assertParentIsNotCombo,
} from '../internal/product-lookups';
import { applyVariantsFromForm } from '../internal/product-variants.helper';
import { loadParentTaxRateId, resolveTaxRatePercent } from '../internal/resolve-tax-rate.helper';

/**
 * Datos del actor creador. Evita propagar `AuthUser` completo.
 */
export interface ProductCreator {
  id: number;
  fullName: string;
}

/**
 * Crea un producto + sus precios atómicamente. Endpoint `POST /inventory`.
 *
 * Reglas:
 *   - `parent_id` y `packaging_id`, si presentes, DEBEN pertenecer a la
 *     misma company (pre-validación). Anti cross-tenant.
 *   - `profit` y `margin` por cada precio se RECALCULAN con Big.js
 *     (`calculateProfit` / `calculateMargin`). El cliente puede enviar
 *     valores hint que se IGNORAN — fuente única de verdad: el servidor.
 *   - `name` se trimea. SKU/barcode vacíos → null. Espejo PlacePos.
 *   - Colisiones UNIQUE → 400 con `code` específico
 *     (PRODUCT_NAME_TAKEN / PRODUCT_SKU_TAKEN / PRODUCT_BARCODE_TAKEN).
 *
 * Transacción: INSERT product + INSERT N prices DEBEN ser atómicos. Si
 * falla la inserción de prices, el product no debe quedarse huérfano.
 * `dataSource.transaction` garantiza el rollback.
 */
@Injectable()
export class CreateProductAction {
  constructor(private readonly dataSource: DataSource) {}

  async execute(
    dto: CreateProductDto,
    companyId: number,
    createdBy: ProductCreator,
  ): Promise<Product> {
    const isCombo = dto.product_type === ProductType.COMBO;

    return this.dataSource.transaction<Product>(async (manager) => {
      // Anti cross-tenant: parent, packaging y category deben ser de la
      // misma company.
      await assertParentBelongsToCompany(manager, dto.parent_id ?? null, companyId);
      await assertPackagingBelongsToCompany(manager, dto.packaging_id ?? null, companyId);
      await assertCategoryBelongsToCompany(manager, dto.category_id ?? null, companyId);
      await assertParentIsNotCombo(manager, dto.parent_id ?? null, companyId);

      // Configuración fiscal (IVA) del producto:
      //   - PRESENTACIÓN (tiene parent_id y no es combo): SIEMPRE hereda la
      //     tarifa del base. No la elige el cliente (el form la muestra solo
      //     informativa) y por eso NO se aplica el gate de FE aquí: es herencia
      //     estructural, no una acción de FE del usuario.
      //   - BASE/COMBO: usa `dto.tax_rate_id`. Asignar una tarifa (no nula) es
      //     una operación de FE → se valida contra la BD (front rancio en SPA).
      const isChild = !isCombo && dto.parent_id != null;
      let effectiveTaxRateId: number | null = dto.tax_rate_id ?? null;
      if (isChild) {
        effectiveTaxRateId = await loadParentTaxRateId(manager, dto.parent_id as number, companyId);
      } else if (dto.tax_rate_id != null) {
        await assertElectronicBillingEnabled(manager, companyId);
      }

      // Tarifa porcentual resuelta: desglosa la base/IVA de cada precio (el
      // precio se ingresa con IVA incluido). null = Exento (0%).
      const taxRatePercent = await resolveTaxRatePercent(manager, effectiveTaxRateId);

      // Un COMBO se arma con N productos base: su costo lo deriva SIEMPRE el
      // servidor de la receta, nunca el `cost` que teclee el cliente. Además
      // vive en la raíz, sin empaque ni stock propios, y no es comprable.
      const comboComponents = isCombo
        ? await resolveComboComponents(manager, companyId, null, dto.components ?? [])
        : null;
      const resolvedCost = comboComponents ? comboCostFromComponents(comboComponents) : dto.cost;

      // Presentaciones de peso/monto variable: si llega `packaging_value` sin
      // `packaging_id`, find-or-create de un empaque auto con ese valor (en la
      // misma company y transacción). Espejo PlacePos.
      let packagingId = isCombo || !dto.packaging_id ? null : String(dto.packaging_id);
      if (!isCombo && !packagingId && dto.packaging_value && dto.packaging_value > 0) {
        packagingId = await resolveAutoPackagingId(manager, dto.packaging_value, companyId, {
          id: createdBy.id,
          fullName: createdBy.fullName,
        });
      }

      const trimmedName = dto.name.trim();
      const trimmedSku = (dto.sku_code ?? '').trim() || null;
      const trimmedBarcode = (dto.bar_code ?? '').trim() || null;
      const trimmedDescription = (dto.description ?? '').trim() || null;

      const product = manager.create(Product, {
        company_id: String(companyId),
        name: trimmedName,
        description: trimmedDescription,
        product_type: dto.product_type ?? ProductType.SIMPLE,
        parent_id: isCombo || !dto.parent_id ? null : String(dto.parent_id),
        sku_code: trimmedSku,
        bar_code: trimmedBarcode,
        packaging_id: packagingId,
        category_id: dto.category_id ? String(dto.category_id) : null,
        tax_rate_id: effectiveTaxRateId !== null ? String(effectiveTaxRateId) : null,
        cost: resolvedCost,
        stock: isCombo ? 0 : dto.stock,
        // La imagen se sube aparte (`POST /inventory/:id/image`): un producto
        // nace sin ella y el formulario la envía en cuanto tiene el id.
        image: null,
        // Vínculo a la imagen del base: SOLO presentaciones (base/combo en false).
        // Si nace vinculada, jamás sube imagen propia: se resuelve desde el padre.
        use_parent_image: isChild ? dto.use_parent_image === true : false,
        show_in_pos: dto.show_in_pos !== false,
        // Catálogo público: visible por defecto (incluidos combos), fuera de
        // stock apagado por defecto. Aplica igual a presentaciones.
        catalog_visible: dto.catalog_visible !== false,
        catalog_out_of_stock: dto.catalog_out_of_stock === true,
        is_purchasable: isCombo ? false : dto.is_purchasable === true,
        is_archived: false,
        // PlacePos genera `hash` localmente. pos_api lo persiste passthrough.
        hash: dto.hash ?? null,
        created_by: createdBy.fullName,
        created_by_id: String(createdBy.id),
      });

      let saved: Product;
      try {
        saved = await manager.save(Product, product);
      } catch (error) {
        translateProductConstraintError(error);
        throw error;
      }

      if (comboComponents) {
        await syncComboComponents(manager, companyId, Number(saved.id), comboComponents);
      }

      // Insertar prices. Cada uno copia `company_id` (denormalizado),
      // recalcula profit/margin y desglosa base/IVA con Big.js — fuente de
      // verdad servidor.
      // VARIANTES: no-op si el payload no las trae o el negocio las tiene
      // apagadas. Con variantes, `stock = Σ variantes`.
      await applyVariantsFromForm(manager, {
        companyId,
        product: saved,
        inputs: dto.variants,
        actor: createdBy,
      });

      const priceRows = dto.prices.map((p) =>
        buildPriceRow(p, saved, resolvedCost, createdBy, taxRatePercent),
      );
      await manager.insert(ProductPrice, priceRows);

      // Re-fetch con relations para devolver el product completo.
      // findOneOrFail aquí en lugar de findOne porque el INSERT confirmó
      // que existe; si findOne devolviera null sería un bug grave (race
      // contra DELETE concurrente — improbable dentro de la transacción).
      return manager.findOneOrFail(Product, {
        where: { id: saved.id, company_id: String(companyId) },
        relations: { prices: true, packaging: true, category: true },
      });
    });
  }
}

/**
 * Helper interno: construye el shape de inserción de un ProductPrice
 * recalculando profit/margin con Big.js. Exportado para testing.
 */
export function buildPriceRow(
  input: ProductPriceInputDto,
  product: Product,
  cost: number,
  createdBy: ProductCreator,
  taxRatePercent = 0,
): Partial<ProductPrice> {
  // El precio se ingresa con IVA incluido: se desglosa base + IVA con la tarifa
  // del producto. `iva_percentage` se mantiene sincronizada con esa tarifa (el
  // input del cliente se ignora: la tarifa vive en el producto, no en el precio).
  const { taxableBase, taxAmount } = computeTaxBreakdown(input.sale_price, taxRatePercent);
  return {
    company_id: product.company_id,
    product_id: product.id,
    name: input.name ?? '',
    sale_price: input.sale_price,
    profit: calculateProfit(input.sale_price, cost),
    margin: calculateMargin(input.sale_price, cost),
    iva_percentage: taxRatePercent,
    taxable_base: taxableBase,
    tax_amount: taxAmount,
    created_by: createdBy.fullName,
    created_by_id: String(createdBy.id),
  };
}

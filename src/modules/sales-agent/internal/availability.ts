import Big from 'big.js';

import { toBig } from '@/common/utils/precision';

import type { SalesBotStockPolicy } from '../entities/sales-bot-settings.entity';

/**
 * «Marcar como fuera de stock»: decisión explícita del dueño. Si la tiene el
 * producto base, sus presentaciones tampoco hay (comparten existencias).
 */
export const MARKED_OUT_SQL =
  '(p.catalog_out_of_stock OR EXISTS (SELECT 1 FROM products out_base WHERE out_base.id = p.parent_id AND out_base.catalog_out_of_stock))';

export interface AvailabilityInput {
  marked_out?: boolean | null;
  product_type?: string | null;
  /** Existencias en la unidad de la presentación. */
  units: number;
}

/**
 * ¿Está agotado? La marca manda siempre. El stock solo cuenta
 * si el negocio pide avisar (`inform`) y no en combos, cuyo stock no es propio.
 */
export const isUnavailable = (
  product: AvailabilityInput,
  stockPolicy: SalesBotStockPolicy | undefined,
): boolean => {
  if (product.marked_out === true) return true;
  if (stockPolicy === 'offer_always' || product.product_type === 'COMBO') return false;
  return product.units <= 0;
};

/**
 * Existencias en la unidad del producto, como las ve el usuario en Inventario:
 * el stock (en unidad mínima) ÷ el factor de empaque. Las presentaciones leen el
 * stock del base (su fila trae 0). Misma fórmula que `availableUnits` del
 * asistente del dueño. Se redondea hacia abajo: nunca se promete de más.
 */
export const availableStock = (
  row: {
    parent_id: string | number | null;
    stock: string | number | null;
    parent_stock: string | number | null;
    packaging_value: string | number | null;
  },
): number => {
  const source = row.parent_id !== null && row.parent_stock !== null ? row.parent_stock : row.stock;
  const stock = toBig(source ?? 0);
  const factor = row.packaging_value !== null ? toBig(row.packaging_value) : null;
  const units = factor !== null && factor.gt(0) ? stock.div(factor) : stock;
  return Number(units.round(2, Big.roundDown).toString());
};

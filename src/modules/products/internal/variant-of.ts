/**
 * VARIANTES: normaliza un `variant_id` (bigint→string de la BD, number del
 * payload, null/undefined) a `number | null`. Cualquier valor que no sea un id
 * positivo cuenta como "sin variante".
 */
export function toVariantId(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * VARIANTES: proyecta el `variant_id` persistido en una línea al campo
 * `variant_id` de `InventoryLineItem`. Devuelve `{}` cuando no hay variante, de
 * modo que la línea que llega al motor de inventario queda EXACTAMENTE igual a
 * la de siempre para todo lo que no vende variantes.
 *
 * Vive en su propio archivo (sin dependencias) para que los tests que mockean
 * `adjust-inventory.helper` no lo arrastren.
 */
export function variantOf(value: string | number | null | undefined): { variant_id?: number } {
  const id = toVariantId(value);
  return id === null ? {} : { variant_id: id };
}

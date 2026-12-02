import Big from 'big.js';
import { LessThanOrEqual, type EntityManager } from 'typeorm';

import { preciseNumber, toBig } from '@/common/utils/precision';
import { CreditNoteLine } from '@/modules/credit-notes/entities/credit-note-line.entity';
import { CreditNote, NoteType } from '@/modules/credit-notes/entities/credit-note.entity';
import type { ComboRecipeSnapshot } from '@/modules/products/internal/adjust-inventory.helper';

import { SaleInvoiceLine } from '../entities/sale-invoice-line.entity';
import type { TicketType } from '../entities/sale-invoice.entity';
import { SaleInvoice } from '../entities/sale-invoice.entity';
import { toVariantId } from '@/modules/products/internal/variant-of';

/**
 * Línea consolidada — espejo PlacePos `ConsolidatedLine`. Representa el
 * estado VIVO de una línea tras aplicar todas las NC/ND.
 *
 * `price_mode` / `price_position` son metadatos del POS (cómo se eligió el
 * precio) que el cloud no persiste. Se emiten con valores neutros (`'fixed'`,
 * `null`) para que `useEditTicket` del cliente pueda hidratar el carrito sin
 * crashear — la UI del POS los usa para repintar el selector de precio.
 */
export interface ConsolidatedLine {
  item_id: number;
  name: string;
  cost: number;
  price: number;
  quantity: number;
  total: number;
  profit: number;
  margin: number;
  price_mode: 'fixed' | 'manual';
  price_position: number | null;
  /**
   * Nota libre por línea (talla, color, diseño...). Se persiste en
   * `sale_invoice_line.note` y DEBE viajar al cliente: el flujo de edición la
   * rehidrata en el carrito para no obligar a reescribir todas las notas.
   */
  note: string | null;
  /**
   * FIX #2 (INTERNO — NUNCA se serializa al cliente). Factor de empaque
   * CONGELADO de la línea viva: para una línea original viene de
   * `sale_invoice_line.packaging_value`; para una creada por una ND viene de
   * `credit_note_line.packaging_value`. El flujo de edición lo usa para que la
   * NC (RETURN) por líneas removidas/reducidas devuelva stock con el MISMO
   * factor con que se descontó. Los endpoints HTTP lo eliminan vía
   * `stripConsolidatedInternalFields` (contrato de respuesta inalterado).
   */
  packaging_value?: number | null;
  /**
   * FIX #3 (INTERNO — NUNCA se serializa al cliente). Receta del combo
   * CONGELADA de la línea viva, hermana de `packaging_value`. Hace que la NC
   * por líneas removidas/reducidas devuelva los MISMOS componentes y cantidades
   * que el DEDUCT descontó, aunque la receta se haya editado entre medias.
   */
  combo_recipe?: ComboRecipeSnapshot | null;
  /**
   * VARIANTES (PÚBLICO — sí viaja al cliente): variante de la línea viva. El
   * flujo de edición la rehidrata en el carrito para que la línea conserve su
   * identidad (producto, precio, variante). `null`/ausente = sin variante.
   */
  variant_id?: number | null;
}

/**
 * Snapshot completo de la factura consolidada (cabecera + líneas vivas).
 */
export interface ConsolidatedInvoice {
  id: number;
  ticketType: TicketType;
  ticketNumber: string;
  saleNumber: string | null;
  total: number;
  cost: number;
  profit: number;
  margin: number;
  customerName: string;
  customerId: number | null;
  lines: ConsolidatedLine[];
}

/**
 * FIX #2 / FIX #3 — Elimina los campos INTERNOS de `ConsolidatedInvoice` antes
 * de devolverlo por HTTP: `lines[].packaging_value` y `lines[].combo_recipe`
 * (snapshots que el flujo de edición consume internamente pero que NUNCA forman
 * parte del contrato de respuesta de `GET /sales/:id/consolidated[-upto]`). El
 * consumidor interno (`update-sale.action`) llama a `getConsolidatedInvoice`
 * directo y SÍ recibe los campos; las acciones HTTP pasan por este saneador.
 */
export function stripConsolidatedInternalFields(invoice: ConsolidatedInvoice): ConsolidatedInvoice {
  return {
    ...invoice,
    lines: invoice.lines.map(
      ({ packaging_value: _packagingValue, combo_recipe: _comboRecipe, ...rest }) => rest,
    ),
  };
}

/**
 * Snapshot mínimo de una NC/ND para consolidar líneas.
 */
export interface NoteSnapshot {
  id: number;
  note_type: NoteType;
  lines: Array<{
    item_id: number;
    name: string;
    cost: number;
    price: number;
    quantity: number;
    total: number;
    /** FIX #2: snapshot del factor de empaque de la línea de la nota. */
    packaging_value: number | null;
    /** FIX #3: snapshot de la receta del combo de la línea de la nota. */
    combo_recipe: ComboRecipeSnapshot | null;
    /** VARIANTES: variante de la línea de la nota (null = sin variante). */
    variant_id?: number | null;
  }>;
}

/**
 * Totales agregados (consolidados) de una venta — espejo PlacePos
 * `computeAdjustments`. Se usa también desde reports.
 */
export interface AdjustmentTotals {
  total: number;
  cost: number;
  profit: number;
  margin: number;
}

/**
 * Identidad de una línea consolidada: el producto Y su precio unitario.
 *
 * Agrupar solo por producto fusionaba líneas que no son la misma cosa. El caso
 * real: un producto que se vende POR MONTO queda registrado como `1 × 27.000`,
 * y la nota débito que le añade producto viene en gramos, `499 × 54`. Con la
 * clave por producto las dos caían en la misma entrada y el total se recalculaba
 * como `27.000 × 500` = **13.500.000** para una venta de 53.946 — el ticket que
 * el dueño veía en trece millones y medio. Lo mismo dejaba PED-112 en 500.000.
 *
 * Con el precio dentro de la clave, dos líneas del mismo producto al MISMO
 * precio se siguen consolidando (que es lo que arregló la regresión de las
 * ventas con la misma referencia repetida) y las de precio distinto conviven
 * como líneas separadas, que es lo que de verdad pasó en la venta.
 */
export const lineKey = (itemId: number, price: number, variantId?: number | null): string =>
  toVariantId(variantId) !== null
    ? `${itemId}|${preciseNumber(toBig(price), 2)}|v${Number(variantId)}`
    : `${itemId}|${preciseNumber(toBig(price), 2)}`;

/**
 * VARIANTES: la identidad de una línea es (producto, precio, variante). Sin
 * variante la clave es EXACTAMENTE la de siempre (`producto|precio`), así que
 * toda venta sin variantes se consolida igual que antes.
 */
const keyOf = (line: { item_id: number; price: number; variant_id?: number | null }): string =>
  lineKey(line.item_id, line.price, line.variant_id ?? null);

const sameVariant = (a?: number | null, b?: number | null): boolean => (a ?? null) === (b ?? null);

/**
 * Aplica una línea de NC (CREDIT) sobre el mapa vivo: resta cantidad o
 * elimina la línea si queda en 0.
 */
function applyCreditAdjustment(
  linesMap: Map<string, ConsolidatedLine>,
  noteLine: NoteSnapshot['lines'][number],
): void {
  const key = keyOf(noteLine);
  let targetKey: string | undefined = linesMap.has(key) ? key : undefined;
  if (targetKey === undefined) {
    // La nota no casa en precio con ninguna línea viva (nota antigua, o precio
    // editado entre medias). Antes de descartarla se busca el producto: dejar
    // de aplicarla la haría desaparecer del consolidado y la venta quedaría
    // reportada por un valor que ya nadie le cobró. VARIANTES: se prefiere la
    // línea del mismo producto Y la misma variante; si no hay, cualquiera del
    // producto (sin variantes, idéntico a antes).
    for (const [k, line] of linesMap) {
      if (line.item_id === noteLine.item_id && sameVariant(line.variant_id, noteLine.variant_id)) {
        targetKey = k;
        break;
      }
    }
  }
  if (targetKey === undefined) {
    for (const [k, line] of linesMap) {
      if (line.item_id === noteLine.item_id) {
        targetKey = k;
        break;
      }
    }
  }
  const existing = targetKey === undefined ? undefined : linesMap.get(targetKey);
  if (!existing || targetKey === undefined) {
    return;
  }
  const newQty = new Big(existing.quantity).minus(noteLine.quantity).toNumber();
  if (newQty <= 0) {
    linesMap.delete(targetKey);
    return;
  }
  existing.quantity = newQty;
  // Se resta el VALOR de la nota, no `precio × cantidad`: cuando la nota vino
  // con otro precio unitario, recalcular con el de la línea inventa una cifra
  // que nadie facturó. Con precios iguales las dos formas dan lo mismo.
  existing.total = preciseNumber(new Big(existing.total).minus(noteLine.total), 2);
  existing.profit = preciseNumber(
    new Big(existing.profit).minus(
      new Big(noteLine.price).minus(noteLine.cost).times(noteLine.quantity),
    ),
    2,
  );
}

/**
 * Aplica una línea de ND (DEBIT): suma cantidad si existe o crea una nueva
 * entrada.
 */
function applyDebitAdjustment(
  linesMap: Map<string, ConsolidatedLine>,
  noteLine: NoteSnapshot['lines'][number],
): void {
  const key = keyOf(noteLine);
  const existing = linesMap.get(key);
  if (existing) {
    // Misma referencia al mismo precio: es la misma línea, se acumula.
    existing.quantity = new Big(existing.quantity).plus(noteLine.quantity).toNumber();
    existing.total = preciseNumber(new Big(existing.total).plus(noteLine.total), 2);
    existing.profit = preciseNumber(
      new Big(existing.profit).plus(
        new Big(noteLine.price).minus(noteLine.cost).times(noteLine.quantity),
      ),
      2,
    );
    return;
  }
  const profit = preciseNumber(
    new Big(noteLine.price).minus(noteLine.cost).times(noteLine.quantity),
    2,
  );
  const margin =
    noteLine.price > 0
      ? preciseNumber(
          new Big(noteLine.price).minus(noteLine.cost).div(noteLine.price).times(100),
          4,
        )
      : 0;
  linesMap.set(key, {
    item_id: noteLine.item_id,
    name: noteLine.name,
    cost: noteLine.cost,
    price: noteLine.price,
    quantity: noteLine.quantity,
    total: noteLine.total,
    profit,
    margin,
    price_mode: 'fixed',
    price_position: null,
    // Una línea nacida de una ND no tiene nota de venta propia.
    note: null,
    // FIX #2 / #3: la línea consolidada nace de una ND → hereda sus snapshots.
    packaging_value: noteLine.packaging_value,
    combo_recipe: noteLine.combo_recipe,
    variant_id: noteLine.variant_id ?? null,
  });
}

/**
 * Construye las líneas vivas aplicando NC/ND en orden cronológico ASC.
 * Espejo `buildConsolidatedLines` de PlacePos.
 */
export function buildConsolidatedLines(
  originalLines: ConsolidatedLine[],
  notes: NoteSnapshot[],
): ConsolidatedLine[] {
  const linesMap = new Map<string, ConsolidatedLine>();
  for (const line of originalLines) {
    const key = keyOf(line);
    const existing = linesMap.get(key);
    if (!existing) {
      linesMap.set(key, { ...line });
      continue;
    }
    // REGRESIÓN-FIX: una venta puede tener 2+ líneas del MISMO product_id. Antes
    // la 2ª pisaba a la 1ª (set sobrescribe) → al enrutar el void/edición por el
    // consolidado se sub-retornaba inventario y la NC quedaba con total menor. Se
    // CONSOLIDAN sumando cantidad y total con Big.js (el motor de inventario ya
    // agregaba por target; aquí lo igualamos a nivel línea). profit se suma en
    // vez de recalcularse con un solo precio; packaging_value: se conserva el ya
    // fijado (snapshot congelado), o se toma el de la nueva línea si el
    // acumulado aún no tenía uno.
    const mergedQty = new Big(existing.quantity).plus(line.quantity);
    const mergedTotal = new Big(existing.total).plus(line.total);
    existing.quantity = mergedQty.toNumber();
    existing.total = preciseNumber(mergedTotal, 2);
    existing.profit = preciseNumber(new Big(existing.profit).plus(line.profit), 2);
    if (existing.packaging_value === null || existing.packaging_value === undefined) {
      existing.packaging_value = line.packaging_value;
    }
    // FIX #3: idéntico criterio para la receta. Dos líneas del mismo combo en
    // la misma venta comparten receta por construcción (se congela una vez por
    // item al crear la venta), así que conservar la primera es exacto.
    if (existing.combo_recipe === null || existing.combo_recipe === undefined) {
      existing.combo_recipe = line.combo_recipe;
    }
  }
  for (const note of notes) {
    for (const nl of note.lines) {
      if (note.note_type === NoteType.CREDIT) {
        applyCreditAdjustment(linesMap, nl);
      } else if (note.note_type === NoteType.DEBIT) {
        applyDebitAdjustment(linesMap, nl);
      }
    }
  }
  return Array.from(linesMap.values());
}

function aggregateLines(lines: ConsolidatedLine[]): AdjustmentTotals {
  const total = lines.reduce((s, l) => toBig(s).plus(l.total).toNumber(), 0);
  const cost = lines.reduce((s, l) => toBig(s).plus(toBig(l.cost).times(l.quantity)).toNumber(), 0);
  const profit = lines.reduce((s, l) => toBig(s).plus(l.profit).toNumber(), 0);
  const margin = total > 0 ? preciseNumber(toBig(profit).div(total).times(100), 4) : 0;
  return {
    total: preciseNumber(total, 2),
    cost: preciseNumber(cost, 2),
    profit: preciseNumber(profit, 2),
    margin,
  };
}

function mapInvoiceLine(l: SaleInvoiceLine): ConsolidatedLine {
  return {
    item_id: Number(l.product_id),
    name: l.description,
    cost: Number(l.unit_cost),
    price: Number(l.unit_price),
    quantity: Number(l.quantity),
    total: Number(l.total),
    profit: Number(l.profit),
    margin: Number(l.margin),
    // Cloud no persiste estos metadatos del POS. Valores neutros que
    // permiten al renderer hidratar el cart sin lógica condicional extra.
    price_mode: 'fixed',
    price_position: null,
    // Nota por línea persistida: se rehidrata en el carrito al editar.
    note: l.note ?? null,
    // FIX #2 (interno): factor congelado de la línea original (null = legacy).
    packaging_value: l.packaging_value,
    // FIX #3 (interno): receta congelada de la línea original (null = legacy
    // o línea que no vende un combo).
    combo_recipe: l.combo_recipe,
    // VARIANTES (público): variante vendida (null = sin variante).
    variant_id: toVariantId(l.variant_id),
  };
}

function mapNoteSnapshot(cn: CreditNote, lines: CreditNoteLine[]): NoteSnapshot {
  return {
    id: Number(cn.id),
    note_type: cn.note_type,
    lines: lines.map((l) => ({
      item_id: Number(l.product_id),
      name: l.description,
      cost: Number(l.unit_cost),
      price: Number(l.unit_price),
      quantity: Number(l.quantity),
      total: Number(l.total),
      // FIX #2: factor congelado de la línea de la nota (null = legacy).
      packaging_value: l.packaging_value,
      // FIX #3: receta congelada de la línea de la nota (null = legacy).
      combo_recipe: l.combo_recipe,
      variant_id: toVariantId(l.variant_id),
    })),
  };
}

/**
 * Calcula los totales consolidados (post NC/ND) a partir de una venta y sus
 * notas pre-cargadas. Espejo `computeAdjustments` de PlacePos.
 *
 *   consolidatedTotal = inv.total - Σ CN.total + Σ DN.total
 *   consolidatedCost  = inv.cost  - Σ(cn.line.cost*qty) + Σ(dn.line.cost*qty)
 *   profit = total - cost; margin = profit/total * 100 (0 si total <= 0).
 */
export function computeAdjustments(invoice: SaleInvoice, notes: CreditNote[]): AdjustmentTotals {
  const credit = notes.filter((n) => n.note_type === NoteType.CREDIT);
  const debit = notes.filter((n) => n.note_type === NoteType.DEBIT);

  const creditTotal = credit.reduce((s, n) => s.plus(toBig(n.total)), toBig(0));
  const debitTotal = debit.reduce((s, n) => s.plus(toBig(n.total)), toBig(0));
  const consolidatedTotal = toBig(invoice.total).minus(creditTotal).plus(debitTotal);

  const creditCostAdj = credit.reduce((s, cn) => {
    const lineSum = (cn.lines ?? []).reduce(
      (ls, l) => ls.plus(toBig(l.unit_cost).times(l.quantity)),
      toBig(0),
    );
    return s.plus(lineSum);
  }, toBig(0));
  const debitCostAdj = debit.reduce((s, cn) => {
    const lineSum = (cn.lines ?? []).reduce(
      (ls, l) => ls.plus(toBig(l.unit_cost).times(l.quantity)),
      toBig(0),
    );
    return s.plus(lineSum);
  }, toBig(0));

  const consolidatedCost = toBig(invoice.cost).minus(creditCostAdj).plus(debitCostAdj);
  const consolidatedProfit = consolidatedTotal.minus(consolidatedCost);
  const consolidatedMargin = consolidatedTotal.gt(0)
    ? preciseNumber(consolidatedProfit.div(consolidatedTotal).times(100), 4)
    : 0;

  return {
    total: preciseNumber(consolidatedTotal, 2),
    cost: preciseNumber(consolidatedCost, 2),
    profit: preciseNumber(consolidatedProfit, 2),
    margin: consolidatedMargin,
  };
}

/**
 * Construye el agregado consolidado completo (cabecera + líneas vivas) de
 * una venta. Multi-tenant: filtra por company_id en TODOS los lookups.
 *
 * Retorna `null` si la venta no existe en la company (anti-IDOR — el caller
 * decide si lanza 404).
 */
export async function getConsolidatedInvoice(
  manager: EntityManager,
  companyId: number,
  invoiceId: number,
): Promise<ConsolidatedInvoice | null> {
  const invoice = await manager.findOne(SaleInvoice, {
    where: { id: String(invoiceId), company_id: String(companyId) },
  });
  if (!invoice) {
    return null;
  }

  const invoiceLines = await manager.find(SaleInvoiceLine, {
    where: { sale_invoice_id: invoice.id, company_id: String(companyId) },
    order: { id: 'ASC' },
  });

  const notes = await manager.find(CreditNote, {
    where: {
      sale_invoice_id: invoice.id,
      company_id: String(companyId),
      is_deleted: false,
    },
    order: { created_at: 'ASC' },
  });

  // Lines por nota (batch).
  const noteIds = notes.map((n) => n.id);
  const allNoteLines =
    noteIds.length === 0
      ? []
      : await manager
          .createQueryBuilder(CreditNoteLine, 'cnl')
          .where('cnl.company_id = :companyId', { companyId: String(companyId) })
          .andWhere('cnl.credit_note_id IN (:...noteIds)', { noteIds })
          .orderBy('cnl.id', 'ASC')
          .getMany();
  const linesByNote = new Map<string, CreditNoteLine[]>();
  for (const l of allNoteLines) {
    const k = String(l.credit_note_id);
    const arr = linesByNote.get(k) ?? [];
    arr.push(l);
    linesByNote.set(k, arr);
  }

  const noteSnapshots = notes.map((n) => mapNoteSnapshot(n, linesByNote.get(String(n.id)) ?? []));
  const originalLines = invoiceLines.map(mapInvoiceLine);
  const consolidatedLines = buildConsolidatedLines(originalLines, noteSnapshots);
  const totals = aggregateLines(consolidatedLines);

  return {
    id: Number(invoice.id),
    ticketType: invoice.ticket_type,
    ticketNumber: invoice.ticket_number,
    saleNumber: invoice.sale_number ?? null,
    total: totals.total,
    cost: totals.cost,
    profit: totals.profit,
    margin: totals.margin,
    customerName: invoice.customer_name ?? 'CONSUMIDOR FINAL',
    customerId: invoice.customer_id ? Number(invoice.customer_id) : null,
    lines: consolidatedLines,
  };
}

/**
 * Reconstruye el estado del ticket hasta una NC específica (inclusive). Útil
 * para impresión histórica — el cliente puede pedir "muéstrame el consolidado
 * tal como lo vio cuando se emitió la nota X".
 */
export async function getConsolidatedInvoiceUpTo(
  manager: EntityManager,
  companyId: number,
  invoiceId: number,
  upToNoteId: number,
): Promise<ConsolidatedInvoice | null> {
  const invoice = await manager.findOne(SaleInvoice, {
    where: { id: String(invoiceId), company_id: String(companyId) },
  });
  if (!invoice) {
    return null;
  }

  const invoiceLines = await manager.find(SaleInvoiceLine, {
    where: { sale_invoice_id: invoice.id, company_id: String(companyId) },
    order: { id: 'ASC' },
  });

  const notes = await manager.find(CreditNote, {
    where: {
      sale_invoice_id: invoice.id,
      company_id: String(companyId),
      is_deleted: false,
      id: LessThanOrEqual(String(upToNoteId)),
    },
    order: { created_at: 'ASC' },
  });

  const noteIds = notes.map((n) => n.id);
  const allNoteLines =
    noteIds.length === 0
      ? []
      : await manager
          .createQueryBuilder(CreditNoteLine, 'cnl')
          .where('cnl.company_id = :companyId', { companyId: String(companyId) })
          .andWhere('cnl.credit_note_id IN (:...noteIds)', { noteIds })
          .orderBy('cnl.id', 'ASC')
          .getMany();
  const linesByNote = new Map<string, CreditNoteLine[]>();
  for (const l of allNoteLines) {
    const k = String(l.credit_note_id);
    const arr = linesByNote.get(k) ?? [];
    arr.push(l);
    linesByNote.set(k, arr);
  }

  const noteSnapshots = notes.map((n) => mapNoteSnapshot(n, linesByNote.get(String(n.id)) ?? []));
  const originalLines = invoiceLines.map(mapInvoiceLine);
  const consolidatedLines = buildConsolidatedLines(originalLines, noteSnapshots);
  const totals = aggregateLines(consolidatedLines);

  return {
    id: Number(invoice.id),
    ticketType: invoice.ticket_type,
    ticketNumber: invoice.ticket_number,
    saleNumber: invoice.sale_number ?? null,
    total: totals.total,
    cost: totals.cost,
    profit: totals.profit,
    margin: totals.margin,
    customerName: invoice.customer_name ?? 'CONSUMIDOR FINAL',
    customerId: invoice.customer_id ? Number(invoice.customer_id) : null,
    lines: consolidatedLines,
  };
}

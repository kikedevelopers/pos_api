import Big from 'big.js';

import { NoteType } from '@/modules/credit-notes/entities/credit-note.entity';

import { calculatePlacePosLineDifferences } from '../actions/update-sale.action';
import type { UpdateSaleLineDto } from '../dto/update-sale.dto';
import {
  buildConsolidatedLines,
  lineKey,
  type ConsolidatedLine,
  type NoteSnapshot,
} from '../internal/consolidate-invoice.helper';

/**
 * VARIANTES — identidad de línea = (producto, precio, variante).
 *
 * Blinda dos cosas:
 *   1. Sin variante, la clave y todo el consolidado/delta son EXACTAMENTE los de
 *      siempre (ninguna venta existente cambia).
 *   2. Con variante, dos colores del mismo producto al mismo precio son líneas
 *      DISTINTAS: cambiar el color en una edición = NC del viejo + ND del nuevo,
 *      y cada nota lleva su `variant_id` (el motor devuelve/descuenta la
 *      variante correcta).
 */

const BUSO = 501;
const VERDE = 11;
const NEGRO = 12;
const PRICE = 80000;
const COST = 50000;

function live(quantity: number, variant_id: number | null): ConsolidatedLine {
  return {
    item_id: BUSO,
    name: variant_id === null ? 'BUSO' : `BUSO - ${variant_id === VERDE ? 'Verde' : 'Negro'}`,
    cost: COST,
    price: PRICE,
    quantity,
    total: new Big(PRICE).times(quantity).toNumber(),
    profit: new Big(PRICE).minus(COST).times(quantity).toNumber(),
    margin: 37.5,
    price_mode: 'fixed',
    price_position: 0,
    note: null,
    packaging_value: 1,
    combo_recipe: null,
    variant_id,
  };
}

function cart(quantity: number, variant_id?: number | null): UpdateSaleLineDto {
  return {
    item_id: BUSO,
    name: 'BUSO',
    cost: COST,
    price: PRICE,
    quantity,
    total: new Big(PRICE).times(quantity).toNumber(),
    profit: new Big(PRICE).minus(COST).times(quantity).toNumber(),
    margin: 37.5,
    price_mode: 'fixed',
    price_position: 0,
    ...(variant_id === undefined ? {} : { variant_id }),
  } as UpdateSaleLineDto;
}

describe('lineKey con variantes', () => {
  it('sin variante la clave es la de siempre (producto|precio)', () => {
    expect(lineKey(BUSO, PRICE)).toBe(`${BUSO}|80000`);
    expect(lineKey(BUSO, PRICE, null)).toBe(`${BUSO}|80000`);
    expect(lineKey(BUSO, PRICE, undefined)).toBe(`${BUSO}|80000`);
  });

  it('ids no positivos cuentan como "sin variante"', () => {
    expect(lineKey(BUSO, PRICE, 0)).toBe(`${BUSO}|80000`);
    expect(lineKey(BUSO, PRICE, -3)).toBe(`${BUSO}|80000`);
  });

  it('con variante la añade a la clave', () => {
    expect(lineKey(BUSO, PRICE, VERDE)).toBe(`${BUSO}|80000|v${VERDE}`);
    expect(lineKey(BUSO, PRICE, VERDE)).not.toBe(lineKey(BUSO, PRICE, NEGRO));
  });
});

describe('buildConsolidatedLines con variantes', () => {
  it('dos colores al mismo precio NO se fusionan', () => {
    const lines = buildConsolidatedLines([live(2, VERDE), live(1, NEGRO)], []);
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => [l.variant_id, l.quantity])).toEqual([
      [VERDE, 2],
      [NEGRO, 1],
    ]);
  });

  it('el mismo color repetido sí se consolida (como hoy el mismo producto)', () => {
    const lines = buildConsolidatedLines([live(2, VERDE), live(3, VERDE)], []);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ variant_id: VERDE, quantity: 5, total: 400000 });
  });

  it('sin variantes, dos líneas del mismo producto/precio se consolidan igual que antes', () => {
    const lines = buildConsolidatedLines([live(2, null), live(3, null)], []);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ variant_id: null, quantity: 5 });
  });

  it('una NC de un color resta de ESE color, no del otro', () => {
    const notes: NoteSnapshot[] = [
      {
        id: 1,
        note_type: NoteType.CREDIT,
        lines: [
          {
            item_id: BUSO,
            name: 'BUSO - Negro',
            cost: COST,
            price: PRICE,
            quantity: 1,
            total: PRICE,
            packaging_value: 1,
            combo_recipe: null,
            variant_id: NEGRO,
          },
        ],
      },
    ];
    const lines = buildConsolidatedLines([live(2, VERDE), live(1, NEGRO)], notes);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ variant_id: VERDE, quantity: 2 });
  });

  it('una ND de un color nuevo crea su propia línea con su variante', () => {
    const notes: NoteSnapshot[] = [
      {
        id: 2,
        note_type: NoteType.DEBIT,
        lines: [
          {
            item_id: BUSO,
            name: 'BUSO - Negro',
            cost: COST,
            price: PRICE,
            quantity: 2,
            total: 160000,
            packaging_value: 1,
            combo_recipe: null,
            variant_id: NEGRO,
          },
        ],
      },
    ];
    const lines = buildConsolidatedLines([live(1, VERDE)], notes);
    expect(lines.map((l) => [l.variant_id, l.quantity])).toEqual([
      [VERDE, 1],
      [NEGRO, 2],
    ]);
  });

  it('NC sin variante (legacy) sobre una línea con variante cae por producto (no se pierde)', () => {
    const notes: NoteSnapshot[] = [
      {
        id: 3,
        note_type: NoteType.CREDIT,
        lines: [
          {
            item_id: BUSO,
            name: 'BUSO',
            cost: COST,
            price: PRICE,
            quantity: 1,
            total: PRICE,
            packaging_value: 1,
            combo_recipe: null,
          },
        ],
      },
    ];
    const lines = buildConsolidatedLines([live(3, VERDE)], notes);
    expect(lines[0]).toMatchObject({ variant_id: VERDE, quantity: 2 });
  });
});

describe('calculatePlacePosLineDifferences con variantes', () => {
  it('sin cambios (mismo color y cantidad) → sin notas', () => {
    const r = calculatePlacePosLineDifferences([live(2, VERDE)], [cart(2, VERDE)]);
    expect(r.removedOrReduced).toEqual([]);
    expect(r.addedOrIncreased).toEqual([]);
  });

  it('cambiar el COLOR = NC del viejo + ND del nuevo, cada una con su variante', () => {
    const r = calculatePlacePosLineDifferences([live(2, VERDE)], [cart(2, NEGRO)]);
    expect(r.removedOrReduced).toEqual([
      expect.objectContaining({ type: 'removed', quantity: 2, variant_id: VERDE }),
    ]);
    expect(r.addedOrIncreased).toEqual([
      expect.objectContaining({ type: 'added', quantity: 2, variant_id: NEGRO }),
    ]);
  });

  it('subir la cantidad de un color = ND solo por la diferencia de ESE color', () => {
    const r = calculatePlacePosLineDifferences(
      [live(2, VERDE), live(1, NEGRO)],
      [cart(3, VERDE), cart(1, NEGRO)],
    );
    expect(r.removedOrReduced).toEqual([]);
    expect(r.addedOrIncreased).toEqual([
      expect.objectContaining({ type: 'increased', quantity: 1, variant_id: VERDE }),
    ]);
  });

  it('bajar la cantidad de un color = NC con la variante de la línea consolidada', () => {
    const r = calculatePlacePosLineDifferences([live(3, NEGRO)], [cart(1, NEGRO)]);
    expect(r.removedOrReduced).toEqual([
      expect.objectContaining({ type: 'reduced', quantity: 2, variant_id: NEGRO }),
    ]);
  });

  it('venta SIN variantes: el delta es idéntico al de siempre (variant_id null)', () => {
    const r = calculatePlacePosLineDifferences([live(2, null)], [cart(5)]);
    expect(r.removedOrReduced).toEqual([]);
    expect(r.addedOrIncreased).toEqual([
      expect.objectContaining({ type: 'increased', quantity: 3, variant_id: null }),
    ]);
  });

  it('INVARIANTE: tras aplicar las notas, el consolidado es el carrito (por color)', () => {
    const consolidated = [live(2, VERDE), live(1, NEGRO)];
    const payload = [cart(1, VERDE), cart(3, NEGRO)];
    const { removedOrReduced, addedOrIncreased } = calculatePlacePosLineDifferences(
      consolidated,
      payload,
    );
    const toNote = (type: NoteType, diffs: typeof removedOrReduced): NoteSnapshot => ({
      id: type === NoteType.CREDIT ? 1 : 2,
      note_type: type,
      lines: diffs.map((d) => ({
        item_id: d.item_id,
        name: d.name,
        cost: d.cost,
        price: d.price,
        quantity: d.quantity,
        total: d.total,
        packaging_value: d.packaging_value,
        combo_recipe: d.combo_recipe,
        variant_id: d.variant_id,
      })),
    });
    const after = buildConsolidatedLines(consolidated, [
      toNote(NoteType.CREDIT, removedOrReduced),
      toNote(NoteType.DEBIT, addedOrIncreased),
    ]);
    expect(after.map((l) => [l.variant_id, l.quantity]).sort()).toEqual(
      [
        [VERDE, 1],
        [NEGRO, 3],
      ].sort(),
    );
  });
});

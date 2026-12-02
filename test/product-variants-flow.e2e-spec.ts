import type { DataSource, EntityManager } from 'typeorm';

import { APP_SETTING_KEYS } from '@/modules/app-settings/entities/app-setting.entity';
import { adjustInventory } from '@/modules/products/internal/adjust-inventory.helper';
import {
  applyVariantsFromForm,
  loadActiveVariantsByProduct,
  resolveLineVariants,
} from '@/modules/products/internal/product-variants.helper';
import { variantOf } from '@/modules/products/internal/variant-of';

import {
  cleanupCompany,
  createDisposableCompany,
  insertPackaging,
  insertProduct,
  tryInitDataSource,
} from './helpers/e2e-db';

/**
 * VARIANTES DE PRODUCTO — e2e contra pos_db real.
 *
 * Misma estrategia que `sales-inventory-flow.e2e-spec.ts`: se ejercita el
 * MECANISMO REAL (helpers de variantes + motor `adjustInventory`) contra la BD,
 * con locks y transacciones reales. El `variant_id` que en producción queda
 * congelado en `sale_invoice_lines` / `credit_note_lines` se reutiliza aquí
 * desde una variable — es justo lo que garantiza la simetría DEDUCT↔RETURN.
 *
 * Invariantes que se blindan:
 *   1. Con variantes activas, vender una variante baja el TOTAL y la VARIANTE.
 *   2. Anular devuelve a la MISMA variante (simetría exacta).
 *   3. Con el flag APAGADO la variante queda suspendida: solo se mueve el total.
 *   4. Una venta SIN variante funciona exactamente como siempre.
 *   5. La presentación hereda las variantes del base (delta × empaque).
 *   6. Control estricto: una variante sin unidades bloquea el cobro.
 *   7. El formulario fija stock = Σ variantes y archiva las que se quitan.
 *
 * NUNCA toca companies reales. Skip limpio si no hay BD.
 */

const COMPANY_NAME = '__E2E_VARIANTS_A__';

async function setFlag(
  ds: DataSource,
  companyId: number,
  key: string,
  enabled: boolean,
): Promise<void> {
  await ds.query(`DELETE FROM app_settings WHERE company_id = $1 AND key = $2`, [
    String(companyId),
    key,
  ]);
  await ds.query(`INSERT INTO app_settings (company_id, key, value) VALUES ($1, $2, $3)`, [
    String(companyId),
    key,
    enabled ? 'true' : 'false',
  ]);
}

async function stockOf(ds: DataSource, productId: string): Promise<number> {
  const r = await ds.query(`SELECT stock::float AS stock FROM products WHERE id = $1`, [productId]);
  return parseFloat(r[0].stock);
}

async function variantStocks(ds: DataSource, productId: string): Promise<Record<string, number>> {
  const rows: Array<{ name: string; stock: number; is_archived: boolean }> = await ds.query(
    `SELECT name, stock::float AS stock, is_archived FROM product_variants
     WHERE product_id = $1 AND is_archived = false ORDER BY sort_order, id`,
    [productId],
  );
  return Object.fromEntries(rows.map((r) => [r.name, Number(r.stock)]));
}

const ACTOR = { id: 1, fullName: 'E2E Variantes' };

describe('Variantes de producto (e2e, pos_db)', () => {
  let ds: DataSource | null = null;
  let companyId = 0;

  /** Crea BUSO con Verde 2 / Negro 6 / Gris 2 por el MISMO camino del formulario. */
  async function createBuso(name: string, packagingId: string | null = null): Promise<string> {
    const db = ds as DataSource;
    const id = await insertProduct(db, companyId, {
      name,
      cost: 50000,
      stock: 0,
      packagingId,
    });
    await db.transaction(async (manager) => {
      await applyVariantsFromForm(manager, {
        companyId,
        product: { id, parent_id: null, product_type: 'SIMPLE' as never },
        inputs: [
          { name: 'Verde', stock: 2 },
          { name: 'Negro', stock: 6 },
          { name: 'Gris', stock: 2 },
        ],
        actor: ACTOR,
      });
    });
    return id;
  }

  async function variantIdByName(productId: string, name: string): Promise<number> {
    const map = await loadActiveVariantsByProduct((ds as DataSource).manager, [Number(productId)]);
    const found = (map.get(Number(productId)) ?? []).find((v) => v.name === name);
    if (!found) {
      throw new Error(`variante ${name} no encontrada`);
    }
    return found.id;
  }

  async function sell(
    lines: Array<{ item_id: number; quantity: number; variant_id?: number | null }>,
    direction: 'DEDUCT' | 'RETURN',
    overrideStock = false,
  ): Promise<void> {
    await (ds as DataSource).transaction(async (manager: EntityManager) => {
      // Igual que create-sale: la variante se valida y se congela en la línea…
      const resolved = await resolveLineVariants(manager, companyId, lines);
      // …y el cobro / la anulación la leen de la línea persistida.
      await adjustInventory(
        manager,
        companyId,
        lines.map((l, i) => ({
          item_id: l.item_id,
          quantity: l.quantity,
          ...variantOf(resolved[i]),
        })),
        direction,
        {
          reason: direction === 'DEDUCT' ? 'SALE' : 'SALE_VOID',
          crossCompanyAccess: true,
          overrideStock,
        },
      );
    });
  }

  beforeAll(async () => {
    ds = await tryInitDataSource();
    if (!ds) {
      // eslint-disable-next-line no-console
      console.warn('[e2e] pos_db no disponible — product-variants-flow e2e SKIPPED.');
      return;
    }
    companyId = await createDisposableCompany(ds, COMPANY_NAME);
  });

  afterAll(async () => {
    if (!ds) {
      return;
    }
    await cleanupCompany(ds, companyId);
    await ds.destroy();
  });

  beforeEach(async () => {
    if (!ds) {
      return;
    }
    await setFlag(ds, companyId, APP_SETTING_KEYS.ENABLE_PRODUCT_VARIANTS, true);
    await setFlag(ds, companyId, APP_SETTING_KEYS.STRICT_INVENTORY_CONTROL, false);
  });

  it('formulario: stock total = Σ variantes (2 + 6 + 2 = 10)', async () => {
    if (!ds) {
      return;
    }
    const id = await createBuso('BUSO FORM');
    expect(await stockOf(ds, id)).toBe(10);
    expect(await variantStocks(ds, id)).toEqual({ Verde: 2, Negro: 6, Gris: 2 });
  });

  it('formulario: editar, renombrar (intercambio) y quitar variantes recalcula el total', async () => {
    if (!ds) {
      return;
    }
    const id = await createBuso('BUSO EDIT');
    const verde = await variantIdByName(id, 'Verde');
    const negro = await variantIdByName(id, 'Negro');
    await ds.transaction(async (manager) => {
      await applyVariantsFromForm(manager, {
        companyId,
        product: { id, parent_id: null, product_type: 'SIMPLE' as never },
        // Intercambio de nombres Verde↔Negro (choca con el índice único si no
        // se hace en dos fases) + se quita Gris + se agrega Azul.
        inputs: [
          { id: verde, name: 'Negro', stock: 3 },
          { id: negro, name: 'Verde', stock: 1 },
          { name: 'Azul', stock: 4 },
        ],
        actor: ACTOR,
      });
    });
    expect(await variantStocks(ds, id)).toEqual({ Negro: 3, Verde: 1, Azul: 4 });
    expect(await stockOf(ds, id)).toBe(8);
    const archived = await ds.query(
      `SELECT count(*)::int AS n FROM product_variants WHERE product_id = $1 AND is_archived = true`,
      [id],
    );
    expect(archived[0].n).toBe(1);
  });

  it('formulario con el flag APAGADO: no toca variantes ni el stock', async () => {
    if (!ds) {
      return;
    }
    await setFlag(ds, companyId, APP_SETTING_KEYS.ENABLE_PRODUCT_VARIANTS, false);
    const id = await insertProduct(ds, companyId, { name: 'BUSO OFF FORM', cost: 1, stock: 7 });
    await ds.transaction(async (manager) => {
      await applyVariantsFromForm(manager, {
        companyId,
        product: { id, parent_id: null, product_type: 'SIMPLE' as never },
        inputs: [{ name: 'Verde', stock: 99 }],
        actor: ACTOR,
      });
    });
    expect(await stockOf(ds, id)).toBe(7);
    expect(await variantStocks(ds, id)).toEqual({});
  });

  it('venta con variante: baja el total Y la variante; anular devuelve a la MISMA variante', async () => {
    if (!ds) {
      return;
    }
    const id = await createBuso('BUSO VENTA');
    const negro = await variantIdByName(id, 'Negro');

    await sell([{ item_id: Number(id), quantity: 2, variant_id: negro }], 'DEDUCT');
    expect(await stockOf(ds, id)).toBe(8);
    expect(await variantStocks(ds, id)).toEqual({ Verde: 2, Negro: 4, Gris: 2 });

    await sell([{ item_id: Number(id), quantity: 2, variant_id: negro }], 'RETURN');
    expect(await stockOf(ds, id)).toBe(10);
    expect(await variantStocks(ds, id)).toEqual({ Verde: 2, Negro: 6, Gris: 2 });
  });

  it('dos líneas del mismo producto con variantes distintas mueven cada una la suya', async () => {
    if (!ds) {
      return;
    }
    const id = await createBuso('BUSO DOS');
    const verde = await variantIdByName(id, 'Verde');
    const gris = await variantIdByName(id, 'Gris');
    await sell(
      [
        { item_id: Number(id), quantity: 1, variant_id: verde },
        { item_id: Number(id), quantity: 2, variant_id: gris },
      ],
      'DEDUCT',
    );
    expect(await stockOf(ds, id)).toBe(7);
    expect(await variantStocks(ds, id)).toEqual({ Verde: 1, Negro: 6, Gris: 0 });
  });

  it('venta SIN variante (camino de siempre): solo baja el total', async () => {
    if (!ds) {
      return;
    }
    const id = await createBuso('BUSO SIN VAR');
    await sell([{ item_id: Number(id), quantity: 3 }], 'DEDUCT');
    expect(await stockOf(ds, id)).toBe(7);
    expect(await variantStocks(ds, id)).toEqual({ Verde: 2, Negro: 6, Gris: 2 });
  });

  it('flag APAGADO: la variante queda suspendida (resolve la descarta y el motor solo mueve el total)', async () => {
    if (!ds) {
      return;
    }
    const id = await createBuso('BUSO OFF VENTA');
    const negro = await variantIdByName(id, 'Negro');
    await setFlag(ds, companyId, APP_SETTING_KEYS.ENABLE_PRODUCT_VARIANTS, false);

    const resolved = await resolveLineVariants(ds.manager, companyId, [
      { item_id: Number(id), variant_id: negro },
    ]);
    expect(resolved).toEqual([null]);

    // Aunque una línea vieja traiga la variante congelada, con el flag apagado
    // el motor no la mueve.
    await ds.transaction(async (manager) => {
      await adjustInventory(
        manager,
        companyId,
        [{ item_id: Number(id), quantity: 1, variant_id: negro }],
        'DEDUCT',
      );
    });
    expect(await stockOf(ds, id)).toBe(9);
    expect(await variantStocks(ds, id)).toEqual({ Verde: 2, Negro: 6, Gris: 2 });
  });

  it('presentación (Paquete x3) hereda las variantes del base: descuenta paquetes × 3', async () => {
    if (!ds) {
      return;
    }
    const base = await createBuso('BUSO BASE PRES');
    const pk = await insertPackaging(ds, companyId, 'PAQ X3 VAR', 3);
    const pres = await insertProduct(ds, companyId, {
      name: 'BUSO PAQUETE X3',
      cost: 1,
      parentId: base,
      packagingId: pk,
    });
    const negro = await variantIdByName(base, 'Negro');

    await sell([{ item_id: Number(pres), quantity: 1, variant_id: negro }], 'DEDUCT');
    expect(await stockOf(ds, base)).toBe(7);
    expect(await variantStocks(ds, base)).toEqual({ Verde: 2, Negro: 3, Gris: 2 });

    await sell([{ item_id: Number(pres), quantity: 1, variant_id: negro }], 'RETURN');
    expect(await stockOf(ds, base)).toBe(10);
    expect(await variantStocks(ds, base)).toEqual({ Verde: 2, Negro: 6, Gris: 2 });
  });

  it('rechaza (422) una variante que no pertenece al producto de la línea', async () => {
    if (!ds) {
      return;
    }
    const a = await createBuso('BUSO A AJENA');
    const b = await createBuso('BUSO B AJENA');
    const verdeDeB = await variantIdByName(b, 'Verde');
    await expect(
      resolveLineVariants(ds.manager, companyId, [{ item_id: Number(a), variant_id: verdeDeB }]),
    ).rejects.toMatchObject({ response: { payload: { code: 'INVALID_PRODUCT_VARIANT' } } });
  });

  it('control ESTRICTO: una variante sin unidades bloquea aunque el total alcance', async () => {
    if (!ds) {
      return;
    }
    const id = await createBuso('BUSO ESTRICTO');
    const gris = await variantIdByName(id, 'Gris');
    await setFlag(ds, companyId, APP_SETTING_KEYS.STRICT_INVENTORY_CONTROL, true);

    await expect(
      sell([{ item_id: Number(id), quantity: 3, variant_id: gris }], 'DEDUCT'),
    ).rejects.toMatchObject({ response: { payload: { code: 'INSUFFICIENT_STOCK' } } });
    // La transacción se revirtió completa: ni el total ni la variante cambiaron.
    expect(await stockOf(ds, id)).toBe(10);
    expect(await variantStocks(ds, id)).toEqual({ Verde: 2, Negro: 6, Gris: 2 });

    // Con override (owner) pasa y la variante queda negativa.
    await sell([{ item_id: Number(id), quantity: 3, variant_id: gris }], 'DEDUCT', true);
    expect(await variantStocks(ds, id)).toEqual({ Verde: 2, Negro: 6, Gris: -1 });
  });

  it('una variante ARCHIVADA ya no se mueve: el RETURN cae solo al total (queda "sin asignar")', async () => {
    if (!ds) {
      return;
    }
    const id = await createBuso('BUSO ARCHIVADA');
    const gris = await variantIdByName(id, 'Gris');
    await sell([{ item_id: Number(id), quantity: 1, variant_id: gris }], 'DEDUCT');

    // El usuario quita Gris del formulario.
    const verde = await variantIdByName(id, 'Verde');
    const negro = await variantIdByName(id, 'Negro');
    await ds.transaction(async (manager) => {
      await applyVariantsFromForm(manager, {
        companyId,
        product: { id, parent_id: null, product_type: 'SIMPLE' as never },
        inputs: [
          { id: verde, name: 'Verde', stock: 2 },
          { id: negro, name: 'Negro', stock: 6 },
        ],
        actor: ACTOR,
      });
    });
    expect(await stockOf(ds, id)).toBe(8);

    // Anular la venta vieja: la variante archivada se acepta como snapshot…
    const resolved = await resolveLineVariants(ds.manager, companyId, [
      { item_id: Number(id), variant_id: gris },
    ]);
    expect(resolved).toEqual([gris]);
    // …pero el motor solo devuelve al total.
    await sell([{ item_id: Number(id), quantity: 1, variant_id: gris }], 'RETURN');
    expect(await stockOf(ds, id)).toBe(9);
    expect(await variantStocks(ds, id)).toEqual({ Verde: 2, Negro: 6 });
  });
});

import type { DataSource } from 'typeorm';

import type { FinancialMovementsService } from '@/modules/financial-movements/financial-movements.service';
import { ArchivePurchaseAction } from '@/modules/purchases/actions/archive-purchase.action';
import { CreatePurchaseAction } from '@/modules/purchases/actions/create-purchase.action';
import { MarkPurchaseReceivedAction } from '@/modules/purchases/actions/mark-purchase-received.action';
import { UpdatePurchaseAction } from '@/modules/purchases/actions/update-purchase.action';

import {
  cleanupCompany,
  createDisposableCompany,
  E2E_ACTOR,
  insertPackaging,
  insertProduct,
  tryInitDataSource,
} from './helpers/e2e-db';

/**
 * E2E con BD REAL (pos_db). REGLA DE NEGOCIO BLINDADA:
 *
 *   Al RECIBIR una compra, el costo del producto es el COSTO DE ESA COMPRA
 *   (más flete prorrateado). NO se promedia con el stock que quedaba.
 *
 * Caso de origen (producción, PUR-450): T1 PC*200 costaba 135.000 con 34
 * unidades en stock; se compró la paca a 145.000 y el costo quedó en
 * 143.547,01 (promedio ponderado). El cliente lo reportó como "el costo no se
 * actualiza".
 *
 * Además: editar o anular una compra VIEJA no puede pisar el costo que puso
 * una compra recibida DESPUÉS.
 */

const COMPANY_NAME = '__E2E_PURCHASE_COST__';

describe('Costo del producto al recibir/editar/anular compras (e2e, pos_db)', () => {
  let ds: DataSource | null = null;
  let companyId = 0;
  let supplierId = 0;
  const pkg: Record<'x200' | 'x100' | 'x20' | 'und', string> = {
    x200: '',
    x100: '',
    x20: '',
    und: '',
  };
  let seq = 0;

  let create: CreatePurchaseAction;
  let receive: MarkPurchaseReceivedAction;
  let update: UpdatePurchaseAction;
  let archive: ArchivePurchaseAction;

  const actor = { ...E2E_ACTOR, type: 'owner' as const };

  beforeAll(async () => {
    ds = await tryInitDataSource();
    if (!ds) {
      // eslint-disable-next-line no-console
      console.warn('[e2e] pos_db no disponible — purchase-receive-cost e2e SKIPPED.');
      return;
    }
    companyId = await createDisposableCompany(ds, COMPANY_NAME);
    const s = await ds.query(
      `INSERT INTO suppliers (company_id, legal_name) VALUES ($1, 'E2E') RETURNING id`,
      [String(companyId)],
    );
    supplierId = Number(s[0].id);
    pkg.x200 = await insertPackaging(ds, companyId, 'X200', 200);
    pkg.x100 = await insertPackaging(ds, companyId, 'X100', 100);
    pkg.x20 = await insertPackaging(ds, companyId, 'X20', 20);
    pkg.und = await insertPackaging(ds, companyId, 'UNIDAD', 1);

    create = new CreatePurchaseAction(ds);
    receive = new MarkPurchaseReceivedAction(ds);
    const movements = {} as FinancialMovementsService;
    update = new UpdatePurchaseAction(ds, movements);
    archive = new ArchivePurchaseAction(ds, movements);
  });

  afterAll(async () => {
    if (!ds) {
      return;
    }
    const cid = String(companyId);
    for (const table of [
      'purchase_credits',
      'carrier_credits',
      'purchase_lines',
      'product_price_history',
      'product_cost_history',
      'purchases',
      'ticket_settings',
      'combo_components',
      'suppliers',
      'carriers',
    ]) {
      await ds.query(`DELETE FROM ${table} WHERE company_id = $1`, [cid]);
    }
    await cleanupCompany(ds, companyId);
    await ds.destroy();
  });

  // Fixtures ────────────────────────────────────────────────────────────────

  interface Family {
    base: string;
    media: string;
    paquete: string;
    unidad: string;
  }

  async function insertPrice(productId: string, salePrice: number, cost: number): Promise<void> {
    await ds!.query(
      `INSERT INTO product_prices (company_id, product_id, sale_price, profit, margin)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        String(companyId),
        productId,
        salePrice,
        salePrice - cost,
        ((salePrice - cost) / salePrice) * 100,
      ],
    );
  }

  /** La familia T1 tal cual está en producción. */
  async function insertFamily(cost: number, stock: number): Promise<Family> {
    const n = ++seq;
    const base = await insertProduct(ds!, companyId, {
      name: `T1 PC*200 #${n}`,
      cost,
      stock,
      packagingId: pkg.x200,
    });
    const child = async (name: string, packagingId: string, value: number): Promise<string> =>
      insertProduct(ds!, companyId, {
        name: `${name} #${n}`,
        cost: (cost / 200) * value,
        parentId: base,
        packagingId,
      });
    const family = {
      base,
      media: await child('T1 MEDIA PC*100', pkg.x100, 100),
      paquete: await child('T1 PTE*20', pkg.x20, 20),
      unidad: await child('T1 UND', pkg.und, 1),
    };
    await insertPrice(family.base, 214300, cost);
    await insertPrice(family.media, 107200, cost / 2);
    return family;
  }

  interface LineInput {
    productId: string;
    /** Pacas de 200. */
    qty: number;
    price: number;
  }

  function lineDto(l: LineInput) {
    return {
      product_id: Number(l.productId),
      packaging_id: Number(pkg.x200),
      packaging_value: 200,
      packaging_qty: l.qty,
      unit_qty: l.qty * 200,
      unit_price: l.price / 200,
      packaging_price: l.price,
    };
  }

  async function createPurchase(lines: LineInput[]): Promise<number> {
    const r = await create.execute(
      { supplier_id: supplierId, lines: lines.map(lineDto) },
      companyId,
      E2E_ACTOR,
    );
    return Number(r.purchase.id);
  }

  async function createPurchaseWith(
    lines: LineInput[],
    extra: { transport_cost?: number; iva_rate?: number },
  ): Promise<number> {
    const r = await create.execute(
      {
        supplier_id: supplierId,
        lines: lines.map((l) => ({ ...lineDto(l), iva_rate: extra.iva_rate ?? 0 })),
        ...(extra.transport_cost
          ? { carrier_id: await insertCarrier(), transport_cost: extra.transport_cost }
          : {}),
      },
      companyId,
      E2E_ACTOR,
    );
    return Number(r.purchase.id);
  }

  async function insertCarrier(): Promise<number> {
    const r = await ds!.query(
      `INSERT INTO carriers (company_id, name) VALUES ($1, $2) RETURNING id`,
      [String(companyId), `E2E ${++seq}`],
    );
    return Number(r[0].id);
  }

  async function receivePurchase(id: number): Promise<void> {
    await receive.execute(id, { received_by: 'E2E' }, companyId, E2E_ACTOR.id);
  }

  async function buy(productId: string, price: number, qty = 1): Promise<number> {
    const id = await createPurchase([{ productId, qty, price }]);
    await receivePurchase(id);
    return id;
  }

  async function editPurchase(id: number, lines: LineInput[]): Promise<void> {
    await update.execute(
      id,
      { invoice_date: '2026-12-22', lines: lines.map(lineDto) },
      companyId,
      actor,
    );
  }

  async function cost(productId: string): Promise<number> {
    const r = await ds!.query(`SELECT cost FROM products WHERE id = $1`, [productId]);
    return Number(r[0].cost);
  }

  async function stock(productId: string): Promise<number> {
    const r = await ds!.query(`SELECT stock FROM products WHERE id = $1`, [productId]);
    return Number(r[0].stock);
  }

  async function expectFamilyCost(f: Family, packCost: number): Promise<void> {
    expect(await cost(f.base)).toBe(packCost);
    expect(await cost(f.media)).toBe(packCost / 2);
    expect(await cost(f.paquete)).toBe(packCost / 10);
    expect(await cost(f.unidad)).toBe(packCost / 200);
  }

  const itDb = (name: string, fn: () => Promise<void>): void => {
    it(name, async () => {
      if (!ds) {
        return;
      }
      await fn();
    });
  };

  // Recibir ─────────────────────────────────────────────────────────────────

  describe('recibir', () => {
    itDb(
      'PUR-450: con stock restante el costo queda en el de la compra, sin promediar',
      async () => {
        const f = await insertFamily(135000, 34);

        await buy(f.base, 145000);

        await expectFamilyCost(f, 145000);
        expect(await stock(f.base)).toBe(234);
      },
    );

    itDb('refresca ganancia y margen sin tocar el precio de venta', async () => {
      const f = await insertFamily(135000, 34);

      await buy(f.base, 145000);

      const r = await ds!.query(
        `SELECT sale_price, profit, margin FROM product_prices WHERE product_id = $1`,
        [f.base],
      );
      expect(Number(r[0].sale_price)).toBe(214300);
      expect(Number(r[0].profit)).toBe(69300);
      expect(Number(r[0].margin)).toBeCloseTo(32.3378, 3);
    });

    itDb('deja historial del cambio para el base y cada presentación', async () => {
      const f = await insertFamily(135000, 34);

      const id = await buy(f.base, 145000);

      const rows = await ds!.query(
        `SELECT product_id, cost_before, cost_after FROM product_cost_history
          WHERE purchase_id = $1 AND event_type = 'RECEIVE'`,
        [id],
      );
      expect(rows).toHaveLength(4);
      const base = rows.find((r: { product_id: string }) => String(r.product_id) === f.base);
      expect(Number(base.cost_before)).toBe(135000);
      expect(Number(base.cost_after)).toBe(145000);
    });

    itDb('también baja el costo cuando la compra es más barata', async () => {
      const f = await insertFamily(145000, 500);

      await buy(f.base, 120000);

      await expectFamilyCost(f, 120000);
    });

    itDb('con stock negativo toma el costo de la compra', async () => {
      const f = await insertFamily(135000, -38);

      await buy(f.base, 145000);

      await expectFamilyCost(f, 145000);
    });

    itDb('con costo previo en cero toma el costo de la compra', async () => {
      const f = await insertFamily(0, 34);

      await buy(f.base, 145000);

      await expectFamilyCost(f, 145000);
    });

    itDb(
      'varias líneas del mismo producto: costo de ESTA compra ponderado entre ellas',
      async () => {
        const f = await insertFamily(100000, 1000);

        const id = await createPurchase([
          { productId: f.base, qty: 1, price: 140000 },
          { productId: f.base, qty: 3, price: 144000 },
        ]);
        await receivePurchase(id);

        await expectFamilyCost(f, 143000);
      },
    );

    itDb('el flete de la compra se suma al costo', async () => {
      const f = await insertFamily(135000, 34);

      await receivePurchase(
        await createPurchaseWith([{ productId: f.base, qty: 1, price: 145000 }], {
          transport_cost: 2000,
        }),
      );

      await expectFamilyCost(f, 147000);
    });

    itDb('el IVA no entra al costo', async () => {
      const f = await insertFamily(135000, 34);

      await receivePurchase(
        await createPurchaseWith([{ productId: f.base, qty: 1, price: 145000 }], { iva_rate: 19 }),
      );

      await expectFamilyCost(f, 145000);
    });

    itDb('el combo que lleva el producto recalcula su costo con el nuevo', async () => {
      const f = await insertFamily(135000, 34);
      const combo = await insertProduct(ds!, companyId, {
        name: `COMBO #${++seq}`,
        cost: 6750,
        productType: 'COMBO',
      });
      await ds!.query(
        `INSERT INTO combo_components (company_id, combo_product_id, component_product_id, quantity)
         VALUES ($1, $2, $3, 10)`,
        [String(companyId), combo, f.base],
      );

      await buy(f.base, 145000);

      expect(await cost(combo)).toBe(7250);
    });

    itDb('crear sin recibir NO mueve el costo', async () => {
      const f = await insertFamily(135000, 34);

      await createPurchase([{ productId: f.base, qty: 1, price: 145000 }]);

      await expectFamilyCost(f, 135000);
    });

    itDb('recibir dos veces se rechaza y no duplica stock', async () => {
      const f = await insertFamily(135000, 34);
      const id = await buy(f.base, 145000);

      await expect(receivePurchase(id)).rejects.toThrow('La compra ya fue recibida');

      expect(await stock(f.base)).toBe(234);
      await expectFamilyCost(f, 145000);
    });

    itDb('manda la última RECIBIDA aunque se haya creado antes', async () => {
      const f = await insertFamily(135000, 34);
      const first = await createPurchase([{ productId: f.base, qty: 1, price: 150000 }]);
      await buy(f.base, 145000);

      await receivePurchase(first);

      await expectFamilyCost(f, 150000);
    });
  });

  // Editar ──────────────────────────────────────────────────────────────────

  describe('editar', () => {
    itDb('corregir el precio de la última compra actualiza el costo', async () => {
      const f = await insertFamily(135000, 34);
      const id = await buy(f.base, 145000);

      await editPurchase(id, [{ productId: f.base, qty: 1, price: 148000 }]);

      await expectFamilyCost(f, 148000);
    });

    itDb('cambiar solo la cantidad (mismo precio) no altera el costo', async () => {
      const f = await insertFamily(135000, 34);
      const id = await buy(f.base, 145000);

      await editPurchase(id, [{ productId: f.base, qty: 3, price: 145000 }]);

      await expectFamilyCost(f, 145000);
      expect(await stock(f.base)).toBe(634);
    });

    itDb('editar una compra PENDIENTE no mueve el costo', async () => {
      const f = await insertFamily(135000, 34);
      const id = await createPurchase([{ productId: f.base, qty: 1, price: 145000 }]);

      await editPurchase(id, [{ productId: f.base, qty: 1, price: 150000 }]);

      await expectFamilyCost(f, 135000);
    });

    itDb('editar una compra vieja NO pisa el costo de una más nueva', async () => {
      const f = await insertFamily(135000, 34);
      const old = await buy(f.base, 140000);
      await buy(f.base, 145000);

      await editPurchase(old, [{ productId: f.base, qty: 1, price: 138000 }]);

      await expectFamilyCost(f, 145000);
    });

    itDb('guardar sin cambiar precios respeta un costo corregido a mano', async () => {
      const f = await insertFamily(135000, 34);
      const id = await buy(f.base, 145000);
      await ds!.query(`UPDATE products SET cost = 146000 WHERE id = $1`, [f.base]);

      await editPurchase(id, [{ productId: f.base, qty: 1, price: 145000 }]);

      expect(await cost(f.base)).toBe(146000);
    });

    itDb('quitar el producto de la última compra vuelve al costo de la anterior', async () => {
      const f = await insertFamily(135000, 34);
      const other = await insertFamily(50000, 10);
      await buy(f.base, 140000);
      const id = await buy(f.base, 145000);

      await editPurchase(id, [{ productId: other.base, qty: 1, price: 60000 }]);

      await expectFamilyCost(f, 140000);
      await expectFamilyCost(other, 60000);
    });

    itDb('agregar flete a la última compra (solo transporte) lo suma al costo', async () => {
      const f = await insertFamily(135000, 34);
      const id = await buy(f.base, 145000);
      const carrierId = await insertCarrier();

      await update.execute(id, { carrier_id: carrierId, transport_cost: 2000 }, companyId, actor);

      await expectFamilyCost(f, 147000);
    });
  });

  // Anular ──────────────────────────────────────────────────────────────────

  describe('anular', () => {
    itDb('anular la última compra vuelve al costo de la anterior', async () => {
      const f = await insertFamily(135000, 34);
      await buy(f.base, 140000);
      const last = await buy(f.base, 145000);

      await archive.execute(last, {}, companyId, actor);

      await expectFamilyCost(f, 140000);
    });

    itDb('anular una compra vieja NO toca el costo vigente', async () => {
      const f = await insertFamily(135000, 34);
      const old = await buy(f.base, 140000);
      await buy(f.base, 145000);
      await ds!.query(`UPDATE products SET cost = 146000 WHERE id = $1`, [f.base]);

      await archive.execute(old, {}, companyId, actor);

      expect(await cost(f.base)).toBe(146000);
    });

    itDb('anular la única compra conserva el costo actual', async () => {
      const f = await insertFamily(135000, 34);
      const id = await buy(f.base, 145000);

      await archive.execute(id, {}, companyId, actor);

      await expectFamilyCost(f, 145000);
    });
  });
});

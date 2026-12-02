import type { ConfigService } from '@nestjs/config';
import * as argon2 from 'argon2';
import type { DataSource } from 'typeorm';

import type { IntegrationsConfig } from '@/config/integrations.config';
import { ListIntegrationProductsAction } from '@/modules/integrations/actions/list-integration-products.action';
import type { IntegrationProductDto } from '@/modules/integrations/dto/integration-product-response.dto';
import { ApiKeyAuthenticatorService } from '@/modules/integrations/services/api-key-authenticator.service';
import type { ApiKeyActivityNotifierService } from '@/modules/integrations/services/api-key-activity-notifier.service';
import { ApiKeysManagementService } from '@/modules/integrations/services/api-keys-management.service';
import type { ProductImagesService } from '@/modules/product-images/product-images.service';
import { FindAllProductsAction } from '@/modules/products/actions/find-all-products.action';
import { toProductResponseDto } from '@/modules/products/dto/product-response.dto';
import { SubscriptionsService } from '@/modules/subscriptions/subscriptions.service';
import { Subscription } from '@/modules/subscriptions/entities/subscription.entity';

import {
  cleanupCompany,
  createDisposableCompany,
  insertCompanyMember,
  insertOwnerUser,
  insertPackaging,
  insertPrice,
  insertProduct,
  tryInitDataSource,
} from './helpers/e2e-db';

/**
 * E2E (BD REAL) de la API de integraciones, sin HTTP:
 *
 *   1. Inventario anidado: bases con `presentations`, archivados fuera, combo
 *      con su receta, y AISLAMIENTO (nada de otro negocio, ni siquiera una
 *      presentación de B colgada de un base de A).
 *   2. Paginación por keyset: recorrer todas las páginas da cada base UNA vez.
 *   3. EQUIVALENCIA con `GET /inventory`: mismo stock mostrado, precios y datos.
 *   4. Ciclo de vida de la key contra la BD: emitir (con argon2 real) →
 *      autenticar → rotar → revocar.
 *
 * Companies desechables, limpiadas en afterAll. Skip limpio si no hay BD.
 */

const NAME_A = '__E2E_INTEGRATIONS_A__';
const NAME_B = '__E2E_INTEGRATIONS_B__';
const PASSWORD = 'PasswordSeguro123!';
const IP = '203.0.113.7';

const config: IntegrationsConfig = {
  enabled: true,
  apiKeyPepper: 'e2e-pepper-'.padEnd(48, 'x'),
  rateLimitPerMinute: 1000,
  maxFailedAuthPerIp: 1000,
  failedAuthWindowMs: 60_000,
  usageRetentionDays: 90,
  keyEnvironment: 'test',
};
const configService = { getOrThrow: () => config } as unknown as ConfigService;
const noImages = {
  resolveUrls: () => Promise.resolve(new Map<string, string>()),
} as unknown as ProductImagesService;
const noNotify = {
  notify: () => Promise.resolve(true),
} as unknown as ApiKeyActivityNotifierService;

describe('API de integraciones (e2e, BD real)', () => {
  let ds: DataSource | null = null;
  let companyA = 0;
  let companyB = 0;
  let ownerA = 0;
  let action: ListIntegrationProductsAction;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    ds = await tryInitDataSource();
    if (!ds) {
      // eslint-disable-next-line no-console
      console.warn('[e2e] pos_db no disponible — integration-products e2e SKIPPED.');
      return;
    }
    companyA = await createDisposableCompany(ds, NAME_A);
    companyB = await createDisposableCompany(ds, NAME_B);
    action = new ListIntegrationProductsAction(ds, noImages);

    const caja = await insertPackaging(ds, companyA, 'Caja x 12', 12);
    const unidad = await insertPackaging(ds, companyA, 'Unidad', 1);
    const six = await insertPackaging(ds, companyA, 'Six', 6);

    ids.base1 = await insertProduct(ds, companyA, {
      name: 'Gaseosa caja',
      cost: 30000,
      stock: 120,
      packagingId: caja,
    });
    ids.p_unit = await insertProduct(ds, companyA, {
      name: 'Gaseosa unidad',
      cost: 2500,
      stock: 0,
      parentId: ids.base1,
      packagingId: unidad,
    });
    ids.p_six = await insertProduct(ds, companyA, {
      name: 'Gaseosa six',
      cost: 15000,
      stock: 0,
      parentId: ids.base1,
      packagingId: six,
    });
    ids.p_archived = await insertProduct(ds, companyA, {
      name: 'Gaseosa vieja',
      cost: 1,
      parentId: ids.base1,
      packagingId: unidad,
    });
    await ds.query(`UPDATE products SET is_archived = true WHERE id = $1`, [ids.p_archived]);

    ids.base_archived = await insertProduct(ds, companyA, {
      name: 'Base archivado',
      cost: 1,
      stock: 5,
    });
    ids.child_of_archived = await insertProduct(ds, companyA, {
      name: 'Hijo de archivado',
      cost: 1,
      parentId: ids.base_archived,
    });
    await ds.query(`UPDATE products SET is_archived = true WHERE id = $1`, [ids.base_archived]);

    ids.pan = await insertProduct(ds, companyA, { name: 'Pan', cost: 500, stock: 9 });
    ids.queso = await insertProduct(ds, companyA, { name: 'Queso', cost: 900, stock: 3 });
    ids.combo = await insertProduct(ds, companyA, {
      name: 'Combo desayuno',
      cost: 1900,
      productType: 'COMBO',
    });
    await ds.query(
      `INSERT INTO combo_components (company_id, combo_product_id, component_product_id, quantity)
       VALUES ($1, $2, $3, 2), ($1, $2, $4, 1)`,
      [String(companyA), ids.combo, ids.pan, ids.queso],
    );

    await insertPrice(ds, companyA, ids.base1, 54000, 24000, 0.44);
    await insertPrice(ds, companyA, ids.p_unit, 5000, 2500, 0.5);
    await insertPrice(ds, companyA, ids.p_unit, 4500, 2000, 0.44);

    // Negocio B: su propio producto y una presentación INCONSISTENTE colgada
    // de un base de A (no debe filtrarse nunca hacia A).
    ids.b_base = await insertProduct(ds, companyB, { name: 'Producto de B', cost: 1, stock: 1 });
    ids.b_leak = await insertProduct(ds, companyB, {
      name: 'Fuga de B',
      cost: 1,
      parentId: ids.base1,
    });

    ownerA = await insertOwnerUser(ds, companyA, 'integrations');
    await insertCompanyMember(ds, ownerA, companyA);
    await ds.query(`UPDATE users SET password = $1 WHERE id = $2`, [
      await argon2.hash(PASSWORD, { type: argon2.argon2id, memoryCost: 1024, timeCost: 1 }),
      String(ownerA),
    ]);
    await ds.query(
      `INSERT INTO subscriptions (company_id, owner_user_id, started_at, expires_at)
       VALUES ($1, $2, now(), now() + interval '10 days')`,
      [String(companyA), String(ownerA)],
    );
  });

  afterAll(async () => {
    if (!ds) {
      return;
    }
    await ds.query(`DELETE FROM subscriptions WHERE company_id = ANY($1)`, [
      [String(companyA), String(companyB)],
    ]);
    await ds.query(`DELETE FROM api_keys WHERE company_id = ANY($1)`, [
      [String(companyA), String(companyB)],
    ]);
    await ds.query(`DELETE FROM combo_components WHERE company_id = ANY($1)`, [
      [String(companyA), String(companyB)],
    ]);
    // B tiene un hijo colgado de un base de A: se borra antes que A.
    await cleanupCompany(ds, companyB);
    await cleanupCompany(ds, companyA);
    await ds.destroy();
  });

  const allPages = async (companyId: number, limit: number): Promise<IntegrationProductDto[]> => {
    const out: IntegrationProductDto[] = [];
    let cursor: number | undefined;
    for (let guard = 0; guard < 10_000; guard += 1) {
      const page = await action.execute(companyId, { limit, starting_after: cursor });
      out.push(...page.data);
      if (!page.has_more) {
        return out;
      }
      expect(page.next_starting_after).not.toBeNull();
      cursor = page.next_starting_after ?? undefined;
    }
    throw new Error('paginación sin fin');
  };

  it('anida presentaciones activas en su base y excluye archivados', async () => {
    if (!ds) {
      return;
    }
    const data = await allPages(companyA, 100);
    expect(data.map((p) => String(p.id))).toEqual([ids.base1, ids.pan, ids.queso, ids.combo]);

    const base1 = data[0];
    expect(base1.stock).toBe(10);
    expect(base1.presentations.map((p) => String(p.id))).toEqual([ids.p_unit, ids.p_six]);
    expect(base1.presentations.map((p) => p.stock)).toEqual([120, 20]);
    expect(base1.prices.map((p) => p.sale_price)).toEqual([54000]);
    expect(base1.presentations[0].prices.map((p) => p.sale_price)).toEqual([5000, 4500]);

    const combo = data.find((p) => String(p.id) === ids.combo);
    expect(combo?.product_type).toBe('COMBO');
    expect(combo?.stock).toBe(3);
    expect(combo?.components).toEqual(
      expect.arrayContaining([
        { product_id: Number(ids.pan), name: 'Pan', quantity: 2 },
        { product_id: Number(ids.queso), name: 'Queso', quantity: 1 },
      ]),
    );

    const json = JSON.stringify(data);
    for (const hidden of [
      'Gaseosa vieja',
      'Base archivado',
      'Hijo de archivado',
      '"cost"',
      'profit',
      'margin',
      'updated_at',
    ]) {
      expect(json).not.toContain(hidden);
    }
  });

  it('AISLAMIENTO: A nunca ve nada de B (ni una presentación de B colgada de A) y viceversa', async () => {
    if (!ds) {
      return;
    }
    const a = JSON.stringify(await allPages(companyA, 100));
    expect(a).not.toContain('Producto de B');
    expect(a).not.toContain('Fuga de B');
    const b = await allPages(companyB, 100);
    expect(b.map((p) => String(p.id))).toEqual([ids.b_base]);
  });

  it('paginación keyset: de a 1, cada base sale una sola vez y en orden', async () => {
    if (!ds) {
      return;
    }
    const one = await allPages(companyA, 1);
    expect(one.map((p) => String(p.id))).toEqual([ids.base1, ids.pan, ids.queso, ids.combo]);
    expect(one[0].presentations).toHaveLength(2);
    const last = await action.execute(companyA, { starting_after: Number(ids.combo) });
    expect(last).toEqual({ data: [], has_more: false, next_starting_after: null });
  });

  it('EQUIVALENCIA con GET /inventory en todos los negocios con datos (stock, precios, datos)', async () => {
    if (!ds) {
      return;
    }
    const companies = await ds.query<Array<{ company_id: string }>>(
      `SELECT company_id FROM products WHERE is_archived = false
        GROUP BY company_id ORDER BY count(*) DESC LIMIT 5`,
    );
    const findAll = new FindAllProductsAction(ds);
    for (const { company_id } of [...companies, { company_id: String(companyA) }]) {
      const companyId = Number(company_id);
      const ours = await allPages(companyId, 200);

      const inventory = (await findAll.execute(companyId, {})).filter(
        (p) =>
          Number((p as unknown as { owner_company_id: number }).owner_company_id) === companyId,
      );
      const stockById = new Map<string, number>();
      for (const p of inventory) {
        if (p.parent_id === null) {
          stockById.set(p.id, Number(p.stock));
        }
      }
      const expected = new Map(
        inventory
          .filter((p) => p.parent_id === null || stockById.has(p.parent_id))
          .map((p) => {
            const dto = toProductResponseDto(
              p,
              p.parent_id ? (stockById.get(p.parent_id) ?? null) : null,
            );
            return [dto.id, dto] as const;
          }),
      );

      const flat = ours.flatMap((b) => [
        b,
        ...b.presentations.map((c) => ({ ...c, parent_id: b.id })),
      ]);
      expect(flat.length).toBe(expected.size);
      for (const item of flat) {
        const ref = expected.get(item.id);
        expect(ref).toBeDefined();
        expect({
          id: item.id,
          name: item.name,
          stock: item.stock,
          sku: item.sku_code,
          bar: item.bar_code,
        }).toEqual({
          id: ref?.id,
          name: ref?.name,
          stock: ref?.stock_display,
          sku: ref?.sku_code,
          bar: ref?.bar_code,
        });
        expect(item.prices.map((p) => p.sale_price)).toEqual(ref?.prices.map((p) => p.sale_price));
        expect(item.category?.id ?? null).toBe(ref?.category?.id ?? null);
        expect(item.packaging?.value ?? null).toBe(ref?.packaging?.value ?? null);
        expect(item.created_at).toBe(ref?.created_at);
        if ('parent_id' in item) {
          expect(ref?.parent_id).toBe((item as { parent_id: number }).parent_id);
        }
      }
    }
  });

  it('ciclo de vida de la key contra la BD: emitir → autenticar → rotar → revocar', async () => {
    if (!ds) {
      return;
    }
    const subscriptions = new SubscriptionsService(ds.getRepository(Subscription));
    const management = new ApiKeysManagementService(ds, noNotify, configService);
    const authenticator = new ApiKeyAuthenticatorService(ds, subscriptions, configService);
    const actor = { user_id: ownerA, company_id: companyA };
    const authAs = (token: string, ip = IP) =>
      authenticator.authenticate({
        authorization: `Bearer ${token}`,
        ip,
        required_scope: 'products:read',
      });

    await expect(
      management.create(actor, {
        name: 'X',
        allowed_ips: [IP],
        expires_in_days: 30,
        password: 'mala',
      }),
    ).rejects.toMatchObject({ status: 403 });

    const created = await management.create(actor, {
      name: 'Tienda en línea',
      allowed_ips: ['203.0.113.0/24'],
      expires_in_days: 30,
      password: PASSWORD,
    });
    expect(created.token.startsWith('ppk_test_')).toBe(true);

    // En BD no queda la key ni su secreto.
    const stored: unknown = await ds.query(`SELECT * FROM api_keys WHERE id = $1`, [
      String(created.api_key.id),
    ]);
    expect(JSON.stringify(stored)).not.toContain(created.token.split('_')[3]);

    await expect(authAs(created.token)).resolves.toMatchObject({
      ok: true,
      client: { company_id: companyA, api_key_id: created.api_key.id },
    });
    await expect(authAs(created.token, '198.51.100.1')).resolves.toMatchObject({
      reason: 'ip_not_allowed',
    });

    // Rotar: ambas valen durante la gracia; la nueva ve el mismo negocio.
    const rotated = await management.rotate(actor, created.api_key.id, PASSWORD);
    await expect(authAs(rotated.token)).resolves.toMatchObject({
      ok: true,
      client: { company_id: companyA },
    });
    await expect(authAs(created.token)).resolves.toMatchObject({ ok: true });
    await expect(management.rotate(actor, created.api_key.id, PASSWORD)).rejects.toMatchObject({
      status: 409,
    });

    // Otro negocio no puede tocarla.
    await expect(
      management.revoke({ user_id: ownerA, company_id: companyB }, rotated.api_key.id),
    ).rejects.toMatchObject({
      status: 404,
    });

    await management.revoke(actor, rotated.api_key.id);
    await expect(authAs(rotated.token)).resolves.toMatchObject({ reason: 'revoked' });

    // Suscripción vencida → el negocio deja de exponer datos.
    await ds.query(
      `UPDATE subscriptions SET expires_at = now() - interval '1 minute' WHERE company_id = $1`,
      [String(companyA)],
    );
    await expect(authAs(created.token)).resolves.toMatchObject({ reason: 'business_inactive' });
    await ds.query(
      `UPDATE subscriptions SET expires_at = now() + interval '10 days' WHERE company_id = $1`,
      [String(companyA)],
    );

    const list = await management.list(companyA);
    expect(list.map((k) => k.status).sort()).toEqual(['active', 'revoked']);
  });
});

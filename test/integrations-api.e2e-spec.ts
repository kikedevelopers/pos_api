import { HttpStatus, type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import type { Server } from 'node:http';
import request from 'supertest';
import type { DataSource } from 'typeorm';

import { insertPrice, insertProduct, tryInitDataSource } from './helpers/e2e-db';

/**
 * E2E HTTP de la API de integraciones con el AppModule COMPLETO (todos los
 * guards globales: JWT, portal, suscripción, sucursal, roles, permisos,
 * throttler). Comprueba el cableado real, no solo las piezas:
 *
 *   - El dueño emite la key (con contraseña) y el tercero lee SU inventario.
 *   - La API pública NO acepta JWT y la app NO acepta API keys.
 *   - Key en la query, IP fuera de la lista, parámetros extra → rechazados.
 *   - Otro negocio no ve ni puede revocar la key; revocar corta al instante.
 *
 * Opt-in (igual que los demás e2e HTTP):
 *   RUN_INTEGRATIONS_E2E=1 pnpm test:e2e test/integrations-api.e2e-spec.ts
 * Requiere BD con migraciones, JWT_SECRET e INTEGRATIONS_API_KEY_PEPPER.
 */

const SHOULD_RUN = process.env.RUN_INTEGRATIONS_E2E === '1';
const describeIf = SHOULD_RUN ? describe : describe.skip;

interface Envelope<T> {
  success: boolean;
  payload: T;
}

const suffix = (): string => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const companyIdOf = (jwt: string): number => {
  const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8')) as {
    company_id: number;
  };
  return Number(payload.company_id);
};

describeIf('API de integraciones (e2e HTTP)', () => {
  let app: INestApplication;
  let http: Server;
  let ds: DataSource | null = null;

  const PASSWORD = 'PasswordSeguro123!';
  let tokenA = '';
  let tokenB = '';
  let companyA = 0;
  let apiKeyA = '';
  let apiKeyIdA = 0;
  const productIds: string[] = [];

  /**
   * Registra un dueño y devuelve su JWT. Si el registro exige activar la cuenta
   * por correo, se activa directo en la BD y se inicia sesión (el e2e no lee
   * correos).
   */
  const register = async (): Promise<string> => {
    const email = `integra-${suffix()}@pos.test`;
    const res = await request(http)
      .post('/api/v1/auth/register')
      .send({
        name: 'Owner',
        lastname: 'Integra',
        email,
        password: PASSWORD,
        company_name: `Integra ${suffix()}`,
      });
    expect(res.status).toBe(HttpStatus.CREATED);
    const payload = (res.body as Envelope<{ access_token?: string }>).payload;
    if (payload.access_token) {
      return payload.access_token;
    }
    await ds?.query(`UPDATE users SET activated_at = now() WHERE email = $1`, [email]);
    const login = await request(http)
      .post('/api/v1/auth/user')
      .send({ username: email, password: PASSWORD });
    expect(login.status).toBe(HttpStatus.OK);
    return (login.body as Envelope<{ access_token: string }>).payload.access_token;
  };

  const createKey = (jwt: string, body: Record<string, unknown>): request.Test =>
    request(http)
      .post('/api/v1/integrations/api-keys')
      .set('Authorization', `Bearer ${jwt}`)
      .send(body);

  const products = (key?: string, query = ''): request.Test => {
    const req = request(http).get(`/api/v1/integrations/v1/products${query}`);
    return key ? req.set('Authorization', `Bearer ${key}`) : req;
  };

  beforeAll(async () => {
    const { AppModule } = (await import('@/app.module')) as {
      AppModule: new (...args: unknown[]) => unknown;
    };
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    app.setGlobalPrefix('api/v1');
    await app.init();
    http = app.getHttpServer() as Server;
    ds = await tryInitDataSource();
    expect(ds).not.toBeNull();

    tokenA = await register();
    tokenB = await register();
    companyA = companyIdOf(tokenA);

    const db = ds as DataSource;
    const base = await insertProduct(db, companyA, { name: 'Café 500g', cost: 9000, stock: 7 });
    const child = await insertProduct(db, companyA, {
      name: 'Café 250g',
      cost: 5000,
      parentId: base,
    });
    await insertPrice(db, companyA, base, 18000, 9000, 0.5);
    productIds.push(base, child);
  });

  afterAll(async () => {
    if (ds) {
      await ds.destroy();
    }
    if (app) {
      await app.close();
    }
  });

  it('contraseña incorrecta → 403 INVALID_PASSWORD (la sesión sigue viva)', async () => {
    const res = await createKey(tokenA, {
      name: 'Tienda',
      allowed_ips: ['127.0.0.1'],
      expires_in_days: 30,
      password: 'mala',
    });
    expect(res.status).toBe(HttpStatus.FORBIDDEN);
    const list = await request(http)
      .get('/api/v1/integrations/api-keys')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(list.status).toBe(HttpStatus.OK);
  });

  it('sin IPs → 400', async () => {
    const res = await createKey(tokenA, {
      name: 'X',
      allowed_ips: [],
      expires_in_days: 30,
      password: PASSWORD,
    });
    expect(res.status).toBe(HttpStatus.BAD_REQUEST);
  });

  it('el dueño emite la key: la key completa viaja UNA vez', async () => {
    const res = await createKey(tokenA, {
      name: 'Tienda en línea',
      allowed_ips: ['127.0.0.1'],
      expires_in_days: 30,
      password: PASSWORD,
    });
    expect(res.status).toBe(HttpStatus.CREATED);
    const body = (res.body as Envelope<{ token: string; api_key: { id: number } }>).payload;
    expect(body.token).toMatch(/^ppk_test_/);
    apiKeyA = body.token;
    apiKeyIdA = body.api_key.id;

    const list = await request(http)
      .get('/api/v1/integrations/api-keys')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(JSON.stringify(list.body)).not.toContain(apiKeyA.split('_')[3]);
  });

  it('el tercero lee el inventario: respuesta cruda, anidada, no-store y con X-RateLimit', async () => {
    const res = await products(apiKeyA);
    expect(res.status).toBe(HttpStatus.OK);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-ratelimit-limit']).toBeDefined();
    const body = res.body as {
      success?: unknown;
      has_more: boolean;
      data: Array<{ id: number; presentations: Array<{ id: number }> }>;
    };
    expect(body.success).toBeUndefined();
    expect(body.has_more).toBe(false);
    expect(body.data.map((p) => p.id)).toEqual([Number(productIds[0])]);
    expect(body.data[0]?.presentations.map((p) => p.id)).toEqual([Number(productIds[1])]);
    expect(JSON.stringify(res.body)).not.toMatch(/"cost"|profit|margin|updated_at/);
  });

  it('sin key → 401; con el JWT del dueño → 401 (la API pública no acepta sesiones)', async () => {
    expect((await products()).status).toBe(HttpStatus.UNAUTHORIZED);
    expect((await products(tokenA)).status).toBe(HttpStatus.UNAUTHORIZED);
  });

  it('la API key NO sirve en la app (GET /inventory → 401)', async () => {
    const res = await request(http)
      .get('/api/v1/inventory')
      .set('Authorization', `Bearer ${apiKeyA}`);
    expect(res.status).toBe(HttpStatus.UNAUTHORIZED);
  });

  it('key en la query string → 401; parámetro desconocido → 400', async () => {
    expect((await products(undefined, `?api_key=${apiKeyA}`)).status).toBe(HttpStatus.UNAUTHORIZED);
    expect((await products(apiKeyA, '?company_id=1')).status).toBe(HttpStatus.BAD_REQUEST);
  });

  it('IP fuera de la lista → 401 con el mensaje genérico', async () => {
    const other = await createKey(tokenA, {
      name: 'Otra red',
      allowed_ips: ['203.0.113.7'],
      expires_in_days: 30,
      password: PASSWORD,
    });
    const key = (other.body as Envelope<{ token: string }>).payload.token;
    const res = await products(key);
    expect(res.status).toBe(HttpStatus.UNAUTHORIZED);
    expect(JSON.stringify(res.body)).toContain('API key inválida o no autorizada');
  });

  it('otro negocio: su key no ve lo de A y no puede revocar la key de A', async () => {
    const res = await createKey(tokenB, {
      name: 'B',
      allowed_ips: ['127.0.0.1'],
      expires_in_days: 30,
      password: PASSWORD,
    });
    const keyB = (res.body as Envelope<{ token: string }>).payload.token;
    const list = await products(keyB);
    expect(list.status).toBe(HttpStatus.OK);
    expect((list.body as { data: unknown[] }).data).toEqual([]);

    const revoke = await request(http)
      .post(`/api/v1/integrations/api-keys/${apiKeyIdA}/revoke`)
      .set('Authorization', `Bearer ${tokenB}`);
    expect(revoke.status).toBe(HttpStatus.NOT_FOUND);
  });

  it('el uso queda auditado (aceptados y rechazados), sin la key', async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const res = await request(http)
      .get(`/api/v1/integrations/api-keys/${apiKeyIdA}/usage`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(res.status).toBe(HttpStatus.OK);
    const events = (res.body as Envelope<Array<{ outcome: string; path: string }>>).payload;
    expect(
      events.some((e) => e.outcome === 'ok' && e.path === '/api/v1/integrations/v1/products'),
    ).toBe(true);
    expect(JSON.stringify(events)).not.toContain('ppk_');
  });

  it('revocar corta el acceso al instante', async () => {
    const res = await request(http)
      .post(`/api/v1/integrations/api-keys/${apiKeyIdA}/revoke`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(res.status).toBe(HttpStatus.OK);
    expect((await products(apiKeyA)).status).toBe(HttpStatus.UNAUTHORIZED);
  });
});

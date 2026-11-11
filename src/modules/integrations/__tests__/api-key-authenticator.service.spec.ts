import type { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';

import type { IntegrationsConfig } from '@/config/integrations.config';
import type { SubscriptionsService } from '@/modules/subscriptions/subscriptions.service';

import { generateApiKey, hashApiKeySecret } from '../internal/api-key-token';
import {
  ApiKeyAuthenticatorService,
  extractBearer,
} from '../services/api-key-authenticator.service';

const PEPPER = 'x'.repeat(48);
const IP = '203.0.113.7';
const DAY = 86_400_000;

const baseConfig: IntegrationsConfig = {
  enabled: true,
  apiKeyPepper: PEPPER,
  rateLimitPerMinute: 3,
  maxFailedAuthPerIp: 3,
  failedAuthWindowMs: 60_000,
  usageRetentionDays: 90,
  keyEnvironment: 'live',
};

function makeRow(key: ReturnType<typeof generateApiKey>, over: Record<string, unknown> = {}) {
  return {
    id: '7',
    company_id: '42',
    key_id: key.key_id,
    secret_hash: hashApiKeySecret(PEPPER, key.key_id, key.secret),
    environment: 'live',
    scopes: ['products:read'],
    allowed_ips: ['203.0.113.0/24'],
    expires_at: new Date(Date.now() + 30 * DAY),
    revoked_at: null,
    is_branch: false,
    branches_enabled: true,
    membership_active: true,
    ...over,
  };
}

function setup(opts: {
  rows?: unknown[];
  subscription?: { expires_at: Date } | null;
  config?: Partial<IntegrationsConfig>;
}) {
  const query = jest.fn().mockResolvedValue(opts.rows ?? []);
  const findApplicable = jest
    .fn()
    .mockResolvedValue(
      opts.subscription === undefined
        ? { expires_at: new Date(Date.now() + DAY) }
        : opts.subscription,
    );
  const service = new ApiKeyAuthenticatorService(
    { query } as unknown as DataSource,
    { findApplicable } as unknown as SubscriptionsService,
    {
      getOrThrow: () => ({ ...baseConfig, ...opts.config }),
    } as unknown as ConfigService,
  );
  return { service, query, findApplicable };
}

const auth = (token: string | undefined, ip = IP) => ({
  authorization: token === undefined ? undefined : `Bearer ${token}`,
  ip,
  required_scope: 'products:read' as const,
});

describe('ApiKeyAuthenticatorService', () => {
  const key = generateApiKey('live');

  it('key válida → ok con el negocio de la KEY y el estado del límite', async () => {
    const { service, query } = setup({ rows: [makeRow(key)] });
    const result = await service.authenticate(auth(key.token));
    expect(result).toEqual({
      ok: true,
      client: { api_key_id: 7, company_id: 42, key_id: key.key_id, scopes: ['products:read'] },
      rate: { limit: 3, remaining: 2, reset_in_ms: expect.any(Number) as number },
    });
    // Busca por key_id (parametrizado), nunca por la key completa.
    expect(query).toHaveBeenCalledWith(expect.stringContaining('WHERE k.key_id = $1'), [
      key.key_id,
    ]);
  });

  it('API apagada (sin pepper) → disabled sin tocar la BD', async () => {
    const { service, query } = setup({ config: { enabled: false } });
    await expect(service.authenticate(auth(key.token))).resolves.toMatchObject({
      ok: false,
      reason: 'disabled',
    });
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    ['sin header', undefined],
    ['basura', 'hola'],
    ['key de otro ambiente', generateApiKey('test').token],
  ])('formato inválido (%s) → malformed sin tocar la BD', async (_l, token) => {
    const { service, query } = setup({ rows: [makeRow(key)] });
    await expect(service.authenticate(auth(token))).resolves.toMatchObject({
      ok: false,
      reason: 'malformed',
      known_key: null,
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('key_id inexistente → unknown_key, sin key conocida que auditar', async () => {
    const { service } = setup({ rows: [] });
    await expect(service.authenticate(auth(key.token))).resolves.toEqual({
      ok: false,
      reason: 'unknown_key',
      known_key: null,
    });
  });

  it('secreto incorrecto → invalid_secret (y se audita en su key)', async () => {
    const other = generateApiKey('live');
    const forged = `ppk_live_${key.key_id}_${other.secret}`;
    const { service } = setup({ rows: [makeRow(key)] });
    await expect(service.authenticate(auth(forged))).resolves.toEqual({
      ok: false,
      reason: 'invalid_secret',
      known_key: { api_key_id: 7, company_id: 42 },
    });
  });

  it('fila de otro ambiente → invalid_secret aunque el hash coincida', async () => {
    const { service } = setup({ rows: [makeRow(key, { environment: 'test' })] });
    await expect(service.authenticate(auth(key.token))).resolves.toMatchObject({
      reason: 'invalid_secret',
    });
  });

  it('con otro pepper el mismo token ya no vale (rotar el pepper = pánico)', async () => {
    const { service } = setup({
      rows: [makeRow(key)],
      config: { apiKeyPepper: 'y'.repeat(48) },
    });
    await expect(service.authenticate(auth(key.token))).resolves.toMatchObject({
      reason: 'invalid_secret',
    });
  });

  it.each([
    ['revocada', { revoked_at: new Date() }, 'revoked'],
    ['vencida', { expires_at: new Date(Date.now() - 1000) }, 'expired'],
    ['vence justo ahora', { expires_at: new Date(Date.now()) }, 'expired'],
    ['sin el scope', { scopes: ['orders:read'] }, 'insufficient_scope'],
    ['scopes corruptos', { scopes: null }, 'insufficient_scope'],
    ['IP fuera de la lista', { allowed_ips: ['198.51.100.0/24'] }, 'ip_not_allowed'],
    ['lista de IPs vacía', { allowed_ips: [] }, 'ip_not_allowed'],
    ['sucursal suspendida', { is_branch: true, membership_active: false }, 'business_inactive'],
    [
      'sucursales deshabilitadas',
      { is_branch: true, branches_enabled: false },
      'business_inactive',
    ],
    [
      'sucursal sin dueño',
      { is_branch: true, branches_enabled: null, membership_active: null },
      'business_inactive',
    ],
  ])('%s → %s', async (_l, over, reason) => {
    const { service } = setup({ rows: [makeRow(key, over)] });
    await expect(service.authenticate(auth(key.token))).resolves.toMatchObject({
      ok: false,
      reason,
      known_key: { api_key_id: 7, company_id: 42 },
    });
  });

  it('sucursal activa → ok', async () => {
    const { service } = setup({ rows: [makeRow(key, { is_branch: true })] });
    await expect(service.authenticate(auth(key.token))).resolves.toMatchObject({ ok: true });
  });

  it('sin suscripción → business_inactive', async () => {
    const { service } = setup({ rows: [makeRow(key)], subscription: null });
    await expect(service.authenticate(auth(key.token))).resolves.toMatchObject({
      reason: 'business_inactive',
    });
  });

  it('suscripción vencida → business_inactive', async () => {
    const { service, findApplicable } = setup({
      rows: [makeRow(key)],
      subscription: { expires_at: new Date(Date.now() - 1000) },
    });
    await expect(service.authenticate(auth(key.token))).resolves.toMatchObject({
      reason: 'business_inactive',
    });
    expect(findApplicable).toHaveBeenCalledWith(42);
  });

  it('límite por key: pasado el máximo → rate_limited con retry_after', async () => {
    const { service } = setup({ rows: [makeRow(key)] });
    for (let i = 0; i < 3; i += 1) {
      await expect(service.authenticate(auth(key.token))).resolves.toMatchObject({ ok: true });
    }
    await expect(service.authenticate(auth(key.token))).resolves.toMatchObject({
      ok: false,
      reason: 'rate_limited',
      retry_after_ms: expect.any(Number) as number,
    });
  });

  it('anti fuerza bruta: tras N fallos la IP queda bloqueada, aun con una key buena', async () => {
    const { service, query } = setup({ rows: [makeRow(key)] });
    for (let i = 0; i < 3; i += 1) {
      await service.authenticate(auth('basura'));
    }
    query.mockClear();
    await expect(service.authenticate(auth(key.token))).resolves.toMatchObject({
      ok: false,
      reason: 'ip_blocked',
      retry_after_ms: expect.any(Number) as number,
    });
    expect(query).not.toHaveBeenCalled();
    // Otra IP no se ve afectada.
    await expect(service.authenticate(auth(key.token, '203.0.113.9'))).resolves.toMatchObject({
      ok: true,
    });
  });

  it('un acierto NO reinicia los fallos de la IP', async () => {
    const { service } = setup({ rows: [makeRow(key)], config: { rateLimitPerMinute: 100 } });
    await service.authenticate(auth('basura'));
    await service.authenticate(auth('basura'));
    await expect(service.authenticate(auth(key.token))).resolves.toMatchObject({ ok: true });
    await service.authenticate(auth('basura'));
    await expect(service.authenticate(auth(key.token))).resolves.toMatchObject({
      reason: 'ip_blocked',
    });
  });

  it('los rechazos de scope/negocio/límite NO cuentan como fallo de credencial', async () => {
    const { service } = setup({ rows: [makeRow(key, { scopes: ['x'] })] });
    for (let i = 0; i < 5; i += 1) {
      await expect(service.authenticate(auth(key.token))).resolves.toMatchObject({
        reason: 'insufficient_scope',
      });
    }
  });
});

describe('extractBearer', () => {
  it('extrae el token de "Bearer <token>"', () => {
    expect(extractBearer('Bearer abc')).toBe('abc');
  });

  it.each([
    undefined,
    '',
    'abc',
    'bearer abc',
    'Bearer  abc',
    'Bearer abc def',
    'Basic abc',
    `Bearer ${'a'.repeat(300)}`,
  ])('rechaza %p', (header) => {
    expect(extractBearer(header)).toBeUndefined();
  });
});

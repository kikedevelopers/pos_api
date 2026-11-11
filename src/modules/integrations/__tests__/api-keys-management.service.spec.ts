import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import * as argon2 from 'argon2';
import type { DataSource } from 'typeorm';

import type { IntegrationsConfig } from '@/config/integrations.config';

import type { CreateApiKeyDto } from '../dto/manage-api-key.dto';
import { ApiKey } from '../entities/api-key.entity';
import { hashApiKeySecret, parseApiKey } from '../internal/api-key-token';
import type { ApiKeyActivityNotifierService } from '../services/api-key-activity-notifier.service';
import {
  ApiKeysManagementService,
  MAX_ACTIVE_API_KEYS,
  ROTATION_GRACE_MS,
} from '../services/api-keys-management.service';

const PEPPER = 'z'.repeat(48);
const PASSWORD = 'PasswordSeguro123!';
const DAY = 86_400_000;
const ACTOR = { user_id: 5, company_id: 42 };

const config: IntegrationsConfig = {
  enabled: true,
  apiKeyPepper: PEPPER,
  rateLimitPerMinute: 60,
  maxFailedAuthPerIp: 10,
  failedAuthWindowMs: 60_000,
  usageRetentionDays: 90,
  keyEnvironment: 'live',
};

let passwordHash = '';
beforeAll(async () => {
  passwordHash = await argon2.hash(PASSWORD, {
    type: argon2.argon2id,
    memoryCost: 1024,
    timeCost: 1,
  });
});

function existingKey(over: Partial<ApiKey> = {}): ApiKey {
  return {
    id: '7',
    company_id: '42',
    name: 'Tienda',
    key_id: 'AAAAAAAAAAAAAAAA',
    secret_hash: 'h'.repeat(64),
    secret_hint: 'wxyz',
    environment: 'live',
    scopes: ['products:read'],
    allowed_ips: ['203.0.113.7'],
    expires_at: new Date(Date.now() + 80 * DAY),
    last_used_at: null,
    last_used_ip: null,
    revoked_at: null,
    revoked_by_user_id: null,
    rotated_to_api_key_id: null,
    created_by_user_id: '5',
    created_at: new Date(Date.now() - 10 * DAY),
    updated_at: new Date(),
    ...over,
  };
}

function setup(
  opts: {
    activeCount?: number;
    findOne?: ApiKey | null;
    userHash?: string | null;
    enabled?: boolean;
  } = {},
) {
  const saved: ApiKey[] = [];
  const updates: Array<{ where: unknown; patch: Partial<ApiKey> }> = [];
  const manager = {
    query: jest.fn((sql: string): Promise<unknown[]> => {
      if (sql.includes('FROM users')) {
        return Promise.resolve(
          opts.userHash === null ? [] : [{ password: opts.userHash ?? passwordHash }],
        );
      }
      if (sql.includes('count(*)')) {
        return Promise.resolve([{ n: String(opts.activeCount ?? 0) }]);
      }
      return Promise.resolve([]);
    }),
    create: jest.fn((_e: unknown, input: Partial<ApiKey>) => ({ ...input }) as ApiKey),
    save: jest.fn((_e: unknown, entity: ApiKey) => {
      const result = {
        ...entity,
        id: entity.id ?? String(100 + saved.length),
        created_at: entity.created_at ?? new Date(),
        updated_at: new Date(),
      };
      saved.push(result);
      return Promise.resolve(result);
    }),
    findOne: jest.fn(() => Promise.resolve(opts.findOne ?? null)),
    update: jest.fn((_e: unknown, where: unknown, patch: Partial<ApiKey>) => {
      updates.push({ where, patch });
      return Promise.resolve();
    }),
  };
  const managerFind = jest.fn().mockResolvedValue([]);
  const dataSource = {
    transaction: jest.fn((cb: (m: typeof manager) => unknown) => Promise.resolve(cb(manager))),
    manager: {
      find: managerFind,
      findOne: jest.fn(() => Promise.resolve(opts.findOne ?? null)),
    },
  } as unknown as DataSource;
  const notify = jest.fn().mockResolvedValue(true);
  const service = new ApiKeysManagementService(
    dataSource,
    { notify } as unknown as ApiKeyActivityNotifierService,
    {
      getOrThrow: () => ({ ...config, enabled: opts.enabled ?? true }),
    } as unknown as ConfigService,
  );
  return { service, manager, managerFind, notify, saved, updates };
}

const createDto = (over: Partial<CreateApiKeyDto> = {}): CreateApiKeyDto => ({
  name: '  Tienda en línea  ',
  allowed_ips: ['203.0.113.7', '198.51.100.0/24'],
  expires_in_days: 90,
  password: PASSWORD,
  ...over,
});

describe('ApiKeysManagementService.create', () => {
  it('emite la key: devuelve el token UNA vez y persiste solo el HMAC', async () => {
    const { service, saved, notify } = setup();
    const before = Date.now();
    const result = await service.create(ACTOR, createDto());

    const parsed = parseApiKey(result.token, 'live');
    if (!parsed) {
      throw new Error('token con formato inválido');
    }
    const row = saved[0];
    expect(row.company_id).toBe('42');
    expect(row.created_by_user_id).toBe('5');
    expect(row.name).toBe('Tienda en línea');
    expect(row.key_id).toBe(parsed.key_id);
    expect(row.secret_hash).toBe(hashApiKeySecret(PEPPER, parsed.key_id, parsed.secret));
    expect(row.secret_hint).toBe(parsed.secret.slice(-4));
    expect(JSON.stringify(row)).not.toContain(parsed.secret);
    expect(row.scopes).toEqual(['products:read']);
    expect(row.allowed_ips).toEqual(['203.0.113.7', '198.51.100.0/24']);
    expect(row.expires_at.getTime()).toBeGreaterThanOrEqual(before + 90 * DAY);
    expect(row.expires_at.getTime()).toBeLessThanOrEqual(Date.now() + 90 * DAY);

    // La respuesta de la key NO trae el secreto ni el hash.
    expect(JSON.stringify(result.api_key)).not.toContain(parsed.secret);
    expect(JSON.stringify(result.api_key)).not.toContain(row.secret_hash);
    expect(result.api_key.masked_key).toBe(`ppk_live_${parsed.key_id}_••••${row.secret_hint}`);
    expect(result.api_key.status).toBe('active');

    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'created', company_id: 42, actor_user_id: 5 }),
    );
  });

  it('contraseña incorrecta → 403 INVALID_PASSWORD y no crea nada', async () => {
    const { service, saved, notify } = setup();
    const error = await service
      .create(ACTOR, createDto({ password: 'otra' }))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).getResponse()).toMatchObject({
      payload: { code: 'INVALID_PASSWORD' },
    });
    expect(saved).toHaveLength(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it('usuario sin hash (no es owner) → 403', async () => {
    const { service } = setup({ userHash: null });
    await expect(service.create(ACTOR, createDto())).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('hash corrupto en BD → 403 (no 500)', async () => {
    const { service } = setup({ userHash: 'no-es-un-hash' });
    await expect(service.create(ACTOR, createDto())).rejects.toBeInstanceOf(ForbiddenException);
  });

  it.each([
    ['sin IPs', { allowed_ips: [] }],
    ['IP inválida', { allowed_ips: ['hola'] }],
    ['rango demasiado amplio', { allowed_ips: ['0.0.0.0/0'] }],
    ['nombre vacío', { name: '   ' }],
  ])('%s → 400 antes de pedir la contraseña', async (_l, over) => {
    const { service, manager } = setup();
    await expect(service.create(ACTOR, createDto(over))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(manager.query).not.toHaveBeenCalled();
  });

  it(`con ${MAX_ACTIVE_API_KEYS} keys activas → 409 (serializado con advisory lock)`, async () => {
    const { service, manager, saved } = setup({ activeCount: MAX_ACTIVE_API_KEYS });
    await expect(service.create(ACTOR, createDto())).rejects.toBeInstanceOf(ConflictException);
    expect(manager.query).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock($1, $2)', [0x7a1, 42]);
    expect(saved).toHaveLength(0);
  });

  it('API apagada → 503', async () => {
    const { service } = setup({ enabled: false });
    await expect(service.create(ACTOR, createDto())).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});

describe('ApiKeysManagementService.rotate', () => {
  it('emite una key nueva con la misma config y deja la vieja 24 h', async () => {
    const current = existingKey();
    const { service, saved, updates, notify } = setup({ findOne: current });
    const result = await service.rotate(ACTOR, 7, PASSWORD);

    const next = saved[0];
    expect(next.name).toBe('Tienda');
    expect(next.allowed_ips).toEqual(['203.0.113.7']);
    expect(next.key_id).not.toBe(current.key_id);
    // Misma vigencia original (90 días desde ahora).
    expect(next.expires_at.getTime()).toBeGreaterThan(Date.now() + 89 * DAY);
    expect(parseApiKey(result.token, 'live')?.key_id).toBe(next.key_id);

    expect(updates).toHaveLength(1);
    expect(updates[0].where).toEqual({ id: '7', company_id: '42' });
    const grace = (updates[0].patch.expires_at as Date).getTime();
    expect(grace).toBeLessThanOrEqual(Date.now() + ROTATION_GRACE_MS);
    expect(grace).toBeGreaterThan(Date.now() + ROTATION_GRACE_MS - 5_000);
    expect(updates[0].patch.rotated_to_api_key_id).toBe(String(result.api_key.id));
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'rotated' }));
  });

  it('si la vieja vencía antes de 24 h, conserva su vencimiento (no se alarga)', async () => {
    const soon = new Date(Date.now() + 60_000);
    const { service, updates } = setup({ findOne: existingKey({ expires_at: soon }) });
    await service.rotate(ACTOR, 7, PASSWORD);
    expect((updates[0].patch.expires_at as Date).getTime()).toBe(soon.getTime());
  });

  it('key ya rotada → 409', async () => {
    const { service } = setup({ findOne: existingKey({ rotated_to_api_key_id: '9' }) });
    await expect(service.rotate(ACTOR, 7, PASSWORD)).rejects.toBeInstanceOf(ConflictException);
  });

  it.each([
    ['revocada', { revoked_at: new Date() }],
    ['vencida', { expires_at: new Date(Date.now() - 1) }],
  ])('key %s → 409', async (_l, over) => {
    const { service } = setup({ findOne: existingKey(over) });
    await expect(service.rotate(ACTOR, 7, PASSWORD)).rejects.toBeInstanceOf(ConflictException);
  });

  it('key de OTRO negocio (o inexistente) → 404', async () => {
    const { service, manager } = setup({ findOne: null });
    await expect(service.rotate(ACTOR, 7, PASSWORD)).rejects.toBeInstanceOf(NotFoundException);
    expect(manager.findOne).toHaveBeenCalledWith(ApiKey, {
      where: { id: '7', company_id: '42' },
      lock: { mode: 'pessimistic_write' },
    });
  });

  it('contraseña incorrecta → 403', async () => {
    const { service, saved } = setup({ findOne: existingKey() });
    await expect(service.rotate(ACTOR, 7, 'mala')).rejects.toBeInstanceOf(ForbiddenException);
    expect(saved).toHaveLength(0);
  });
});

describe('ApiKeysManagementService.revoke', () => {
  it('revoca sin pedir contraseña (cortar siempre es fácil) y avisa', async () => {
    const { service, saved, manager, notify } = setup({ findOne: existingKey() });
    const result = await service.revoke(ACTOR, 7);
    expect(result.status).toBe('revoked');
    expect(saved[0].revoked_by_user_id).toBe('5');
    expect(saved[0].revoked_at).toBeInstanceOf(Date);
    expect(manager.query).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'revoked' }));
  });

  it('idempotente: revocar una ya revocada no la re-fecha', async () => {
    const revokedAt = new Date('2026-11-01T00:00:00Z');
    const { service, saved } = setup({ findOne: existingKey({ revoked_at: revokedAt }) });
    const result = await service.revoke(ACTOR, 7);
    expect(saved).toHaveLength(0);
    expect(result.revoked_at).toBe(revokedAt.toISOString());
  });

  it('key de otro negocio → 404', async () => {
    const { service } = setup({ findOne: null });
    await expect(service.revoke(ACTOR, 7)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('ApiKeysManagementService.updateAllowedIps', () => {
  it('cambia las IPs (normalizadas) con contraseña y avisa', async () => {
    const { service, saved, notify } = setup({ findOne: existingKey() });
    const result = await service.updateAllowedIps(ACTOR, 7, {
      allowed_ips: ['192.0.2.1/32', '192.0.2.1'],
      password: PASSWORD,
    });
    expect(saved[0].allowed_ips).toEqual(['192.0.2.1']);
    expect(result.allowed_ips).toEqual(['192.0.2.1']);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ips_updated' }));
  });

  it('IPs inválidas → 400', async () => {
    const { service } = setup({ findOne: existingKey() });
    await expect(
      service.updateAllowedIps(ACTOR, 7, { allowed_ips: [], password: PASSWORD }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('contraseña incorrecta → 403', async () => {
    const { service, saved } = setup({ findOne: existingKey() });
    await expect(
      service.updateAllowedIps(ACTOR, 7, { allowed_ips: ['192.0.2.1'], password: 'x' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(saved).toHaveLength(0);
  });

  it('key revocada → 409', async () => {
    const { service } = setup({ findOne: existingKey({ revoked_at: new Date() }) });
    await expect(
      service.updateAllowedIps(ACTOR, 7, { allowed_ips: ['192.0.2.1'], password: PASSWORD }),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('ApiKeysManagementService.list / listUsage', () => {
  it('lista solo las del negocio y sin secretos', async () => {
    const { service, managerFind } = setup();
    managerFind.mockResolvedValue([
      existingKey(),
      existingKey({ id: '8', revoked_at: new Date() }),
      existingKey({ id: '9', expires_at: new Date(Date.now() - 1) }),
    ]);
    const list = await service.list(42);
    expect(managerFind).toHaveBeenCalledWith(ApiKey, {
      where: { company_id: '42' },
      order: { created_at: 'DESC', id: 'DESC' },
    });
    expect(list.map((k) => k.status)).toEqual(['active', 'revoked', 'expired']);
    expect(JSON.stringify(list)).not.toContain('h'.repeat(64));
  });

  it('uso de una key de otro negocio → 404', async () => {
    const { service } = setup({ findOne: null });
    await expect(service.listUsage(42, 7)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('uso: eventos más recientes primero, acotado a 200', async () => {
    const { service, managerFind } = setup({ findOne: existingKey() });
    managerFind.mockResolvedValue([
      {
        id: '1',
        ip: '203.0.113.7',
        method: 'GET',
        path: '/integrations/v1/products',
        status_code: 200,
        outcome: 'ok',
        duration_ms: 12,
        created_at: new Date('2026-11-11T10:00:00Z'),
      },
    ]);
    const events = await service.listUsage(42, 7, 9999);
    expect(events).toEqual([
      {
        id: 1,
        ip: '203.0.113.7',
        method: 'GET',
        path: '/integrations/v1/products',
        status_code: 200,
        outcome: 'ok',
        duration_ms: 12,
        created_at: '2026-11-11T10:00:00.000Z',
      },
    ]);
    expect((managerFind.mock.calls[0] as unknown[])[1]).toMatchObject({
      where: { api_key_id: '7', company_id: '42' },
      take: 200,
    });
  });
});

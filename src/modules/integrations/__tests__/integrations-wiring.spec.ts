import { GUARDS_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';

import { IS_PUBLIC_KEY } from '@/common/decorators/public.decorator';
import { RAW_RESPONSE_KEY } from '@/common/decorators/raw-response.decorator';
import { ROLES_KEY } from '@/common/decorators/roles.decorator';
import type { MailService } from '@/modules/mail/mail.service';
import { renderApiKeyActivityEmail } from '@/modules/mail/templates/template-catalog';

import { ApiKeysController } from '../controllers/api-keys.controller';
import { IntegrationProductsController } from '../controllers/integration-products.controller';
import { CreateApiKeyDto } from '../dto/manage-api-key.dto';
import { IntegrationProductsQueryDto } from '../dto/integration-products-query.dto';
import { API_KEY_SCOPE_KEY, ApiKeyGuard } from '../guards/api-key.guard';
import { IntegrationsScheduler } from '../integrations.scheduler';
import { ApiKeyActivityNotifierService } from '../services/api-key-activity-notifier.service';
import { ApiKeyUsageRecorderService } from '../services/api-key-usage-recorder.service';

describe('Cableado de los endpoints', () => {
  const handler = Object.getOwnPropertyDescriptor(IntegrationProductsController.prototype, 'list')
    ?.value as object;

  it('GET /integrations/v1/products: público para el JWT, con ApiKeyGuard, scope y respuesta cruda', () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBe(true);
    expect(Reflect.getMetadata(RAW_RESPONSE_KEY, handler)).toBe(true);
    expect(Reflect.getMetadata(API_KEY_SCOPE_KEY, handler)).toBe('products:read');
    expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([ApiKeyGuard]);
  });

  it('la gestión de keys es SOLO del dueño y nunca pública', () => {
    expect(Reflect.getMetadata(ROLES_KEY, ApiKeysController)).toEqual(['owner']);
    for (const name of [
      'list',
      'create',
      'rotate',
      'updateAllowedIps',
      'revoke',
      'usage',
    ] as const) {
      const method = Object.getOwnPropertyDescriptor(ApiKeysController.prototype, name)
        ?.value as object;
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, method)).toBeUndefined();
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, ApiKeysController)).toBeUndefined();
    }
  });
});

describe('DTOs', () => {
  const errorsOf = async (cls: new () => object, plain: object): Promise<string[]> =>
    (
      await validate(plainToInstance(cls, plain), { whitelist: true, forbidNonWhitelisted: true })
    ).map((e) => e.property);

  it('CreateApiKeyDto válido', async () => {
    await expect(
      errorsOf(CreateApiKeyDto, {
        name: 'Tienda',
        allowed_ips: ['1.2.3.4'],
        expires_in_days: 365,
        password: 'x',
      }),
    ).resolves.toEqual([]);
  });

  it.each([
    ['vigencia no permitida', { expires_in_days: 400 }, 'expires_in_days'],
    ['sin vigencia', { expires_in_days: undefined }, 'expires_in_days'],
    ['sin contraseña', { password: '' }, 'password'],
    ['sin IPs', { allowed_ips: [] }, 'allowed_ips'],
    ['IPs no texto', { allowed_ips: [1] }, 'allowed_ips'],
    ['nombre largo', { name: 'x'.repeat(81) }, 'name'],
    ['campo extra (company_id)', { company_id: 9 }, 'company_id'],
  ])('CreateApiKeyDto: %s', async (_l, over, prop) => {
    const errors = await errorsOf(CreateApiKeyDto, {
      name: 'Tienda',
      allowed_ips: ['1.2.3.4'],
      expires_in_days: 90,
      password: 'x',
      ...over,
    });
    expect(errors).toContain(prop);
  });

  it('query: limit/starting_after válidos', async () => {
    await expect(
      errorsOf(IntegrationProductsQueryDto, { limit: '50', starting_after: '10' }),
    ).resolves.toEqual([]);
    await expect(errorsOf(IntegrationProductsQueryDto, {})).resolves.toEqual([]);
  });

  it.each([
    [{ limit: '0' }, 'limit'],
    [{ limit: '201' }, 'limit'],
    [{ limit: 'abc' }, 'limit'],
    [{ starting_after: '-1' }, 'starting_after'],
    [{ starting_after: '1.5' }, 'starting_after'],
    [{ company_id: '9' }, 'company_id'],
  ])('query inválida %p', async (plain, prop) => {
    await expect(errorsOf(IntegrationProductsQueryDto, plain)).resolves.toContain(prop);
  });
});

describe('ApiKeyUsageRecorderService', () => {
  const event = {
    api_key_id: 7,
    company_id: 42,
    ip: '203.0.113.7',
    method: 'GET',
    path: '/integrations/v1/products',
    status_code: 200,
    outcome: 'ok' as const,
    duration_ms: 8,
  };

  it('inserta el evento y actualiza last_used (como mucho 1 vez por minuto)', async () => {
    const query = jest.fn().mockResolvedValue([]);
    await new ApiKeyUsageRecorderService({ query } as unknown as DataSource).record(event);
    expect(query).toHaveBeenCalledTimes(2);
    expect((query.mock.calls[0] as unknown[])[0]).toContain('INSERT INTO api_key_usage_events');
    expect((query.mock.calls[0] as unknown[])[1]).toEqual([
      '7',
      '42',
      '203.0.113.7',
      'GET',
      '/integrations/v1/products',
      200,
      'ok',
      8,
    ]);
    expect((query.mock.calls[1] as unknown[])[0]).toContain("interval '1 minute'");
  });

  it('un rechazo no toca last_used', async () => {
    const query = jest.fn().mockResolvedValue([]);
    await new ApiKeyUsageRecorderService({ query } as unknown as DataSource).record({
      ...event,
      outcome: 'ip_not_allowed',
      status_code: 401,
    });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('nunca lanza (la auditoría no tumba la respuesta)', async () => {
    const query = jest.fn().mockRejectedValue(new Error('db down'));
    await expect(
      new ApiKeyUsageRecorderService({ query } as unknown as DataSource).record(event),
    ).resolves.toBeUndefined();
  });

  it('recorta campos largos a lo que cabe en la columna', async () => {
    const query = jest.fn().mockResolvedValue([]);
    await new ApiKeyUsageRecorderService({ query } as unknown as DataSource).record({
      ...event,
      outcome: 'revoked',
      path: '/x'.repeat(300),
    });
    expect(((query.mock.calls[0] as unknown[])[1] as string[])[4]).toHaveLength(200);
  });
});

describe('IntegrationsScheduler', () => {
  const config = { getOrThrow: () => ({ usageRetentionDays: 90 }) } as unknown as ConfigService;

  it('purga los eventos más viejos que la retención', async () => {
    const query = jest.fn().mockResolvedValue([[], 12]);
    const deleted = await new IntegrationsScheduler(
      { query } as unknown as DataSource,
      config,
    ).purgeOldUsage();
    expect(deleted).toBe(12);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM api_key_usage_events'),
      [90],
    );
  });

  it('un fallo de BD no tumba el cron', async () => {
    const query = jest.fn().mockRejectedValue(new Error('x'));
    await expect(
      new IntegrationsScheduler({ query } as unknown as DataSource, config).purgeOldUsage(),
    ).resolves.toBe(0);
  });
});

describe('Aviso por correo de actividad de API key', () => {
  it('la plantilla identifica negocio y key enmascarada, y trae el "¿No fuiste tú?"', async () => {
    const email = await renderApiKeyActivityEmail({
      kind: 'created',
      company_name: 'Esencia & Grano',
      key_name: 'Tienda',
      masked_key: 'ppk_live_ABC_••••wxyz',
      occurred_at_label: '11/11/2026 a las 03:41 PM',
    });
    expect(email.subject).toBe('Se creó una API key de Esencia & Grano en PlacePOS');
    expect(email.text).toContain('ppk_live_ABC_••••wxyz');
    expect(email.text).toContain('¿No fuiste tú?');
  });

  it.each([
    ['rotated', 'Se rotó una API key'],
    ['revoked', 'Se revocó una API key'],
    ['ips_updated', 'Cambiaron las IPs de una API key'],
  ] as const)('asunto de %s', async (kind, subject) => {
    const email = await renderApiKeyActivityEmail({
      kind,
      company_name: 'N',
      key_name: 'K',
      masked_key: 'm',
      occurred_at_label: 'hoy',
    });
    expect(email.subject.startsWith(subject)).toBe(true);
  });

  function notifier(opts: { enabled?: boolean; rows?: unknown[]; sendFails?: boolean }) {
    const send = opts.sendFails
      ? jest.fn().mockRejectedValue(new Error('smtp'))
      : jest.fn().mockResolvedValue({});
    const service = new ApiKeyActivityNotifierService(
      {
        query: jest
          .fn()
          .mockResolvedValue(opts.rows ?? [{ email: 'dueno@x.test', company_name: 'N' }]),
      } as unknown as DataSource,
      { isEnabled: () => opts.enabled ?? true, send } as unknown as MailService,
    );
    return { service, send };
  }
  const input = {
    kind: 'created' as const,
    company_id: 42,
    actor_user_id: 5,
    key_name: 'K',
    masked_key: 'm',
  };

  it('envía al correo del dueño', async () => {
    const { service, send } = notifier({});
    await expect(service.notify(input)).resolves.toBe(true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: 'dueno@x.test' }));
  });

  it('sin proveedor de correo o sin usuario → false, sin lanzar', async () => {
    await expect(notifier({ enabled: false }).service.notify(input)).resolves.toBe(false);
    await expect(notifier({ rows: [] }).service.notify(input)).resolves.toBe(false);
  });

  it('proveedor caído → false, sin lanzar', async () => {
    await expect(notifier({ sendFails: true }).service.notify(input)).resolves.toBe(false);
  });
});

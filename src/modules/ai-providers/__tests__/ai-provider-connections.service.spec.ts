import {
  BadRequestException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import {
  AiProviderConnectionsService,
  HEALTH_INCIDENT_WINDOW_MS,
  HEALTH_PROBE_TTL_MS,
  HEALTH_RECOVERY_SUCCESSES,
} from '../ai-provider-connections.service';
import {
  SaveAiProviderConnectionDto,
  VerifyAiProviderKeyDto,
} from '../dto/ai-provider-connection.dto';
import type { AiProviderConnectionEntity } from '../entities/ai-provider-connection.entity';
import type { ProviderRunner } from '../internal/provider-runner';
import { decryptSecret, encryptSecret } from '../internal/secret-box';

const SECRET = 's'.repeat(40);

const row = (overrides: Partial<AiProviderConnectionEntity> = {}): AiProviderConnectionEntity =>
  ({
    id: '1',
    company_id: '7',
    provider: 'openai',
    api_key_ciphertext: encryptSecret('sk-stored-9999', SECRET),
    api_key_last4: '9999',
    model: 'gpt-5-mini',
    is_active: true,
    last_verified_at: new Date('2026-12-01T00:00:00Z'),
    last_error: null,
    last_error_at: null,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  }) as AiProviderConnectionEntity;

function build(
  opts: { stored?: AiProviderConnectionEntity | null; secret?: string; valid?: boolean } = {},
) {
  let stored: AiProviderConnectionEntity | null = opts.stored === undefined ? null : opts.stored;
  const repo = {
    findOne: jest.fn(async () => stored),
    create: jest.fn(
      (data: Partial<AiProviderConnectionEntity>) => ({ ...data }) as AiProviderConnectionEntity,
    ),
    save: jest.fn(async (entity: AiProviderConnectionEntity) => {
      stored = entity;
      return entity;
    }),
    delete: jest.fn(async () => {
      stored = null;
      return { affected: 1 };
    }),
    update: jest.fn(async () => ({ affected: 1 })),
  };
  const config = {
    get: jest.fn((key: string) =>
      key === 'AI_KEYS_ENCRYPTION_SECRET' ? (opts.secret ?? SECRET) : undefined,
    ),
  } as unknown as ConfigService;
  const runner = {
    verify: jest.fn(async () =>
      opts.valid === false
        ? {
            valid: false,
            failure: { kind: 'invalid_key', message: 'La llave de OpenAI no es válida.' },
          }
        : { valid: true },
    ),
  };
  const service = new AiProviderConnectionsService(
    repo as never,
    config,
    runner as unknown as ProviderRunner,
  );
  return { service, repo, runner, current: () => stored };
}

describe('AiProviderConnectionsService · vista pública', () => {
  it('sin conexión: desconectado y con los 3 proveedores', async () => {
    const { service } = build();
    const view = await service.get(7);
    expect(view).toMatchObject({
      connected: false,
      provider: null,
      key_last4: null,
      can_connect: true,
    });
    expect(view.providers.map((p) => p.provider)).toEqual(['gemini', 'openai', 'anthropic']);
  });

  it('con conexión: NUNCA expone la llave (ni cifrada)', async () => {
    const { service } = build({ stored: row() });
    const view = await service.get(7);
    expect(view).toMatchObject({
      connected: true,
      provider: 'openai',
      model: 'gpt-5-mini',
      key_last4: '9999',
    });
    const json = JSON.stringify(view);
    expect(json).not.toContain('sk-stored');
    expect(json).not.toContain('ciphertext');
  });

  it('sin secreto de cifrado en el servidor: can_connect = false', async () => {
    const { service } = build({ secret: '' });
    expect((await service.get(7)).can_connect).toBe(false);
  });
});

describe('AiProviderConnectionsService · save', () => {
  it('verifica, cifra y guarda una llave nueva', async () => {
    const { service, runner, current } = build();
    const view = await service.save(7, {
      provider: 'anthropic',
      api_key: ' sk-ant-NEW1234 ',
      model: 'claude-haiku-5-5',
    });
    expect(runner.verify).toHaveBeenCalledWith('anthropic', 'sk-ant-NEW1234');
    expect(view).toMatchObject({
      connected: true,
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      key_last4: '1234',
      is_active: true,
    });
    const saved = current()!;
    expect(saved.api_key_ciphertext).not.toContain('sk-ant');
    expect(decryptSecret(saved.api_key_ciphertext, SECRET)).toBe('sk-ant-NEW1234');
    expect(saved.last_verified_at).toBeInstanceOf(Date);
  });

  it('una llave que no funciona NO se guarda (422 AI_KEY_INVALID)', async () => {
    const { service, repo } = build({ valid: false });
    await expect(service.save(7, { provider: 'openai', api_key: 'sk-bad' })).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('modelo fuera del catálogo → el de defecto del proveedor', async () => {
    const { service } = build();
    const view = await service.save(7, {
      provider: 'openai',
      api_key: 'sk-x',
      model: 'claude-opus-5-5',
    });
    expect(view.model).toBe('gpt-5-mini');
  });

  it('una llave nueva limpia el último error', async () => {
    const { service, current } = build({
      stored: row({ last_error: 'sin saldo', last_error_at: new Date() }),
    });
    await service.save(7, { provider: 'openai', api_key: 'sk-new' });
    expect(current()!.last_error).toBeNull();
    expect(current()!.last_error_at).toBeNull();
  });

  it('sin llave nueva solo cambia modelo/encendido del mismo proveedor (sin re-verificar)', async () => {
    const { service, runner, current } = build({ stored: row() });
    const view = await service.save(7, { provider: 'openai', model: 'gpt-5', is_active: false });
    expect(runner.verify).not.toHaveBeenCalled();
    expect(view).toMatchObject({ model: 'gpt-5', is_active: false });
    expect(decryptSecret(current()!.api_key_ciphertext, SECRET)).toBe('sk-stored-9999');
  });

  it('cambiar de proveedor exige llave nueva (400 AI_KEY_REQUIRED)', async () => {
    const { service } = build({ stored: row() });
    await expect(service.save(7, { provider: 'anthropic' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('sin conexión previa y sin llave → 400', async () => {
    const { service } = build();
    await expect(service.save(7, { provider: 'openai', api_key: '   ' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('sin secreto de cifrado → 503 y no verifica ni guarda', async () => {
    const { service, runner, repo } = build({ secret: 'corto' });
    await expect(service.save(7, { provider: 'openai', api_key: 'sk-x' })).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(runner.verify).not.toHaveBeenCalled();
    expect(repo.save).not.toHaveBeenCalled();
  });
});

describe('AiProviderConnectionsService · verify / remove', () => {
  it('prueba una llave pegada sin guardarla', async () => {
    const { service, repo } = build();
    await expect(service.verify(7, 'openai', 'sk-try')).resolves.toEqual({
      valid: true,
      message: null,
    });
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('sin llave pegada prueba la guardada del mismo proveedor', async () => {
    const { service, runner } = build({ stored: row() });
    await service.verify(7, 'openai', '');
    expect(runner.verify).toHaveBeenCalledWith('openai', 'sk-stored-9999');
  });

  it('sin llave pegada y otro proveedor → pide la llave', async () => {
    const { service, runner } = build({ stored: row() });
    const result = await service.verify(7, 'gemini', null);
    expect(result.valid).toBe(false);
    expect(runner.verify).not.toHaveBeenCalled();
  });

  it('devuelve el mensaje del fallo', async () => {
    const { service } = build({ valid: false });
    await expect(service.verify(7, 'openai', 'sk-bad')).resolves.toEqual({
      valid: false,
      message: 'La llave de OpenAI no es válida.',
    });
  });

  it('remove desconecta y vuelve a la IA de PlacePOS', async () => {
    const { service } = build({ stored: row() });
    expect(await service.resolve(7)).not.toBeNull();
    const view = await service.remove(7);
    expect(view.connected).toBe(false);
    expect(await service.resolve(7)).toBeNull();
  });
});

describe('AiProviderConnectionsService · resolve (lo que usa GeminiClient)', () => {
  it('devuelve las credenciales descifradas de una conexión activa', async () => {
    const { service } = build({ stored: row() });
    await expect(service.resolve(7)).resolves.toEqual({
      company_id: 7,
      provider: 'openai',
      api_key: 'sk-stored-9999',
      model: 'gpt-5-mini',
    });
    expect(await service.usesOwnAccount(7)).toBe(true);
  });

  it('conexión apagada → null (IA de PlacePOS)', async () => {
    const { service } = build({ stored: row({ is_active: false }) });
    expect(await service.resolve(7)).toBeNull();
    expect(await service.usesOwnAccount(7)).toBe(false);
  });

  it('llave que no descifra (secreto cambiado) → null, no lanza', async () => {
    const { service } = build({
      stored: row({ api_key_ciphertext: encryptSecret('k', 'z'.repeat(40)) }),
    });
    expect(await service.resolve(7)).toBeNull();
  });

  it('fallo de BD → null, no lanza', async () => {
    const { service, repo } = build();
    repo.findOne.mockRejectedValueOnce(new Error('db down'));
    expect(await service.resolve(7)).toBeNull();
  });

  it.each([0, -1, Number.NaN, 1.5])('company_id inválido %p → null sin consultar', async (id) => {
    const { service, repo } = build({ stored: row() });
    expect(await service.resolve(id)).toBeNull();
    expect(repo.findOne).not.toHaveBeenCalled();
  });

  it('usa caché y se invalida al guardar', async () => {
    const { service, repo } = build({ stored: row() });
    await service.resolve(7);
    await service.resolve(7);
    expect(repo.findOne).toHaveBeenCalledTimes(1);
    await service.save(7, { provider: 'openai', model: 'gpt-5' });
    expect((await service.resolve(7))?.model).toBe('gpt-5');
  });
});

describe('AiProviderConnectionsService · fallos de la llave', () => {
  it('registra los fallos persistentes para mostrárselos al dueño', async () => {
    const { service, repo } = build({ stored: row() });
    await service.reportFailure(7, { kind: 'no_quota', message: 'Sin saldo' });
    expect(repo.update).toHaveBeenCalledWith(
      { company_id: '7' },
      expect.objectContaining({ last_error: 'Sin saldo' }),
    );
  });

  it('ignora los fallos pasajeros (ráfaga, red, caída del proveedor)', async () => {
    const { service, repo } = build({ stored: row() });
    await service.reportFailure(7, { kind: 'rate_limited', message: 'x' });
    await service.reportFailure(7, { kind: 'network', message: 'x' });
    await service.reportFailure(7, { kind: 'unavailable', message: 'x' });
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('reportSuccess limpia el aviso solo si había error (sin escribir en cada respuesta)', async () => {
    const ok = build({ stored: row() });
    await ok.service.resolve(7);
    await ok.service.reportSuccess(7);
    expect(ok.repo.update).not.toHaveBeenCalled();

    const failing = build({ stored: row({ last_error: 'Sin saldo' }) });
    await failing.service.resolve(7);
    await failing.service.reportSuccess(7);
    expect(failing.repo.update).toHaveBeenCalledWith(
      { company_id: '7' },
      { last_error: null, last_error_at: null },
    );
    await failing.service.reportSuccess(7);
    expect(failing.repo.update).toHaveBeenCalledTimes(1);
  });

  it('un fallo al registrar nunca lanza', async () => {
    const { service, repo } = build({ stored: row() });
    repo.update.mockRejectedValueOnce(new Error('db'));
    await expect(
      service.reportFailure(7, { kind: 'invalid_key', message: 'x' }),
    ).resolves.toBeUndefined();
  });
});

describe('DTOs de /ai-provider', () => {
  const errorsOf = async (cls: new () => object, payload: object) =>
    (await validate(plainToInstance(cls, payload))).map((e) => e.property);

  it('acepta un payload válido', async () => {
    expect(
      await errorsOf(SaveAiProviderConnectionDto, {
        provider: 'openai',
        api_key: 'sk-1',
        model: 'gpt-5',
        is_active: true,
      }),
    ).toEqual([]);
    expect(await errorsOf(VerifyAiProviderKeyDto, { provider: 'gemini' })).toEqual([]);
  });

  it('rechaza proveedor desconocido, llave enorme y tipos inválidos', async () => {
    expect(await errorsOf(SaveAiProviderConnectionDto, { provider: 'mistral' })).toContain(
      'provider',
    );
    expect(
      await errorsOf(SaveAiProviderConnectionDto, { provider: 'openai', api_key: 'x'.repeat(401) }),
    ).toContain('api_key');
    expect(
      await errorsOf(SaveAiProviderConnectionDto, { provider: 'openai', is_active: 'si' }),
    ).toContain('is_active');
    expect(await errorsOf(VerifyAiProviderKeyDto, {})).toContain('provider');
  });
});

describe('AiProviderConnectionsService · health', () => {
  const START = new Date('2026-12-21T15:00:00Z').getTime();
  const later = (ms: number) => jest.setSystemTime(Date.now() + ms);
  const transient = { kind: 'unavailable' as const, message: 'OpenAI no está disponible.' };

  beforeEach(() => jest.useFakeTimers({ now: START }));
  afterEach(() => jest.useRealTimers());

  it.each([null, row({ is_active: false })])('sin cuenta activa (%#): none', async (stored) => {
    const { service, runner } = build({ stored });
    await expect(service.health(7)).resolves.toEqual({
      state: 'none',
      provider_label: null,
      message: null,
    });
    expect(runner.verify).not.toHaveBeenCalled();
  });

  it('llave que responde: online, y se vuelve a comprobar solo cada 5 minutos', async () => {
    const { service, runner } = build({ stored: row() });
    await expect(service.health(7)).resolves.toMatchObject({ state: 'online', message: null });
    later(HEALTH_PROBE_TTL_MS - 1);
    await service.health(7);
    expect(runner.verify).toHaveBeenCalledTimes(1);
    later(2);
    await service.health(7);
    expect(runner.verify).toHaveBeenCalledTimes(2);
  });

  it('último error guardado: error, sin comprobar', async () => {
    const { service, runner } = build({ stored: row({ last_error: 'Sin saldo.' }) });
    await expect(service.health(7)).resolves.toMatchObject({
      state: 'error',
      message: 'Sin saldo.',
    });
    expect(runner.verify).not.toHaveBeenCalled();
  });

  it('llave que no descifra: error', async () => {
    const { service } = build({ stored: row({ api_key_ciphertext: 'basura' }) });
    await expect(service.health(7)).resolves.toMatchObject({ state: 'error' });
  });

  it('comprobación rechazada: error', async () => {
    const { service } = build({ stored: row(), valid: false });
    await expect(service.health(7)).resolves.toMatchObject({ state: 'error' });
  });

  it('proveedor caído al comprobar: degraded', async () => {
    const { service, runner } = build({ stored: row() });
    runner.verify.mockResolvedValue({ valid: false, failure: transient } as never);
    await expect(service.health(7)).resolves.toMatchObject({ state: 'degraded' });
  });

  it('un fallo pasajero deja degraded hasta 3 respuestas buenas', async () => {
    const { service } = build({ stored: row() });
    await service.reportFailure(7, transient);
    for (let i = 1; i < HEALTH_RECOVERY_SUCCESSES; i += 1) {
      await service.reportSuccess(7);
      await expect(service.health(7)).resolves.toMatchObject({ state: 'degraded' });
    }
    await service.reportSuccess(7);
    await expect(service.health(7)).resolves.toMatchObject({ state: 'online' });
  });

  it('el fallo pasajero caduca a los 10 minutos', async () => {
    const { service } = build({ stored: row() });
    await service.reportFailure(7, transient);
    later(HEALTH_INCIDENT_WINDOW_MS);
    await expect(service.health(7)).resolves.toMatchObject({ state: 'online' });
  });

  it('volver a guardar la cuenta borra los fallos recordados', async () => {
    const { service } = build({ stored: row() });
    await service.reportFailure(7, transient);
    service.invalidate(7);
    await expect(service.health(7)).resolves.toMatchObject({ state: 'online' });
  });
});

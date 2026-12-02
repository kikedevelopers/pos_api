import { EventEmitter } from 'node:events';

import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  ServiceUnavailableException,
  UnauthorizedException,
  type ExecutionContext,
} from '@nestjs/common';
import type { Reflector } from '@nestjs/core';

import { ApiKeyGuard, INVALID_API_KEY_MESSAGE } from '../guards/api-key.guard';
import type {
  ApiKeyAuthenticatorService,
  ApiKeyAuthResult,
} from '../services/api-key-authenticator.service';
import type { ApiKeyUsageRecorderService } from '../services/api-key-usage-recorder.service';

class FakeResponse extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string> = {};
  setHeader(name: string, value: string): void {
    this.headers[name] = value;
  }
}

function makeContext(opts: {
  query?: Record<string, unknown>;
  authorization?: string;
  ip?: string;
}) {
  const request: Record<string, unknown> = {
    query: opts.query ?? {},
    headers: { authorization: opts.authorization },
    ip: opts.ip ?? '::ffff:203.0.113.7',
    method: 'GET',
    originalUrl: '/integrations/v1/products?limit=5',
  };
  const response = new FakeResponse();
  const context = {
    getHandler: () => () => undefined,
    getClass: () => class {},
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
  } as unknown as ExecutionContext;
  return { context, request, response };
}

function makeGuard(result: ApiKeyAuthResult | Error, scope: string | null = 'products:read') {
  const reflector = {
    getAllAndOverride: jest.fn().mockReturnValue(scope ?? undefined),
  } as unknown as Reflector;
  const authenticate =
    result instanceof Error
      ? jest.fn().mockRejectedValue(result)
      : jest.fn().mockResolvedValue(result);
  const record = jest.fn().mockResolvedValue(undefined);
  const guard = new ApiKeyGuard(
    reflector,
    { authenticate } as unknown as ApiKeyAuthenticatorService,
    { record } as unknown as ApiKeyUsageRecorderService,
  );
  return { guard, authenticate, record };
}

const OK: ApiKeyAuthResult = {
  ok: true,
  client: { api_key_id: 7, company_id: 42, key_id: 'K', scopes: ['products:read'] },
  rate: { limit: 60, remaining: 59, reset_in_ms: 30_500 },
};

const KNOWN = { api_key_id: 7, company_id: 42 };

describe('ApiKeyGuard', () => {
  it('ok → cuelga api_client, publica X-RateLimit-* y pasa la IP normalizada', async () => {
    const { guard, authenticate } = makeGuard(OK);
    const { context, request, response } = makeContext({ authorization: 'Bearer ppk_x' });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.api_client).toEqual(OK.client);
    expect(response.headers).toMatchObject({
      'X-RateLimit-Limit': '60',
      'X-RateLimit-Remaining': '59',
      'X-RateLimit-Reset': '31',
    });
    expect(authenticate).toHaveBeenCalledWith({
      authorization: 'Bearer ppk_x',
      ip: '203.0.113.7',
      required_scope: 'products:read',
    });
  });

  it('audita al terminar la respuesta, con el status REAL y la ruta sin query', async () => {
    const { guard, record } = makeGuard(OK);
    const { context, response } = makeContext({ authorization: 'Bearer ppk_x' });
    await guard.canActivate(context);
    expect(record).not.toHaveBeenCalled();
    response.statusCode = 200;
    response.emit('finish');
    expect(record).toHaveBeenCalledWith({
      api_key_id: 7,
      company_id: 42,
      ip: '203.0.113.7',
      method: 'GET',
      path: '/integrations/v1/products',
      status_code: 200,
      outcome: 'ok',
      duration_ms: expect.any(Number) as number,
    });
  });

  it('un 5xx tras autenticar se audita como error', async () => {
    const { guard, record } = makeGuard(OK);
    const { context, response } = makeContext({ authorization: 'Bearer ppk_x' });
    await guard.canActivate(context);
    response.statusCode = 500;
    response.emit('finish');
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'error', status_code: 500 }),
    );
  });

  it('sin scope declarado → 403 (fail-closed) sin autenticar', async () => {
    const { guard, authenticate } = makeGuard(OK, null);
    await expect(guard.canActivate(makeContext({}).context)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(authenticate).not.toHaveBeenCalled();
  });

  it.each([{ api_key: 'ppk_live_abc' }, { token: ['x', 'ppk_test_abc'] }])(
    'key en la query string → 401 sin autenticar (%p)',
    async (query) => {
      const { guard, authenticate } = makeGuard(OK);
      await expect(guard.canActivate(makeContext({ query }).context)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(authenticate).not.toHaveBeenCalled();
    },
  );

  it.each([
    'malformed',
    'unknown_key',
    'invalid_secret',
    'revoked',
    'expired',
    'ip_not_allowed',
  ] as const)('%s → 401 con el MISMO mensaje genérico', async (reason) => {
    const { guard } = makeGuard({ ok: false, reason, known_key: null });
    const promise = guard.canActivate(makeContext({}).context);
    await expect(promise).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(promise).rejects.toThrow(INVALID_API_KEY_MESSAGE);
  });

  it('insufficient_scope → 403', async () => {
    const { guard } = makeGuard({ ok: false, reason: 'insufficient_scope', known_key: KNOWN });
    await expect(guard.canActivate(makeContext({}).context)).rejects.toThrow(
      'La API key no tiene permiso para este recurso',
    );
  });

  it('business_inactive → 403', async () => {
    const { guard } = makeGuard({ ok: false, reason: 'business_inactive', known_key: KNOWN });
    await expect(guard.canActivate(makeContext({}).context)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('disabled → 503', async () => {
    const { guard } = makeGuard({ ok: false, reason: 'disabled', known_key: null });
    await expect(guard.canActivate(makeContext({}).context)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it.each(['rate_limited', 'ip_blocked'] as const)('%s → 429 con Retry-After', async (reason) => {
    const { guard } = makeGuard({ ok: false, reason, known_key: null, retry_after_ms: 12_300 });
    const { context, response } = makeContext({});
    const error = await guard.canActivate(context).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(response.headers['Retry-After']).toBe('13');
  });

  it('rechazo con key conocida se audita con su motivo; con key desconocida no', async () => {
    const known = makeGuard({ ok: false, reason: 'ip_not_allowed', known_key: KNOWN });
    const ctxKnown = makeContext({});
    await known.guard.canActivate(ctxKnown.context).catch(() => undefined);
    ctxKnown.response.statusCode = 401;
    ctxKnown.response.emit('finish');
    expect(known.record).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'ip_not_allowed', status_code: 401, api_key_id: 7 }),
    );

    const unknown = makeGuard({ ok: false, reason: 'unknown_key', known_key: null });
    const ctxUnknown = makeContext({});
    await unknown.guard.canActivate(ctxUnknown.context).catch(() => undefined);
    ctxUnknown.response.emit('finish');
    expect(unknown.record).not.toHaveBeenCalled();
  });

  it('IP ilegible → se autentica como "unknown" (que nunca está en una lista)', async () => {
    const { guard, authenticate } = makeGuard({ ok: false, reason: 'malformed', known_key: null });
    await guard.canActivate(makeContext({ ip: '' }).context).catch(() => undefined);
    expect(authenticate).toHaveBeenCalledWith(expect.objectContaining({ ip: 'unknown' }));
  });
});

import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';

import type { ApiClient } from '../internal/api-client';
import type { ApiKeyOutcome } from '../internal/api-key-outcome';
import type { ApiKeyScope } from '../internal/api-key-scopes';
import { looksLikeApiKey } from '../internal/api-key-token';
import { normalizeIp } from '../internal/ip-allowlist';
import { ApiKeyAuthenticatorService } from '../services/api-key-authenticator.service';
import { ApiKeyUsageRecorderService } from '../services/api-key-usage-recorder.service';

export const API_KEY_SCOPE_KEY = 'api_key_scope';

/** Mensaje ÚNICO para todo rechazo de credencial: no revela por qué falló. */
export const INVALID_API_KEY_MESSAGE = 'API key inválida o no autorizada';

/**
 * Guard de la API de integraciones. Va en los endpoints decorados con
 * `@ApiKeyAuth(scope)` (que además los marca `@Public()` para que el JWT global
 * no aplique). Delega la decisión en `ApiKeyAuthenticatorService` y aquí solo:
 *
 *   - Rechaza una key pegada en la query string (acabaría en logs de proxies).
 *   - Traduce el resultado a HTTP: credencial mala → 401 genérico; scope → 403;
 *     negocio inactivo → 403; límite → 429 con `Retry-After`; API apagada → 503.
 *   - Audita al terminar la respuesta (con el status REAL) cuando la key existe.
 *   - Publica `X-RateLimit-*` y cuelga `request.api_client`.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly authenticator: ApiKeyAuthenticatorService,
    private readonly usage: ApiKeyUsageRecorderService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const scope = this.reflector.getAllAndOverride<ApiKeyScope | undefined>(API_KEY_SCOPE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!scope) {
      // Guard puesto sin `@ApiKeyAuth(scope)`: error de configuración → cerrado.
      throw new ForbiddenException('Endpoint sin alcance declarado');
    }

    const http = context.switchToHttp();
    const request = http.getRequest<Request & { api_client?: ApiClient }>();
    const response = http.getResponse<Response>();
    const ip = normalizeIp(request.ip) ?? 'unknown';
    const startedAt = Date.now();

    if (hasApiKeyInQuery(request.query)) {
      throw new UnauthorizedException(
        'La API key solo se acepta en el header Authorization: Bearer <api_key>',
      );
    }

    const result = await this.authenticator.authenticate({
      authorization: request.headers.authorization,
      ip,
      required_scope: scope,
    });

    const knownKey = result.ok
      ? { api_key_id: result.client.api_key_id, company_id: result.client.company_id }
      : result.known_key;
    if (knownKey) {
      const outcome: ApiKeyOutcome = result.ok ? 'ok' : (result.reason as ApiKeyOutcome);
      response.once('finish', () => {
        const finalOutcome: ApiKeyOutcome =
          outcome === 'ok' && response.statusCode >= 500 ? 'error' : outcome;
        void this.usage.record({
          ...knownKey,
          ip,
          method: request.method,
          path: (request.originalUrl ?? request.url ?? '').split('?')[0] ?? '',
          status_code: response.statusCode,
          outcome: finalOutcome,
          duration_ms: Date.now() - startedAt,
        });
      });
    }

    if (result.ok) {
      response.setHeader('X-RateLimit-Limit', String(result.rate.limit));
      response.setHeader('X-RateLimit-Remaining', String(result.rate.remaining));
      response.setHeader('X-RateLimit-Reset', String(Math.ceil(result.rate.reset_in_ms / 1000)));
      request.api_client = result.client;
      return true;
    }

    switch (result.reason) {
      case 'disabled':
        throw new ServiceUnavailableException('La API de integraciones no está disponible');
      case 'ip_blocked':
      case 'rate_limited': {
        const seconds = Math.max(1, Math.ceil((result.retry_after_ms ?? 60_000) / 1000));
        response.setHeader('Retry-After', String(seconds));
        throw new HttpException(
          'Demasiadas peticiones. Intenta de nuevo más tarde.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      case 'insufficient_scope':
        throw new ForbiddenException('La API key no tiene permiso para este recurso');
      case 'business_inactive':
        throw new ForbiddenException('El negocio de esta API key no está activo');
      default:
        throw new UnauthorizedException(INVALID_API_KEY_MESSAGE);
    }
  }
}

/** ¿Algún valor de la query (incluso en arrays) parece una API key? */
function hasApiKeyInQuery(query: unknown): boolean {
  if (!query || typeof query !== 'object') {
    return false;
  }
  return Object.values(query as Record<string, unknown>).some((value) =>
    Array.isArray(value) ? value.some(looksLikeApiKey) : looksLikeApiKey(value),
  );
}

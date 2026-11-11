import {
  applyDecorators,
  createParamDecorator,
  ForbiddenException,
  Header,
  SetMetadata,
  UseGuards,
  type ExecutionContext,
} from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';

import { Public } from '@/common/decorators/public.decorator';
import { RawResponse } from '@/common/decorators/raw-response.decorator';

import { API_KEY_SCOPE_KEY, ApiKeyGuard } from '../guards/api-key.guard';
import type { ApiClient, RequestWithApiClient } from '../internal/api-client';
import type { ApiKeyScope } from '../internal/api-key-scopes';

/**
 * Endpoint de la API de integraciones, autenticado con API key y con el scope
 * indicado:
 *
 *   - `@Public()`: el JWT global no aplica (ni los guards que dependen de él).
 *   - `ApiKeyGuard`: la única puerta de entrada.
 *   - `@RawResponse()`: el tercero recibe el JSON tal cual, sin `{ success, payload }`.
 *   - `Cache-Control: no-store`: ningún proxy/navegador guarda datos del negocio.
 */
export const ApiKeyAuth = (scope: ApiKeyScope): MethodDecorator & ClassDecorator =>
  applyDecorators(
    Public(),
    RawResponse(),
    SetMetadata(API_KEY_SCOPE_KEY, scope),
    UseGuards(ApiKeyGuard),
    Header('Cache-Control', 'no-store'),
    ApiBearerAuth(),
  );

/** Inyecta el tercero autenticado. Fail-closed si el guard no corrió. */
export const CurrentApiClient = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): ApiClient => {
    const request = ctx.switchToHttp().getRequest<RequestWithApiClient>();
    const client = request.api_client;
    if (!client || !Number.isInteger(client.company_id) || client.company_id <= 0) {
      throw new ForbiddenException('Endpoint requiere una API key');
    }
    return client;
  },
);

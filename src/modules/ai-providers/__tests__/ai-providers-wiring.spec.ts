import { GUARDS_METADATA, MODULE_METADATA } from '@nestjs/common/constants';

import { IS_PUBLIC_KEY } from '@/common/decorators/public.decorator';
import { AdminLevelGuard } from '@/common/guards/admin-level.guard';
import { RolesModule } from '@/modules/roles/roles.module';

import { AiProviderConnectionsController } from '../ai-provider-connections.controller';
import {
  AI_PROVIDER_RUNNER,
  AiProviderConnectionsService,
} from '../ai-provider-connections.service';
import { AiProvidersModule } from '../ai-providers.module';
import { ProviderRunner } from '../internal/provider-runner';

describe('Cableado de /ai-provider', () => {
  it('nivel ADMIN y nunca público', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, AiProviderConnectionsController)).toEqual([
      AdminLevelGuard,
    ]);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, AiProviderConnectionsController)).toBeUndefined();
    for (const name of ['get', 'save', 'verify', 'remove'] as const) {
      const method = Object.getOwnPropertyDescriptor(
        AiProviderConnectionsController.prototype,
        name,
      )?.value as object;
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, method)).toBeUndefined();
    }
  });

  it('el módulo es GLOBAL (una sola caché para todos los GeminiClient) e importa RolesModule para el guard', () => {
    expect(Reflect.getMetadata('__module:global__', AiProvidersModule)).toBe(true);
    expect(Reflect.getMetadata(MODULE_METADATA.IMPORTS, AiProvidersModule)).toContain(RolesModule);
    expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, AiProvidersModule)).toEqual(
      expect.arrayContaining([AiProviderConnectionsService, AI_PROVIDER_RUNNER]),
    );
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, AiProvidersModule) as Array<{
      provide?: unknown;
      useValue?: unknown;
    }>;
    const runner = providers.find((p) => p.provide === AI_PROVIDER_RUNNER);
    expect(runner?.useValue).toBeInstanceOf(ProviderRunner);
  });
});

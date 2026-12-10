import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { RolesModule } from '@/modules/roles/roles.module';

import { AiProviderConnectionsController } from './ai-provider-connections.controller';
import {
  AI_PROVIDER_RUNNER,
  AiProviderConnectionsService,
} from './ai-provider-connections.service';
import { AiProviderConnectionEntity } from './entities/ai-provider-connection.entity';
import { ProviderRunner } from './internal/provider-runner';

/**
 * Módulo `ai-providers` — IA con la cuenta del propio negocio (Gemini, OpenAI
 * o Claude). GLOBAL a propósito: `GeminiClient` se instancia en varios módulos
 * (ai, sales-agent, catalog-knowledge) y todos deben compartir UNA caché de
 * credenciales, invalidada al guardar.
 */
@Global()
@Module({
  // RolesModule: lo necesita AdminLevelGuard (permisos efectivos del usuario).
  imports: [TypeOrmModule.forFeature([AiProviderConnectionEntity]), RolesModule],
  controllers: [AiProviderConnectionsController],
  providers: [
    AiProviderConnectionsService,
    { provide: AI_PROVIDER_RUNNER, useValue: new ProviderRunner() },
  ],
  exports: [AiProviderConnectionsService, AI_PROVIDER_RUNNER],
})
export class AiProvidersModule {}

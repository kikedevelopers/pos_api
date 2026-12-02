import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { MailModule } from '@/modules/mail/mail.module';
import { ProductImagesModule } from '@/modules/product-images/product-images.module';
import { SubscriptionsModule } from '@/modules/subscriptions/subscriptions.module';

import { ListIntegrationProductsAction } from './actions/list-integration-products.action';
import { ApiKeysController } from './controllers/api-keys.controller';
import { IntegrationProductsController } from './controllers/integration-products.controller';
import { ApiKey } from './entities/api-key.entity';
import { ApiKeyUsageEvent } from './entities/api-key-usage-event.entity';
import { ApiKeyGuard } from './guards/api-key.guard';
import { IntegrationsScheduler } from './integrations.scheduler';
import { ApiKeyActivityNotifierService } from './services/api-key-activity-notifier.service';
import { ApiKeyAuthenticatorService } from './services/api-key-authenticator.service';
import { ApiKeyUsageRecorderService } from './services/api-key-usage-recorder.service';
import { ApiKeysManagementService } from './services/api-keys-management.service';

/**
 * API de integraciones para terceros.
 *
 *   - `GET /integrations/v1/products` (API key, scope `products:read`).
 *   - `/integrations/api-keys/*` (JWT del dueño): emitir, rotar, revocar, IPs, uso.
 *
 * Contexto aislado: nada del resto de la app depende de este módulo.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([ApiKey, ApiKeyUsageEvent]),
    SubscriptionsModule,
    ProductImagesModule,
    MailModule,
  ],
  controllers: [IntegrationProductsController, ApiKeysController],
  providers: [
    ApiKeyAuthenticatorService,
    ApiKeyUsageRecorderService,
    ApiKeyActivityNotifierService,
    ApiKeysManagementService,
    ApiKeyGuard,
    ListIntegrationProductsAction,
    IntegrationsScheduler,
  ],
})
export class IntegrationsModule {}

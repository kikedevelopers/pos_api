import { SalesAgentModule } from '@/modules/sales-agent/sales-agent.module';
import { SalesAgentTenantAction } from './actions/sales-agent-tenant.action';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { AdminSignatureGuard } from '@/common/guards/admin-signature.guard';
import { AuthModule } from '@/modules/auth/auth.module';
import { CompaniesModule } from '@/modules/companies/companies.module';
import { Company } from '@/modules/companies/entities/company.entity';
import { Subscription } from '@/modules/subscriptions/entities/subscription.entity';
import { User } from '@/modules/users/entities/user.entity';
import { UsersModule } from '@/modules/users/users.module';

import { ClearTenantCustomersAction } from './actions/clear-tenant-customers.action';
import { ClearTenantInventoryAction } from './actions/clear-tenant-inventory.action';
import { CreateTenantAction } from './actions/create-tenant.action';
import { ProductImagesModule } from '@/modules/product-images/product-images.module';

import { TenantPurgeService } from './tenant-purge/tenant-purge.service';
import { DeleteTenantAction } from './actions/delete-tenant.action';
import { ExportTenantAction } from './actions/export-tenant.action';
import { ExportTenantCustomersAction } from './actions/export-tenant-customers.action';
import { GetTenantCustomersAction } from './actions/get-tenant-customers.action';
import { ImportTenantCustomersAction } from './actions/import-tenant-customers.action';
import { GetTenantDetailAction } from './actions/get-tenant-detail.action';
import { GetTenantInventoryAction } from './actions/get-tenant-inventory.action';
import { ImportTenantAction } from './actions/import-tenant.action';
import { ListTenantsAction } from './actions/list-tenants.action';
import { MigrateCatalogAction } from './actions/migrate-catalog.action';
import { ResendActivationAction } from './actions/resend-activation.action';
import { ResetTenantOwnerPasswordAction } from './actions/reset-tenant-owner-password.action';
import { UpdateActivationAction } from './actions/update-activation.action';
import { UpdateBranchesAction } from './actions/update-branches.action';
import { UpdateElectronicBillingAction } from './actions/update-electronic-billing.action';
import { UpdateAiAccessAction } from './actions/update-ai-access.action';
import { UpdatePosModeAction } from './actions/update-pos-mode.action';
import { UpdateSubscriptionAction } from './actions/update-subscription.action';
import { UpdateTenantCompanyAction } from './actions/update-tenant-company.action';
import { UpdateTenantOwnerAction } from './actions/update-tenant-owner.action';
import { SuperadminSignatureGuard } from './guards/superadmin-signature.guard';
import { MigrateCatalogController } from './migrate-catalog.controller';
import { SuperadminController } from './superadmin.controller';

/**
 * Módulo `superadmin`. Endpoints `/superadmin/*` consumidos por el panel
 * kdevs-admin, autenticados por firma asimétrica Ed25519 (par dedicado,
 * `SUPERADMIN_SIGNING_PUBLIC_KEY`) vía `SuperadminSignatureGuard`.
 *
 *   - Importa `UsersModule` por consistencia del grafo de dominio (owners).
 *   - Importa `AuthModule` para reutilizar `RegisterAction` en la creación de
 *     cuentas (`CreateTenantAction`): paridad total con el registro cloud de
 *     placepos. `AuthModule` no importa `SuperadminModule` (sin ciclo).
 *   - Importa `CompaniesModule` (exporta `UpdateCompanyAction`) y reutiliza
 *     `UpdateMeAction` (exportado por `UsersModule`) para la EDICIÓN de la
 *     company y del owner con paridad total (`PUT /companies/:id`,
 *     `PUT /users/me`). Sin ciclos: ninguno importa `SuperadminModule`.
 *   - `TypeOrmModule.forFeature([Company, User, Subscription])` da los repos a
 *     las actions de listado/detalle/suscripción/borrado. `ListTenantsAction`
 *     usa el repo de `User` y un LEFT JOIN manual a `subscriptions`.
 */
import { AiModule } from '@/modules/ai/ai.module';
import { PlatformSettingsModule } from '@/modules/platform-settings/platform-settings.module';
import { SuperadminPlatformSettingsController } from './superadmin-platform-settings.controller';

import { GetAiUsageAction } from './actions/get-ai-usage.action';
import { SuperadminAiController } from './superadmin-ai.controller';

@Module({
  imports: [
    // Precios y días de prueba.
    PlatformSettingsModule,
    // Créditos y consumo de Place.
    AiModule,
    // Interruptor del asistente de ventas (detiene/arranca su bot de Telegram).
    SalesAgentModule,
    // Para limpiar del bucket las imágenes de un tenant que se borra.
    ProductImagesModule,
    UsersModule,
    AuthModule,
    CompaniesModule,
    TypeOrmModule.forFeature([Company, User, Subscription]),
  ],
  controllers: [
    SuperadminController,
    SuperadminAiController,
    SuperadminPlatformSettingsController,
    MigrateCatalogController,
  ],
  providers: [
    SuperadminSignatureGuard,
    GetAiUsageAction,
    SalesAgentTenantAction,
    AdminSignatureGuard,
    MigrateCatalogAction,
    ListTenantsAction,
    GetTenantDetailAction,
    UpdateSubscriptionAction,
    UpdateBranchesAction,
    UpdateElectronicBillingAction,
    UpdateAiAccessAction,
    UpdatePosModeAction,
    DeleteTenantAction,
    TenantPurgeService,
    CreateTenantAction,
    UpdateTenantOwnerAction,
    ResetTenantOwnerPasswordAction,
    ResendActivationAction,
    UpdateActivationAction,
    UpdateTenantCompanyAction,
    ExportTenantAction,
    ImportTenantAction,
    GetTenantInventoryAction,
    ClearTenantInventoryAction,
    GetTenantCustomersAction,
    ClearTenantCustomersAction,
    ExportTenantCustomersAction,
    ImportTenantCustomersAction,
  ],
})
export class SuperadminModule {}

import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { CreateDefaultAppSettingsAction } from './actions/create-default-app-settings.action';
import { FindAllAppSettingsAction } from './actions/find-all-app-settings.action';
import { FindAppSettingByKeyAction } from './actions/find-app-setting-by-key.action';
import { GetCustomerPointsAction } from './actions/get-customer-points.action';
import { GetIncludeOrdersInReportsAction } from './actions/get-include-orders-in-reports.action';
import { GetShowAllBaseProductsInPurchasesAction } from './actions/get-show-all-base-products-in-purchases.action';
import { GetProductVariantsAction } from './actions/get-product-variants.action';
import { GetShowDailyQuotaBarAction } from './actions/get-show-daily-quota-bar.action';
import { GetEnableCreditPaymentAction } from './actions/get-enable-credit-payment.action';
import { GetEnableThirdPartyLoanAction } from './actions/get-enable-third-party-loan.action';
import { GetPosMarginsAction } from './actions/get-pos-margins.action';
import { GetStrictInventoryAction } from './actions/get-strict-inventory.action';
import { UpsertAppSettingAction } from './actions/upsert-app-setting.action';
import { UpsertCustomerPointsAction } from './actions/upsert-customer-points.action';
import { UpsertIncludeOrdersInReportsAction } from './actions/upsert-include-orders-in-reports.action';
import { UpsertShowAllBaseProductsInPurchasesAction } from './actions/upsert-show-all-base-products-in-purchases.action';
import { UpsertProductVariantsAction } from './actions/upsert-product-variants.action';
import { UpsertShowDailyQuotaBarAction } from './actions/upsert-show-daily-quota-bar.action';
import { UpsertEnableCreditPaymentAction } from './actions/upsert-enable-credit-payment.action';
import { UpsertEnableThirdPartyLoanAction } from './actions/upsert-enable-third-party-loan.action';
import { UpsertPosMarginsAction } from './actions/upsert-pos-margins.action';
import { UpsertStrictInventoryAction } from './actions/upsert-strict-inventory.action';
import { AssignTurnNumberAction } from './actions/assign-turn-number.action';
import { GetTicketPrintAction } from './actions/get-ticket-print.action';
import { GetTurnosAction } from './actions/get-turnos.action';
import { ResetTurnosCounterAction } from './actions/reset-turnos-counter.action';
import { UpsertTicketPrintAction } from './actions/upsert-ticket-print.action';
import { UpsertTurnosAction } from './actions/upsert-turnos.action';
import { AppSettingsController } from './app-settings.controller';
import { AppSettingsService } from './app-settings.service';
import { AppSetting } from './entities/app-setting.entity';

/**
 * Módulo `app-settings`. Re-exporta `CreateDefaultAppSettingsAction` para que
 * `RegisterAction` seedee las claves por defecto al crear una company.
 */
@Module({
  imports: [TypeOrmModule.forFeature([AppSetting])],
  controllers: [AppSettingsController],
  providers: [
    AppSettingsService,
    FindAllAppSettingsAction,
    FindAppSettingByKeyAction,
    UpsertAppSettingAction,
    CreateDefaultAppSettingsAction,
    GetPosMarginsAction,
    UpsertPosMarginsAction,
    GetStrictInventoryAction,
    UpsertStrictInventoryAction,
    GetCustomerPointsAction,
    UpsertCustomerPointsAction,
    GetIncludeOrdersInReportsAction,
    GetShowAllBaseProductsInPurchasesAction,
    UpsertShowAllBaseProductsInPurchasesAction,
    UpsertIncludeOrdersInReportsAction,
    GetShowDailyQuotaBarAction,
    UpsertShowDailyQuotaBarAction,
    GetProductVariantsAction,
    UpsertProductVariantsAction,
    GetEnableCreditPaymentAction,
    UpsertEnableCreditPaymentAction,
    GetEnableThirdPartyLoanAction,
    UpsertEnableThirdPartyLoanAction,
    GetTurnosAction,
    UpsertTurnosAction,
    ResetTurnosCounterAction,
    AssignTurnNumberAction,
    GetTicketPrintAction,
    UpsertTicketPrintAction,
  ],
  exports: [
    AppSettingsService,
    CreateDefaultAppSettingsAction,
    // Lo inyecta `SalesModule` (ConvertOrderToLoanAction) para el gate
    // fail-closed del préstamo a tercero.
    GetEnableThirdPartyLoanAction,
    // Lo inyecta `SalesModule` (CreateSaleAction) para asignar el turno al
    // crear un pedido (ORDER) en modo restaurante.
    AssignTurnNumberAction,
    // `GetIncludeOrdersInReportsAction` se exporta porque lo inyectan los
    // módulos `reports`/`pos-reports`/`dashboard`. El flag de compras NO se
    // exporta: su filtro es de presentación (vive en el cliente) y ningún
    // módulo del backend lo consume.
    GetIncludeOrdersInReportsAction,
    TypeOrmModule,
  ],
})
export class AppSettingsModule {}

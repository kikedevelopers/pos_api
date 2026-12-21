import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { BillingAlertsService } from '@/modules/billing/billing-alerts.service';

import { PlatformSettingChange } from './entities/platform-setting-change.entity';
import { PlatformSetting } from './entities/platform-setting.entity';
import { PublicPricingController } from './platform-settings.controller';
import { PlatformSettingsService } from './platform-settings.service';

/**
 * Precios y días de prueba: única fuente de verdad. No depende de
 * `subscriptions` ni de `billing` como módulos (ellos lo importan a él).
 */
@Module({
  imports: [TypeOrmModule.forFeature([PlatformSetting, PlatformSettingChange])],
  controllers: [PublicPricingController],
  providers: [PlatformSettingsService, BillingAlertsService],
  exports: [PlatformSettingsService],
})
export class PlatformSettingsModule {}

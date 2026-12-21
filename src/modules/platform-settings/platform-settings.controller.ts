import { Controller, Get, Header } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { Public } from '@/common/decorators/public.decorator';
import { SkipActiveCompanyCheck } from '@/common/decorators/skip-active-company-check.decorator';
import { SkipSubscriptionCheck } from '@/modules/subscriptions/skip-subscription-check.decorator';

import { PlatformSettingsService } from './platform-settings.service';

/**
 * Lo que la landing publica. SOLO lectura y solo las cuatro cifras: escribir va
 * por `/superadmin/platform-settings`, firmado.
 */
@ApiTags('public')
@Controller('public/pricing')
@Public()
@SkipSubscriptionCheck()
@SkipActiveCompanyCheck()
export class PublicPricingController {
  constructor(private readonly settings: PlatformSettingsService) {}

  @Get()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Precios y días de prueba vigentes' })
  async get() {
    const current = await this.settings.getCurrent();
    return {
      currency: 'COP',
      trial_days: current.trial_days,
      monthly_price: current.monthly_price_cop,
      annual_price: current.annual_price_cop,
      agent_monthly_price: current.agent_monthly_price_cop,
    };
  }
}

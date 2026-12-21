import { Body, Controller, Get, Ip, Put, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { Public } from '@/common/decorators/public.decorator';
import { PLATFORM_LIMITS } from '@/modules/platform-settings/platform-settings.constants';
import { PlatformSettingsService } from '@/modules/platform-settings/platform-settings.service';

import { UpdatePlatformSettingsDto } from './dto/update-platform-settings.dto';
import { SuperadminSignatureGuard } from './guards/superadmin-signature.guard';

/** Ajustes generales desde kdevs-admin (firma Ed25519). */
@ApiTags('superadmin')
@Controller('superadmin/platform-settings')
@Public()
@UseGuards(SuperadminSignatureGuard)
export class SuperadminPlatformSettingsController {
  constructor(private readonly settings: PlatformSettingsService) {}

  @Get()
  @ApiOperation({ summary: 'Valores vigentes, límites e historial' })
  async get() {
    const [current, history] = await Promise.all([
      this.settings.getCurrent(),
      this.settings.history(),
    ]);
    return { current, limits: PLATFORM_LIMITS, history };
  }

  @Put()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Cambiar precios y días de prueba' })
  update(@Body() dto: UpdatePlatformSettingsDto, @Ip() ip: string) {
    return this.settings.update(dto, { ip_address: ip ?? null });
  }
}

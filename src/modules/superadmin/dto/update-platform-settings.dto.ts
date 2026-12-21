import { ApiProperty } from '@nestjs/swagger';
import { IsInt, Max, Min } from 'class-validator';

import { PLATFORM_LIMITS as L } from '@/modules/platform-settings/platform-settings.constants';

export class UpdatePlatformSettingsDto {
  @ApiProperty({ example: 7 })
  @IsInt()
  @Min(L.trial_days.min)
  @Max(L.trial_days.max)
  trial_days!: number;

  @ApiProperty({ example: 50000 })
  @IsInt()
  @Min(L.monthly_price_cop.min)
  @Max(L.monthly_price_cop.max)
  monthly_price_cop!: number;

  @ApiProperty({ example: 400000 })
  @IsInt()
  @Min(L.annual_price_cop.min)
  @Max(L.annual_price_cop.max)
  annual_price_cop!: number;

  @ApiProperty({ example: 50000 })
  @IsInt()
  @Min(L.agent_monthly_price_cop.min)
  @Max(L.agent_monthly_price_cop.max)
  agent_monthly_price_cop!: number;

  @ApiProperty({ example: 1, description: 'Versión que se estaba viendo al editar.' })
  @IsInt()
  @Min(1)
  expected_version!: number;
}

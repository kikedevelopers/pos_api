import { Controller, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { CurrentUser } from '@/common/decorators/current-user.decorator';
import { Roles } from '@/common/decorators/roles.decorator';
import type { AuthUser } from '@/common/types/jwt-payload.type';

import { FeaturePresentationsService } from './feature-presentations.service';

/** `/feature-presentations` — solo el dueño del negocio ve las presentaciones. */
@ApiTags('feature-presentations')
@ApiBearerAuth('bearer')
@Controller('feature-presentations')
@Roles('owner')
export class FeaturePresentationsController {
  constructor(private readonly presentations: FeaturePresentationsService) {}

  @Get('seen')
  @ApiOperation({ summary: 'Presentaciones que el dueño ya cerró.' })
  listSeen(@CurrentUser() user: AuthUser): Promise<{ keys: string[] }> {
    return this.presentations.listSeen(user.user_id);
  }

  @Post(':key/seen')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Marca una presentación como vista.' })
  markSeen(@Param('key') key: string, @CurrentUser() user: AuthUser): Promise<{ key: string }> {
    return this.presentations.markSeen(user.user_id, key);
  }
}

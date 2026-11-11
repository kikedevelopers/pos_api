import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';

import { CurrentCompany } from '@/common/decorators/current-company.decorator';
import { CurrentUser } from '@/common/decorators/current-user.decorator';
import { Roles } from '@/common/decorators/roles.decorator';
import type { AuthUser } from '@/common/types/jwt-payload.type';

import {
  ApiKeyResponseDto,
  ApiKeyUsageEventDto,
  CreatedApiKeyResponseDto,
} from '../dto/api-key-response.dto';
import { AllowedIpsDto, CreateApiKeyDto, PasswordConfirmationDto } from '../dto/manage-api-key.dto';
import {
  ApiKeysManagementService,
  type ApiKeyActor,
} from '../services/api-keys-management.service';

/**
 * Gestión de API keys por el DUEÑO (Configuraciones → Integraciones en
 * placepos). Solo `owner`: un empleado, ni siquiera Administrador, puede sacar
 * credenciales del negocio. Las keys pertenecen al negocio ACTIVO del JWT.
 *
 * Las operaciones que emiten o amplían acceso exigen contraseña y tienen un
 * throttle estricto (frena adivinar la contraseña con una sesión robada).
 */
@ApiTags('integrations')
@Controller('integrations/api-keys')
@Roles('owner')
export class ApiKeysController {
  constructor(private readonly service: ApiKeysManagementService) {}

  @Get()
  @ApiOperation({ summary: 'API keys del negocio (nunca incluye el secreto)' })
  @ApiResponse({ status: HttpStatus.OK, type: [ApiKeyResponseDto] })
  async list(@CurrentCompany() companyId: number): Promise<{
    enabled: boolean;
    api_keys: ApiKeyResponseDto[];
  }> {
    return { enabled: this.service.isEnabled, api_keys: await this.service.list(companyId) };
  }

  @Post()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Emitir una API key (devuelve la key completa UNA vez)' })
  @ApiResponse({ status: HttpStatus.CREATED, type: CreatedApiKeyResponseDto })
  async create(
    @Body() dto: CreateApiKeyDto,
    @CurrentUser() user: AuthUser,
    @CurrentCompany() companyId: number,
  ): Promise<CreatedApiKeyResponseDto> {
    return this.service.create(toActor(user, companyId), dto);
  }

  @Post(':id/rotate')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Rotar: key nueva y la vieja vive 24 h más' })
  @ApiResponse({ status: HttpStatus.CREATED, type: CreatedApiKeyResponseDto })
  async rotate(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: PasswordConfirmationDto,
    @CurrentUser() user: AuthUser,
    @CurrentCompany() companyId: number,
  ): Promise<CreatedApiKeyResponseDto> {
    return this.service.rotate(toActor(user, companyId), id, dto.password);
  }

  @Patch(':id/allowed-ips')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Cambiar las IPs permitidas de una key activa' })
  @ApiResponse({ status: HttpStatus.OK, type: ApiKeyResponseDto })
  async updateAllowedIps(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AllowedIpsDto,
    @CurrentUser() user: AuthUser,
    @CurrentCompany() companyId: number,
  ): Promise<ApiKeyResponseDto> {
    return this.service.updateAllowedIps(toActor(user, companyId), id, dto);
  }

  @Post(':id/revoke')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revocar una key (inmediato e irreversible)' })
  @ApiResponse({ status: HttpStatus.OK, type: ApiKeyResponseDto })
  async revoke(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUser,
    @CurrentCompany() companyId: number,
  ): Promise<ApiKeyResponseDto> {
    return this.service.revoke(toActor(user, companyId), id);
  }

  @Get(':id/usage')
  @ApiOperation({ summary: 'Últimos usos de la key (aceptados y rechazados)' })
  @ApiResponse({ status: HttpStatus.OK, type: [ApiKeyUsageEventDto] })
  async usage(
    @Param('id', ParseIntPipe) id: number,
    @CurrentCompany() companyId: number,
  ): Promise<ApiKeyUsageEventDto[]> {
    return this.service.listUsage(companyId, id);
  }
}

function toActor(user: AuthUser, companyId: number): ApiKeyActor {
  return { user_id: user.user_id, company_id: companyId };
}

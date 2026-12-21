import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';

import { CurrentCompany } from '@/common/decorators/current-company.decorator';
import { AdminLevelGuard } from '@/common/guards/admin-level.guard';

import {
  AiProviderConnectionsService,
  type AiKeyVerificationView,
  type AiProviderConnectionView,
  type AiProviderHealthView,
} from './ai-provider-connections.service';
import {
  SaveAiProviderConnectionDto,
  VerifyAiProviderKeyDto,
} from './dto/ai-provider-connection.dto';

/**
 * `/ai-provider` — la cuenta de IA propia del negocio (Configuraciones →
 * Inteligencia artificial). Nivel ADMIN. La llave entra por aquí y NUNCA sale.
 */
@ApiTags('ai-provider')
@ApiBearerAuth('bearer')
@Controller('ai-provider')
@UseGuards(AdminLevelGuard)
export class AiProviderConnectionsController {
  constructor(private readonly connections: AiProviderConnectionsService) {}

  @Get()
  @ApiOperation({ summary: 'Cuenta de IA conectada (sin la llave) y proveedores disponibles.' })
  @ApiResponse({ status: HttpStatus.OK })
  get(@CurrentCompany() companyId: number): Promise<AiProviderConnectionView> {
    return this.connections.get(companyId);
  }

  @Get('health')
  @ApiOperation({ summary: 'Estado de la cuenta de IA: none, online, degraded o error.' })
  @ApiResponse({ status: HttpStatus.OK })
  health(@CurrentCompany() companyId: number): Promise<AiProviderHealthView> {
    return this.connections.health(companyId);
  }

  @Put()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Conecta (verificando la llave) o actualiza la cuenta de IA.' })
  @ApiResponse({ status: HttpStatus.OK })
  @ApiResponse({ status: HttpStatus.UNPROCESSABLE_ENTITY, description: 'AI_KEY_INVALID' })
  save(
    @Body() dto: SaveAiProviderConnectionDto,
    @CurrentCompany() companyId: number,
  ): Promise<AiProviderConnectionView> {
    return this.connections.save(companyId, dto);
  }

  @Post('verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Prueba una llave sin guardarla.' })
  @ApiResponse({ status: HttpStatus.OK })
  verify(
    @Body() dto: VerifyAiProviderKeyDto,
    @CurrentCompany() companyId: number,
  ): Promise<AiKeyVerificationView> {
    return this.connections.verify(companyId, dto.provider, dto.api_key);
  }

  @Delete()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Desconecta la cuenta: vuelve a la IA de PlacePOS.' })
  @ApiResponse({ status: HttpStatus.OK })
  remove(@CurrentCompany() companyId: number): Promise<AiProviderConnectionView> {
    return this.connections.remove(companyId);
  }
}

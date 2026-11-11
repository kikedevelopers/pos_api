import { Controller, Get, HttpStatus, Query } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';

import { ListIntegrationProductsAction } from '../actions/list-integration-products.action';
import { ApiKeyAuth, CurrentApiClient } from '../decorators/api-key-auth.decorator';
import { IntegrationProductsPageDto } from '../dto/integration-product-response.dto';
import { IntegrationProductsQueryDto } from '../dto/integration-products-query.dto';
import type { ApiClient } from '../internal/api-client';

/**
 * API PÚBLICA para terceros (v1). Autenticación: `Authorization: Bearer
 * ppk_live_...`. El negocio sale de la key; no hay parámetro para elegirlo.
 */
@ApiTags('integrations')
@Controller('integrations/v1')
export class IntegrationProductsController {
  constructor(private readonly listProducts: ListIntegrationProductsAction) {}

  @Get('products')
  @ApiKeyAuth('products:read')
  @ApiOperation({
    summary: 'Inventario del negocio de la API key (bases con sus presentaciones anidadas)',
  })
  @ApiResponse({ status: HttpStatus.OK, type: IntegrationProductsPageDto })
  @ApiResponse({ status: HttpStatus.UNAUTHORIZED, description: 'API key inválida o no autorizada' })
  @ApiResponse({ status: HttpStatus.FORBIDDEN, description: 'Sin el scope o negocio inactivo' })
  @ApiResponse({ status: HttpStatus.TOO_MANY_REQUESTS, description: 'Límite de peticiones' })
  async list(
    @Query() query: IntegrationProductsQueryDto,
    @CurrentApiClient() client: ApiClient,
  ): Promise<IntegrationProductsPageDto> {
    return this.listProducts.execute(client.company_id, query);
  }
}

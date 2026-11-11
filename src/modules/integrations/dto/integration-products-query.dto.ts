import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

export const INTEGRATION_PRODUCTS_DEFAULT_LIMIT = 100;
export const INTEGRATION_PRODUCTS_MAX_LIMIT = 200;

/**
 * Query de `GET /integrations/v1/products`. Paginación por KEYSET (cursor):
 * `starting_after` es el `id` del último producto base de la página anterior
 * (lo devuelve la respuesta en `next_starting_after`). Cualquier otro
 * parámetro → 400 (ValidationPipe global con `forbidNonWhitelisted`).
 */
export class IntegrationProductsQueryDto {
  @ApiPropertyOptional({
    minimum: 1,
    maximum: INTEGRATION_PRODUCTS_MAX_LIMIT,
    default: INTEGRATION_PRODUCTS_DEFAULT_LIMIT,
    description: 'Productos BASE por página (sus presentaciones vienen anidadas).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(INTEGRATION_PRODUCTS_MAX_LIMIT)
  limit?: number;

  @ApiPropertyOptional({
    minimum: 1,
    description: 'Cursor: `next_starting_after` de la página anterior.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  starting_after?: number;
}

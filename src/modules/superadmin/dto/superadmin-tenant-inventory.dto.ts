import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

import type { TenantInventorySummary } from '../actions/get-tenant-inventory.action';
import {
  DEFAULT_CLEAR_BATCH_SIZE,
  MAX_CLEAR_BATCH_SIZE,
  type ClearTenantInventoryResult,
} from '../actions/clear-tenant-inventory.action';

/** Resumen del inventario de un tenant (panel superadmin). */
export class SuperadminTenantInventoryDto {
  @ApiProperty({ description: 'Productos activos (lo que el cliente ve en su inventario)' })
  active!: number;

  @ApiProperty({ description: 'Productos base (sin padre) dentro de los activos' })
  bases!: number;

  @ApiProperty({ description: 'Presentaciones dentro de los activos' })
  presentations!: number;

  @ApiProperty({ description: 'Productos ya archivados' })
  archived!: number;

  @ApiProperty({ description: 'Se borrarían físicamente al vaciar (sin historial de negocio)' })
  deletable!: number;

  @ApiProperty({
    description: 'Se archivarían al vaciar (su árbol tiene ventas/compras/movimientos)',
  })
  protectable!: number;

  @ApiProperty({ description: 'Valor del inventario activo a costo' })
  stockValue!: number;

  @ApiProperty({ description: 'Categorías activas (no se tocan al vaciar)' })
  categories!: number;

  @ApiProperty({ description: 'Empaques activos (no se tocan al vaciar)' })
  packagings!: number;
}

export const toSuperadminTenantInventoryDto = (
  summary: TenantInventorySummary,
): SuperadminTenantInventoryDto => ({ ...summary });

/** Parámetros de un lote del vaciado. */
export class SuperadminClearInventoryQueryDto {
  @ApiPropertyOptional({ description: '`next_cursor` del lote anterior', default: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  after_id?: number;

  @ApiPropertyOptional({
    description: 'Árboles de producto por lote',
    default: DEFAULT_CLEAR_BATCH_SIZE,
    maximum: MAX_CLEAR_BATCH_SIZE,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_CLEAR_BATCH_SIZE)
  limit?: number;
}

/** Resultado de un lote del vaciado. */
export class SuperadminClearInventoryResponseDto {
  @ApiProperty({ description: 'Productos borrados físicamente' })
  deleted!: number;

  @ApiProperty({ description: 'Productos archivados (conservan su historial)' })
  archived!: number;

  @ApiProperty({ description: 'Productos activos que aún quedan (0 al terminar)' })
  remaining!: number;

  @ApiProperty({ description: 'Cursor del siguiente lote; null al terminar', nullable: true })
  next_cursor!: number | null;
}

export const toSuperadminClearInventoryResponseDto = (
  result: ClearTenantInventoryResult,
): SuperadminClearInventoryResponseDto => ({ ...result });

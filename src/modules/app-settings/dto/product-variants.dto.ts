import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

/**
 * Flag «variantes de producto» (colores, tallas...). Espejo de
 * `placepos/src/renderer/src/api/requests/app-settings/types.ts →
 * ProductVariantsConfig`.
 *
 * `enabled=false` (default) deja las variantes SUSPENDIDAS: el formulario no
 * las muestra, el POS no las pide y el inventario no las mueve.
 */
export class ProductVariantsConfigDto {
  @ApiProperty({ example: false })
  enabled!: boolean;
}

/** Payload de `PUT /app-settings/product-variants` (solo administradores). */
export class UpdateProductVariantsDto {
  @ApiProperty({ example: true })
  @IsBoolean()
  enabled!: boolean;
}

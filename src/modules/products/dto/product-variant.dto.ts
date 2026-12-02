import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsNumber, IsOptional, IsString, MaxLength, Min, MinLength } from 'class-validator';

/**
 * Variante de un producto base (color, talla...) en el payload del formulario.
 * Sin `id` = variante nueva. `stock` en la UNIDAD MÍNIMA (igual que
 * `products.stock`): el cliente convierte desde paquetes antes de enviar.
 */
export class ProductVariantInputDto {
  @ApiPropertyOptional({ example: 12, nullable: true, description: 'Id de la variante existente.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'variants.id debe ser entero' })
  @Min(1, { message: 'variants.id debe ser >= 1' })
  id?: number | null;

  @ApiProperty({ example: 'Verde', maxLength: 80 })
  @IsString()
  @MinLength(1, { message: 'Cada variante necesita un nombre' })
  @MaxLength(80, { message: 'El nombre de la variante no puede exceder 80 caracteres' })
  name!: string;

  @ApiProperty({ example: 2, description: 'Stock de la variante en unidad mínima. >= 0.' })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 }, { message: 'variants.stock admite hasta 4 decimales' })
  @Min(0, { message: 'El stock de la variante debe ser >= 0' })
  stock!: number;
}

/** Variante en las respuestas (formulario, inventario, POS). */
export class ProductVariantResponseDto {
  @ApiProperty({ example: 12 })
  id!: number;

  @ApiProperty({ example: 'Verde' })
  name!: string;

  @ApiProperty({ example: 2, description: 'Stock en unidad mínima.' })
  stock!: number;

  @ApiProperty({ example: 0 })
  sort_order!: number;
}

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/** Payload de `POST /inventory/description/suggest`. Sirve antes de guardar. */
export class SuggestProductDescriptionDto {
  @ApiProperty({ example: 'CRI-CRI CJ*12' })
  @Transform(trim)
  @IsString({ message: 'Escribe primero el nombre del producto.' })
  @MinLength(3, { message: 'Escribe primero el nombre del producto.' })
  @MaxLength(200, { message: 'El nombre es demasiado largo.' })
  name!: string;

  @ApiPropertyOptional({ example: 'Producto venezolano' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(120)
  category_name?: string;

  @ApiPropertyOptional({ example: '12 unidades' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(120)
  packaging_name?: string;
}

export class SuggestProductDescriptionResponseDto {
  @ApiProperty()
  description!: string;
}

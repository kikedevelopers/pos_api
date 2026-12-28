import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsNotEmpty, IsString, MaxLength } from 'class-validator';

import { TagScope } from '../entities/tag.entity';

/** Productos se habilitará aquí cuando tengan etiquetas. */
export const ENABLED_TAG_SCOPES = [TagScope.CUSTOMER] as const;

const collapseSpaces = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value;

export class CreateTagDto {
  @ApiProperty({ example: 'Mayorista', maxLength: 40 })
  @Transform(collapseSpaces)
  @IsString()
  @IsNotEmpty({ message: 'El nombre de la etiqueta es requerido' })
  @MaxLength(40, { message: 'La etiqueta admite máximo 40 caracteres' })
  name!: string;

  @ApiProperty({ enum: ENABLED_TAG_SCOPES, example: TagScope.CUSTOMER })
  @IsIn(ENABLED_TAG_SCOPES, { message: 'scope de etiqueta no soportado' })
  scope!: TagScope;
}

import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

import { MAX_ALLOWED_IPS } from '../internal/ip-allowlist';

/** Vigencias permitidas: toda key caduca, como máximo al año. */
export const API_KEY_EXPIRY_DAYS = [30, 90, 180, 365] as const;

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/** Contraseña del dueño (step-up). No se recorta: es exactamente lo que escribió. */
export class PasswordConfirmationDto {
  @ApiProperty({ description: 'Contraseña del dueño, para confirmar la operación.' })
  @IsString()
  @MinLength(1)
  @MaxLength(256)
  password!: string;
}

export class AllowedIpsDto extends PasswordConfirmationDto {
  @ApiProperty({ type: [String], example: ['203.0.113.7', '198.51.100.0/24'] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_ALLOWED_IPS)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  allowed_ips!: string[];
}

export class CreateApiKeyDto extends AllowedIpsDto {
  @ApiProperty({ example: 'Tienda en línea' })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  name!: string;

  @ApiProperty({ enum: API_KEY_EXPIRY_DAYS })
  @Type(() => Number)
  @IsInt()
  @IsIn(API_KEY_EXPIRY_DAYS)
  expires_in_days!: (typeof API_KEY_EXPIRY_DAYS)[number];
}

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { SHARED_DOCUMENT_KINDS, type SharedDocumentKind } from '../internal/shared-documents';

export const TEAM_MESSAGE_MAX_LENGTH = 4000;

export class SharedDocumentRefDto {
  @ApiProperty({ enum: SHARED_DOCUMENT_KINDS })
  @IsIn(SHARED_DOCUMENT_KINDS)
  kind!: SharedDocumentKind;

  @ApiProperty()
  @IsInt()
  @Min(1)
  id!: number;
}

export class ListShareableQueryDto {
  @ApiProperty({ enum: SHARED_DOCUMENT_KINDS })
  @IsIn(SHARED_DOCUMENT_KINDS)
  kind!: SharedDocumentKind;

  @ApiPropertyOptional({ maxLength: 100 })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : (value as unknown)))
  @IsString()
  @MaxLength(100)
  q?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  before_id?: number;
}

export class SendTeamMessageDto {
  @ApiPropertyOptional({
    maxLength: TEAM_MESSAGE_MAX_LENGTH,
    description: 'Puede ir vacío solo si se adjunta un archivo.',
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : (value as unknown)))
  @IsString()
  @MaxLength(TEAM_MESSAGE_MAX_LENGTH)
  body?: string;

  @ApiProperty({ description: 'Id generado por el cliente: reintentar no duplica.' })
  @IsString()
  @Matches(/^[A-Za-z0-9-]{8,64}$/)
  client_message_id!: string;

  @ApiPropertyOptional({ description: 'Responde dentro del hilo de este mensaje.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  thread_root_id?: number;

  @ApiPropertyOptional({ type: SharedDocumentRefDto, description: 'Factura a compartir.' })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => SharedDocumentRefDto)
  document?: SharedDocumentRefDto;
}

export class ListTeamMessagesQueryDto {
  @ApiPropertyOptional({ description: 'Trae los anteriores a este id.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  before_id?: number;
}

export class SearchTeamMessagesQueryDto {
  @ApiProperty({ minLength: 2, maxLength: 100 })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : (value as unknown)))
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  q!: string;
}

export class MarkTeamChatReadDto {
  @ApiProperty()
  @IsInt()
  @Min(1)
  up_to_id!: number;
}

export class UpdateTeamChatSettingsDto {
  @ApiProperty()
  @IsBoolean()
  cross_branch_enabled!: boolean;
}

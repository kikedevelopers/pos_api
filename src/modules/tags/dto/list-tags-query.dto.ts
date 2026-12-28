import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBooleanString, IsIn, IsOptional } from 'class-validator';

import { TagScope } from '../entities/tag.entity';
import { ENABLED_TAG_SCOPES } from './create-tag.dto';

export class ListTagsQueryDto {
  @ApiProperty({ enum: ENABLED_TAG_SCOPES })
  @IsIn(ENABLED_TAG_SCOPES, { message: 'scope de etiqueta no soportado' })
  scope!: TagScope;

  @ApiPropertyOptional({ example: 'true' })
  @IsOptional()
  @IsBooleanString()
  include_archived?: string;
}

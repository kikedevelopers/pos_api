import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

import {
  AGENT_CHAT_MESSAGES_MAX_LIMIT,
  AGENT_CHAT_SEND_MAX_LENGTH,
  AGENT_CHATS_MAX_LIMIT,
  type ChatControlFilter,
} from '../agent-chats.service';
import { CHAT_PLATFORMS, type ChatPlatform } from '../internal/chat-platform';

const CONTROL_FILTERS: readonly ChatControlFilter[] = ['all', 'agent', 'human'];

/** Query de `GET /sales-agent/chats`. */
export class ListAgentChatsQueryDto {
  @ApiPropertyOptional({ description: 'Nombre o teléfono del cliente.' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  search?: string;

  @ApiPropertyOptional({ enum: CHAT_PLATFORMS })
  @IsOptional()
  @IsIn(CHAT_PLATFORMS)
  platform?: ChatPlatform;

  @ApiPropertyOptional({ enum: CONTROL_FILTERS, default: 'all' })
  @IsOptional()
  @IsIn(CONTROL_FILTERS)
  control?: ChatControlFilter;

  @ApiPropertyOptional({ description: 'Cursor de la página anterior (`next_cursor`).' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  cursor?: string;

  @ApiPropertyOptional({ default: 30, minimum: 1, maximum: AGENT_CHATS_MAX_LIMIT })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(AGENT_CHATS_MAX_LIMIT)
  limit?: number;
}

/** Query de `GET /sales-agent/chats/:id/messages`. */
export class ListAgentChatMessagesQueryDto {
  @ApiPropertyOptional({ description: 'Trae los mensajes anteriores a este id.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  before?: number;

  @ApiPropertyOptional({ default: 50, minimum: 1, maximum: AGENT_CHAT_MESSAGES_MAX_LIMIT })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(AGENT_CHAT_MESSAGES_MAX_LIMIT)
  limit?: number;
}

/** Payload de `POST /sales-agent/chats/:id/messages`. */
export class SendAgentChatMessageDto {
  @ApiProperty({ maxLength: AGENT_CHAT_SEND_MAX_LENGTH })
  @IsString()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @MinLength(1)
  @MaxLength(AGENT_CHAT_SEND_MAX_LENGTH)
  text!: string;

  @ApiPropertyOptional({
    description: 'El escritorio ya lo envió por WhatsApp (QR): solo se registra.',
  })
  @IsOptional()
  @IsBoolean()
  delivered_externally?: boolean;

  @ApiPropertyOptional({ description: 'Id del mensaje en el canal (evita duplicados).' })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  external_message_id?: string;
}

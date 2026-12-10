import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

import { AI_PROVIDERS, type AiProvider } from '../internal/ai-provider-catalog';

/** Largo máximo de una API key (todas las conocidas miden bastante menos). */
export const MAX_AI_API_KEY_LEN = 400;

/**
 * Payload de `PUT /ai-provider`: conecta o actualiza la cuenta de IA del
 * negocio. Sin `api_key` solo se cambia el modelo o el encendido.
 */
export class SaveAiProviderConnectionDto {
  @ApiProperty({ enum: AI_PROVIDERS, example: 'openai' })
  @IsIn(AI_PROVIDERS)
  provider!: AiProvider;

  @ApiPropertyOptional({ description: 'API key del proveedor. Se verifica y se guarda cifrada.' })
  @IsOptional()
  @IsString()
  @MaxLength(MAX_AI_API_KEY_LEN)
  api_key?: string | null;

  @ApiPropertyOptional({ example: 'gpt-5-mini', description: 'Modelo del catálogo del proveedor.' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  model?: string | null;

  @ApiPropertyOptional({ description: 'Apaga la conexión sin borrarla.' })
  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

/** Payload de `POST /ai-provider/verify`: prueba una llave sin guardarla. */
export class VerifyAiProviderKeyDto {
  @ApiProperty({ enum: AI_PROVIDERS })
  @IsIn(AI_PROVIDERS)
  provider!: AiProvider;

  @ApiPropertyOptional({ description: 'Llave a probar. Vacía = la guardada.' })
  @IsOptional()
  @IsString()
  @MaxLength(MAX_AI_API_KEY_LEN)
  api_key?: string | null;
}

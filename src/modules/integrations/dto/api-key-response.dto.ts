import { ApiProperty } from '@nestjs/swagger';

import type { ApiKey } from '../entities/api-key.entity';
import type { ApiKeyOutcome } from '../internal/api-key-outcome';
import type { ApiKeyScope } from '../internal/api-key-scopes';
import { API_KEY_PREFIX } from '../internal/api-key-token';

export type ApiKeyStatus = 'active' | 'expired' | 'revoked';

/** Una API key tal como la ve el dueño. NUNCA incluye el secreto ni su hash. */
export class ApiKeyResponseDto {
  @ApiProperty() id!: number;
  @ApiProperty() name!: string;
  @ApiProperty({ example: 'ppk_live_8fQ2kLmN0pR4sT6v_••••a1B2' }) masked_key!: string;
  @ApiProperty() key_id!: string;
  @ApiProperty({ type: [String] }) scopes!: ApiKeyScope[];
  @ApiProperty({ type: [String] }) allowed_ips!: string[];
  @ApiProperty({ enum: ['active', 'expired', 'revoked'] }) status!: ApiKeyStatus;
  @ApiProperty() expires_at!: string;
  @ApiProperty({ nullable: true, type: String }) last_used_at!: string | null;
  @ApiProperty({ nullable: true, type: String }) last_used_ip!: string | null;
  @ApiProperty({ nullable: true, type: String }) revoked_at!: string | null;
  @ApiProperty({ nullable: true, type: Number }) rotated_to_api_key_id!: number | null;
  @ApiProperty() created_at!: string;
}

/** Respuesta de crear/rotar: la ÚNICA vez que viaja la key completa. */
export class CreatedApiKeyResponseDto {
  @ApiProperty({ type: ApiKeyResponseDto }) api_key!: ApiKeyResponseDto;
  @ApiProperty({ description: 'Key completa. No se vuelve a mostrar.' }) token!: string;
}

export class ApiKeyUsageEventDto {
  @ApiProperty() id!: number;
  @ApiProperty() ip!: string;
  @ApiProperty() method!: string;
  @ApiProperty() path!: string;
  @ApiProperty() status_code!: number;
  @ApiProperty() outcome!: ApiKeyOutcome;
  @ApiProperty({ nullable: true, type: Number }) duration_ms!: number | null;
  @ApiProperty() created_at!: string;
}

export function apiKeyStatus(
  key: Pick<ApiKey, 'revoked_at' | 'expires_at'>,
  now = Date.now(),
): ApiKeyStatus {
  if (key.revoked_at) {
    return 'revoked';
  }
  return new Date(key.expires_at).getTime() <= now ? 'expired' : 'active';
}

const iso = (value: Date | string | null): string | null =>
  value === null || value === undefined ? null : new Date(value).toISOString();

export function toApiKeyResponseDto(key: ApiKey): ApiKeyResponseDto {
  return {
    id: Number(key.id),
    name: key.name,
    masked_key: `${API_KEY_PREFIX}_${key.environment}_${key.key_id}_••••${key.secret_hint}`,
    key_id: key.key_id,
    scopes: [...key.scopes],
    allowed_ips: [...key.allowed_ips],
    status: apiKeyStatus(key),
    expires_at: new Date(key.expires_at).toISOString(),
    last_used_at: iso(key.last_used_at),
    last_used_ip: key.last_used_ip ?? null,
    revoked_at: iso(key.revoked_at),
    rotated_to_api_key_id:
      key.rotated_to_api_key_id === null || key.rotated_to_api_key_id === undefined
        ? null
        : Number(key.rotated_to_api_key_id),
    created_at: new Date(key.created_at).toISOString(),
  };
}

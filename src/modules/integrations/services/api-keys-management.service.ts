import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, type EntityManager } from 'typeorm';

import type { IntegrationsConfig } from '@/config/integrations.config';

import {
  toApiKeyResponseDto,
  type ApiKeyResponseDto,
  type ApiKeyUsageEventDto,
  type CreatedApiKeyResponseDto,
} from '../dto/api-key-response.dto';
import type { AllowedIpsDto, CreateApiKeyDto } from '../dto/manage-api-key.dto';
import { ApiKey } from '../entities/api-key.entity';
import { ApiKeyUsageEvent } from '../entities/api-key-usage-event.entity';
import { API_KEY_SCOPES } from '../internal/api-key-scopes';
import { generateApiKey, hashApiKeySecret } from '../internal/api-key-token';
import { validateAllowedIps } from '../internal/ip-allowlist';
import { verifyOwnerPassword } from '../internal/verify-owner-password';

import { ApiKeyActivityNotifierService } from './api-key-activity-notifier.service';

/** Máximo de keys ACTIVAS por negocio (deja margen para rotar sin cortes). */
export const MAX_ACTIVE_API_KEYS = 5;
/** Tiempo que la key vieja sigue viva tras rotarla, para migrar sin cortes. */
export const ROTATION_GRACE_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ApiKeyActor {
  user_id: number;
  company_id: number;
}

/**
 * Gestión de API keys por el DUEÑO (desde placepos). Reglas:
 *
 *   - Todo queda en el negocio del JWT (`company_id`): una key de la sucursal
 *     solo ve la sucursal. Nunca se acepta el negocio del payload.
 *   - Crear, rotar y cambiar IPs exigen la contraseña (step-up). Revocar no:
 *     cortar el acceso siempre debe ser fácil.
 *   - La key completa solo viaja en la respuesta de crear/rotar.
 *   - Cada cambio dispara un correo al dueño.
 */
@Injectable()
export class ApiKeysManagementService {
  private readonly config: IntegrationsConfig;

  constructor(
    private readonly dataSource: DataSource,
    private readonly notifier: ApiKeyActivityNotifierService,
    configService: ConfigService,
  ) {
    this.config = configService.getOrThrow<IntegrationsConfig>('integrations');
  }

  get isEnabled(): boolean {
    return this.config.enabled;
  }

  async list(companyId: number): Promise<ApiKeyResponseDto[]> {
    const keys = await this.dataSource.manager.find(ApiKey, {
      where: { company_id: String(companyId) },
      order: { created_at: 'DESC', id: 'DESC' },
    });
    return keys.map(toApiKeyResponseDto);
  }

  async create(actor: ApiKeyActor, dto: CreateApiKeyDto): Promise<CreatedApiKeyResponseDto> {
    this.assertEnabled();
    const allowedIps = this.parseIps(dto.allowed_ips);
    const name = this.parseName(dto.name);

    const created = await this.dataSource.transaction(async (manager) => {
      await verifyOwnerPassword(manager, actor.user_id, dto.password);
      await this.assertBelowActiveLimit(manager, actor.company_id);
      return this.insertKey(manager, actor, {
        name,
        allowed_ips: allowedIps,
        expires_at: new Date(Date.now() + dto.expires_in_days * DAY_MS),
      });
    });

    void this.notifier.notify({
      kind: 'created',
      company_id: actor.company_id,
      actor_user_id: actor.user_id,
      key_name: created.api_key.name,
      masked_key: created.api_key.masked_key,
    });
    return created;
  }

  /**
   * Emite una key NUEVA con la misma configuración y deja la vieja viva solo
   * 24 h más (o menos, si ya vencía antes), para que el tercero migre sin cortes.
   * La nueva conserva la vigencia original (mismo número de días).
   */
  async rotate(
    actor: ApiKeyActor,
    id: number,
    password: string,
  ): Promise<CreatedApiKeyResponseDto> {
    this.assertEnabled();
    const created = await this.dataSource.transaction(async (manager) => {
      await verifyOwnerPassword(manager, actor.user_id, password);
      const current = await this.findActiveForUpdate(manager, actor.company_id, id);
      if (current.rotated_to_api_key_id !== null) {
        throw new ConflictException('Esta API key ya fue rotada; rota la nueva si lo necesitas.');
      }
      const lifetimeMs = Math.max(
        DAY_MS,
        new Date(current.expires_at).getTime() - new Date(current.created_at).getTime(),
      );
      const next = await this.insertKey(manager, actor, {
        name: current.name,
        allowed_ips: [...current.allowed_ips],
        expires_at: new Date(Date.now() + lifetimeMs),
      });
      const graceEnd = new Date(
        Math.min(new Date(current.expires_at).getTime(), Date.now() + ROTATION_GRACE_MS),
      );
      await manager.update(
        ApiKey,
        { id: current.id, company_id: String(actor.company_id) },
        { expires_at: graceEnd, rotated_to_api_key_id: String(next.api_key.id) },
      );
      return next;
    });

    void this.notifier.notify({
      kind: 'rotated',
      company_id: actor.company_id,
      actor_user_id: actor.user_id,
      key_name: created.api_key.name,
      masked_key: created.api_key.masked_key,
    });
    return created;
  }

  async revoke(actor: ApiKeyActor, id: number): Promise<ApiKeyResponseDto> {
    const revoked = await this.dataSource.transaction(async (manager) => {
      const key = await this.findForUpdate(manager, actor.company_id, id);
      if (key.revoked_at) {
        return key;
      }
      key.revoked_at = new Date();
      key.revoked_by_user_id = String(actor.user_id);
      return manager.save(ApiKey, key);
    });
    const dto = toApiKeyResponseDto(revoked);
    void this.notifier.notify({
      kind: 'revoked',
      company_id: actor.company_id,
      actor_user_id: actor.user_id,
      key_name: dto.name,
      masked_key: dto.masked_key,
    });
    return dto;
  }

  async updateAllowedIps(
    actor: ApiKeyActor,
    id: number,
    dto: AllowedIpsDto,
  ): Promise<ApiKeyResponseDto> {
    const allowedIps = this.parseIps(dto.allowed_ips);
    const updated = await this.dataSource.transaction(async (manager) => {
      await verifyOwnerPassword(manager, actor.user_id, dto.password);
      const key = await this.findActiveForUpdate(manager, actor.company_id, id);
      key.allowed_ips = allowedIps;
      return manager.save(ApiKey, key);
    });
    const result = toApiKeyResponseDto(updated);
    void this.notifier.notify({
      kind: 'ips_updated',
      company_id: actor.company_id,
      actor_user_id: actor.user_id,
      key_name: result.name,
      masked_key: result.masked_key,
    });
    return result;
  }

  async listUsage(companyId: number, id: number, limit = 50): Promise<ApiKeyUsageEventDto[]> {
    const key = await this.dataSource.manager.findOne(ApiKey, {
      where: { id: String(id), company_id: String(companyId) },
      select: { id: true },
    });
    if (!key) {
      throw new NotFoundException('API key no encontrada');
    }
    const events = await this.dataSource.manager.find(ApiKeyUsageEvent, {
      where: { api_key_id: key.id, company_id: String(companyId) },
      order: { created_at: 'DESC', id: 'DESC' },
      take: Math.min(Math.max(1, limit), 200),
    });
    return events.map((e) => ({
      id: Number(e.id),
      ip: e.ip,
      method: e.method,
      path: e.path,
      status_code: e.status_code,
      outcome: e.outcome,
      duration_ms: e.duration_ms ?? null,
      created_at: new Date(e.created_at).toISOString(),
    }));
  }

  // ─── internos ──────────────────────────────────────────────────────────────

  private assertEnabled(): void {
    if (!this.config.enabled) {
      throw new ServiceUnavailableException(
        'La API de integraciones no está configurada en el servidor.',
      );
    }
  }

  private parseIps(input: unknown): string[] {
    const result = validateAllowedIps(input);
    if (!result.ok) {
      throw new BadRequestException(result.error);
    }
    return result.normalized;
  }

  private parseName(input: unknown): string {
    const name = typeof input === 'string' ? input.trim() : '';
    if (name.length === 0 || name.length > 80) {
      throw new BadRequestException(
        'El nombre de la API key es obligatorio (máximo 80 caracteres).',
      );
    }
    return name;
  }

  private async assertBelowActiveLimit(manager: EntityManager, companyId: number): Promise<void> {
    // Serializa las altas concurrentes del mismo negocio (el conteo no basta solo).
    await manager.query('SELECT pg_advisory_xact_lock($1, $2)', [0x7a1, companyId]);
    const rows = await manager.query<Array<{ n: string }>>(
      `SELECT count(*) AS n FROM api_keys
        WHERE company_id = $1 AND revoked_at IS NULL AND expires_at > now()`,
      [String(companyId)],
    );
    if (Number(rows[0]?.n ?? 0) >= MAX_ACTIVE_API_KEYS) {
      throw new ConflictException(
        `Máximo ${MAX_ACTIVE_API_KEYS} API keys activas por negocio. Revoca una antes de crear otra.`,
      );
    }
  }

  private async insertKey(
    manager: EntityManager,
    actor: ApiKeyActor,
    input: { name: string; allowed_ips: string[]; expires_at: Date },
  ): Promise<CreatedApiKeyResponseDto> {
    const generated = generateApiKey(this.config.keyEnvironment);
    const entity = manager.create(ApiKey, {
      company_id: String(actor.company_id),
      name: input.name,
      key_id: generated.key_id,
      secret_hash: hashApiKeySecret(this.config.apiKeyPepper, generated.key_id, generated.secret),
      secret_hint: generated.secret_hint,
      environment: this.config.keyEnvironment,
      scopes: [...API_KEY_SCOPES],
      allowed_ips: input.allowed_ips,
      expires_at: input.expires_at,
      last_used_at: null,
      last_used_ip: null,
      revoked_at: null,
      revoked_by_user_id: null,
      rotated_to_api_key_id: null,
      created_by_user_id: String(actor.user_id),
    });
    const saved = await manager.save(ApiKey, entity);
    return { api_key: toApiKeyResponseDto(saved), token: generated.token };
  }

  private async findForUpdate(
    manager: EntityManager,
    companyId: number,
    id: number,
  ): Promise<ApiKey> {
    const key = await manager.findOne(ApiKey, {
      where: { id: String(id), company_id: String(companyId) },
      lock: { mode: 'pessimistic_write' },
    });
    if (!key) {
      throw new NotFoundException('API key no encontrada');
    }
    return key;
  }

  private async findActiveForUpdate(
    manager: EntityManager,
    companyId: number,
    id: number,
  ): Promise<ApiKey> {
    const key = await this.findForUpdate(manager, companyId, id);
    if (key.revoked_at || new Date(key.expires_at).getTime() <= Date.now()) {
      throw new ConflictException('La API key ya no está activa.');
    }
    return key;
  }
}

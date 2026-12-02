import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

import type { IntegrationsConfig } from '@/config/integrations.config';
import { SubscriptionsService } from '@/modules/subscriptions/subscriptions.service';

import type { ApiClient } from '../internal/api-client';
import type { ApiKeyOutcome } from '../internal/api-key-outcome';
import type { ApiKeyScope } from '../internal/api-key-scopes';
import {
  DUMMY_SECRET_HASH,
  hashApiKeySecret,
  parseApiKey,
  secretHashMatches,
} from '../internal/api-key-token';
import { FixedWindowLimiter } from '../internal/fixed-window-limiter';
import { isIpAllowed } from '../internal/ip-allowlist';

/** Fila de la key + estado del negocio, en UNA consulta por índice. */
interface ApiKeyAuthRow {
  id: string;
  company_id: string;
  key_id: string;
  secret_hash: string;
  environment: string;
  scopes: string[];
  allowed_ips: string[];
  expires_at: Date;
  revoked_at: Date | null;
  is_branch: boolean;
  branches_enabled: boolean | null;
  membership_active: boolean | null;
}

/**
 * Resultado de autenticar una petición. `known_key` viaja también en los
 * rechazos cuando el `key_id` existe, para auditar el intento en su key.
 */
export type ApiKeyAuthResult =
  | { ok: true; client: ApiClient; rate: { limit: number; remaining: number; reset_in_ms: number } }
  | {
      ok: false;
      reason: 'disabled' | 'ip_blocked' | 'malformed' | 'unknown_key' | ApiKeyOutcome;
      known_key: { api_key_id: number; company_id: number } | null;
      retry_after_ms?: number;
    };

export interface ApiKeyAuthInput {
  authorization: string | undefined;
  ip: string;
  required_scope: ApiKeyScope;
}

/**
 * Autenticación de terceros por API key. Orden de las comprobaciones (cada una
 * corta el flujo):
 *
 *   1. API apagada (sin pepper) → `disabled`.
 *   2. IP bloqueada por demasiados intentos fallidos → `ip_blocked` (429).
 *   3. Header `Authorization: Bearer <key>` con formato exacto → si no, `malformed`.
 *   4. Busca por `key_id` y compara el HMAC en TIEMPO CONSTANTE. Si el `key_id`
 *      no existe igual se calcula y compara (contra un hash ficticio), para que
 *      el tiempo no delate qué keys existen.
 *   5. Revocada → expirada → scope → IP permitida → negocio activo (sucursal no
 *      suspendida + suscripción vigente) → límite de peticiones de la key.
 *
 * Todo fallo de credencial (3, 4, revocada, expirada, IP) suma a la cuenta de
 * fallos de la IP. Un acierto NO la reinicia: con una sola key válida un
 * atacante podría "lavar" su contador.
 */
@Injectable()
export class ApiKeyAuthenticatorService {
  private readonly config: IntegrationsConfig;
  private readonly failedByIp: FixedWindowLimiter;
  private readonly requestsByKey: FixedWindowLimiter;

  constructor(
    private readonly dataSource: DataSource,
    private readonly subscriptions: SubscriptionsService,
    configService: ConfigService,
  ) {
    this.config = configService.getOrThrow<IntegrationsConfig>('integrations');
    this.failedByIp = new FixedWindowLimiter(this.config.failedAuthWindowMs);
    this.requestsByKey = new FixedWindowLimiter(60_000);
  }

  get rateLimitPerMinute(): number {
    return this.config.rateLimitPerMinute;
  }

  async authenticate(input: ApiKeyAuthInput): Promise<ApiKeyAuthResult> {
    if (!this.config.enabled) {
      return { ok: false, reason: 'disabled', known_key: null };
    }

    const blocked = this.failedByIp.peek(input.ip);
    if (blocked.count >= this.config.maxFailedAuthPerIp) {
      return {
        ok: false,
        reason: 'ip_blocked',
        known_key: null,
        retry_after_ms: blocked.reset_in_ms,
      };
    }

    const token = extractBearer(input.authorization);
    const parsed = parseApiKey(token, this.config.keyEnvironment);
    if (!parsed) {
      this.failedByIp.hit(input.ip);
      return { ok: false, reason: 'malformed', known_key: null };
    }

    const row = await this.findKey(parsed.key_id);
    const computed = hashApiKeySecret(this.config.apiKeyPepper, parsed.key_id, parsed.secret);
    const matches = secretHashMatches(row?.secret_hash ?? DUMMY_SECRET_HASH, computed);

    if (!row) {
      this.failedByIp.hit(input.ip);
      return { ok: false, reason: 'unknown_key', known_key: null };
    }

    const known_key = { api_key_id: Number(row.id), company_id: Number(row.company_id) };
    const fail = (reason: ApiKeyOutcome): ApiKeyAuthResult => {
      this.failedByIp.hit(input.ip);
      return { ok: false, reason, known_key };
    };

    if (!matches || row.environment !== this.config.keyEnvironment) {
      return fail('invalid_secret');
    }
    if (row.revoked_at !== null) {
      return fail('revoked');
    }
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      return fail('expired');
    }
    if (!Array.isArray(row.scopes) || !row.scopes.includes(input.required_scope)) {
      return { ok: false, reason: 'insufficient_scope', known_key };
    }
    if (!isIpAllowed(input.ip, row.allowed_ips)) {
      return fail('ip_not_allowed');
    }
    if (!(await this.isBusinessActive(row))) {
      return { ok: false, reason: 'business_inactive', known_key };
    }

    const rate = this.requestsByKey.hit(row.key_id);
    if (rate.count > this.config.rateLimitPerMinute) {
      return {
        ok: false,
        reason: 'rate_limited',
        known_key,
        retry_after_ms: rate.reset_in_ms,
      };
    }

    return {
      ok: true,
      client: {
        api_key_id: Number(row.id),
        company_id: Number(row.company_id),
        key_id: row.key_id,
        scopes: row.scopes as ApiKeyScope[],
      },
      rate: {
        limit: this.config.rateLimitPerMinute,
        remaining: Math.max(0, this.config.rateLimitPerMinute - rate.count),
        reset_in_ms: rate.reset_in_ms,
      },
    };
  }

  private async findKey(keyId: string): Promise<ApiKeyAuthRow | null> {
    const rows = await this.dataSource.query<ApiKeyAuthRow[]>(
      `SELECT k.id, k.company_id, k.key_id, k.secret_hash, k.environment, k.scopes,
              k.allowed_ips, k.expires_at, k.revoked_at,
              c.is_branch          AS is_branch,
              u.branches_enabled   AS branches_enabled,
              cm.is_active         AS membership_active
         FROM api_keys k
         JOIN companies c ON c.id = k.company_id
         LEFT JOIN users u ON u.id = k.created_by_user_id
         LEFT JOIN company_members cm
                ON cm.user_id = k.created_by_user_id AND cm.company_id = k.company_id
        WHERE k.key_id = $1
        LIMIT 1`,
      [keyId],
    );
    return rows[0] ?? null;
  }

  /**
   * Mismo criterio que `ActiveCompanyGuard` + `SubscriptionGuard` para la app:
   * una sucursal suspendida (o con sucursales deshabilitadas) no expone datos, y
   * sin suscripción vigente tampoco.
   */
  private async isBusinessActive(row: ApiKeyAuthRow): Promise<boolean> {
    if (row.is_branch && (row.branches_enabled !== true || row.membership_active !== true)) {
      return false;
    }
    const subscription = await this.subscriptions.findApplicable(Number(row.company_id));
    return subscription !== null && subscription.expires_at.getTime() > Date.now();
  }
}

/** `Bearer <token>` exacto (sin espacios extra). Cualquier otra cosa → undefined. */
export function extractBearer(header: string | undefined): string | undefined {
  if (typeof header !== 'string' || header.length > 200) {
    return undefined;
  }
  const match = /^Bearer ([^\s]+)$/.exec(header);
  return match?.[1];
}

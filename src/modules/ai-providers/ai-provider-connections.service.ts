import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { AiProviderConnectionEntity } from './entities/ai-provider-connection.entity';
import {
  AI_PROVIDER_CATALOG,
  AI_PROVIDERS,
  keyLast4,
  normalizeApiKey,
  resolveProviderModel,
  type AiProvider,
  type AiProviderInfo,
} from './internal/ai-provider-catalog';
import type { ProviderFailure } from './internal/provider-errors';
import { ProviderRunner, type TenantAiCredentials } from './internal/provider-runner';
import { decryptSecret, encryptSecret, isUsableSecret } from './internal/secret-box';

/** Token de inyección del ejecutor (se reemplaza en los tests). */
export const AI_PROVIDER_RUNNER = Symbol('AI_PROVIDER_RUNNER');

/** Vista PÚBLICA de la conexión: nunca incluye la llave. */
export interface AiProviderConnectionView {
  connected: boolean;
  provider: AiProvider | null;
  model: string | null;
  key_last4: string | null;
  is_active: boolean;
  last_verified_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  /** `false` si el servidor no tiene con qué cifrar llaves (no se puede conectar). */
  can_connect: boolean;
  providers: AiProviderInfo[];
}

export interface SaveAiProviderConnectionInput {
  provider: AiProvider;
  api_key?: string | null;
  model?: string | null;
  is_active?: boolean;
}

export interface AiKeyVerificationView {
  valid: boolean;
  message: string | null;
}

/** Fallos que significan "la llave ya no sirve": se le muestran al dueño. */
const PERSISTENT_FAILURES = new Set(['invalid_key', 'no_quota', 'model_unavailable']);

/** Estado de la conexión para la barra inferior de la app. */
export type AiHealthState = 'none' | 'online' | 'degraded' | 'error';

export interface AiProviderHealthView {
  state: AiHealthState;
  provider_label: string | null;
  message: string | null;
}

/** Cada cuánto se vuelve a comprobar la llave (listar modelos: no gasta tokens). */
export const HEALTH_PROBE_TTL_MS = 5 * 60_000;
/** Cuánto pesa un fallo pasajero (saturación, red) sobre el estado. */
export const HEALTH_INCIDENT_WINDOW_MS = 10 * 60_000;
/** Respuestas buenas seguidas que dan por superado un fallo pasajero. */
export const HEALTH_RECOVERY_SUCCESSES = 3;

const TRANSIENT_FAILURES = new Set(['rate_limited', 'unavailable', 'network']);

interface Incident {
  message: string;
  at: number;
  successes: number;
}

/** Caché de credenciales por company: el agente responde sin ir a la BD. */
const CACHE_TTL_MS = 60_000;

interface CacheEntry {
  credentials: TenantAiCredentials | null;
  has_error: boolean;
  at: number;
}

/**
 * Cuentas de IA propias de los negocios (Gemini, OpenAI o Claude).
 *
 * `resolve()` es lo que consulta `GeminiClient` en cada ronda: devuelve las
 * credenciales descifradas o `null` (= usar la IA de PlacePOS, como siempre).
 * Ante cualquier duda (fila inactiva, llave que no descifra) devuelve `null`.
 */
@Injectable()
export class AiProviderConnectionsService {
  private readonly logger = new Logger(AiProviderConnectionsService.name);
  private readonly cache = new Map<number, CacheEntry>();
  private readonly incidents = new Map<number, Incident>();
  private readonly probes = new Map<number, { failure?: ProviderFailure; at: number }>();

  constructor(
    @InjectRepository(AiProviderConnectionEntity)
    private readonly repo: Repository<AiProviderConnectionEntity>,
    private readonly configService: ConfigService,
    @Inject(AI_PROVIDER_RUNNER)
    private readonly runner: ProviderRunner,
  ) {}

  private get secret(): string {
    return this.configService.get<string>('AI_KEYS_ENCRYPTION_SECRET')?.trim() ?? '';
  }

  private findRow(company_id: number): Promise<AiProviderConnectionEntity | null> {
    return this.repo.findOne({ where: { company_id: String(company_id) } });
  }

  private toView(row: AiProviderConnectionEntity | null): AiProviderConnectionView {
    return {
      connected: row !== null,
      provider: row?.provider ?? null,
      model: row?.model ?? null,
      key_last4: row?.api_key_last4 ?? null,
      is_active: row?.is_active ?? false,
      last_verified_at: row?.last_verified_at?.toISOString() ?? null,
      last_error: row?.last_error ?? null,
      last_error_at: row?.last_error_at?.toISOString() ?? null,
      can_connect: isUsableSecret(this.secret),
      providers: AI_PROVIDERS.map((provider) => AI_PROVIDER_CATALOG[provider]),
    };
  }

  invalidate(company_id: number): void {
    this.cache.delete(company_id);
    this.incidents.delete(company_id);
    this.probes.delete(company_id);
  }

  /**
   * Cómo está la cuenta de IA del negocio. `error` = no sirve; `degraded` =
   * sirve pero ha fallado hace poco; `none` = no hay cuenta activa.
   */
  async health(company_id: number): Promise<AiProviderHealthView> {
    const row = await this.findRow(company_id);
    if (!row?.is_active) {
      return { state: 'none', provider_label: null, message: null };
    }
    const provider_label = AI_PROVIDER_CATALOG[row.provider].label;
    const view = (state: AiHealthState, message: string | null): AiProviderHealthView => ({
      state,
      provider_label,
      message,
    });
    if (row.last_error) {
      return view('error', row.last_error);
    }
    const api_key = decryptSecret(row.api_key_ciphertext, this.secret);
    if (!api_key) {
      return view('error', 'No se pudo leer tu llave guardada. Vuelve a conectarla.');
    }

    let probe = this.probes.get(company_id);
    if (!probe || Date.now() - probe.at >= HEALTH_PROBE_TTL_MS) {
      const verification = await this.runner.verify(row.provider, api_key);
      probe = { failure: verification.failure, at: Date.now() };
      this.probes.set(company_id, probe);
    }
    if (probe.failure) {
      const transient = TRANSIENT_FAILURES.has(probe.failure.kind);
      return view(transient ? 'degraded' : 'error', probe.failure.message);
    }

    const incident = this.incidents.get(company_id);
    if (incident && Date.now() - incident.at < HEALTH_INCIDENT_WINDOW_MS) {
      return view('degraded', incident.message);
    }
    return view('online', null);
  }

  async get(company_id: number): Promise<AiProviderConnectionView> {
    return this.toView(await this.findRow(company_id));
  }

  /** Verifica una llave sin guardarla (botón "Probar"). Nunca lanza. */
  async verify(
    company_id: number,
    provider: AiProvider,
    raw_key?: string | null,
  ): Promise<AiKeyVerificationView> {
    let api_key = normalizeApiKey(raw_key);
    if (!api_key) {
      // Sin llave nueva: se prueba la guardada (si es del mismo proveedor).
      const row = await this.findRow(company_id);
      const stored =
        row && row.provider === provider
          ? decryptSecret(row.api_key_ciphertext, this.secret)
          : null;
      if (!stored) {
        return { valid: false, message: 'Pega tu llave (API key) para probarla.' };
      }
      api_key = stored;
    }
    const verification = await this.runner.verify(provider, api_key);
    return { valid: verification.valid, message: verification.failure?.message ?? null };
  }

  /**
   * Conecta o actualiza la cuenta. Una llave nueva se VERIFICA antes de
   * guardarse: nunca queda conectada una llave que no funciona.
   */
  async save(
    company_id: number,
    input: SaveAiProviderConnectionInput,
  ): Promise<AiProviderConnectionView> {
    const secret = this.secret;
    if (!isUsableSecret(secret)) {
      throw new ServiceUnavailableException({
        message: 'El servidor aún no está listo para guardar llaves de IA. Contacta a soporte.',
        payload: { code: 'AI_KEYS_NOT_CONFIGURED' },
      });
    }

    const row = await this.findRow(company_id);
    const api_key = normalizeApiKey(input.api_key);
    const model = resolveProviderModel(input.provider, input.model);

    if (!api_key) {
      // Sin llave nueva solo se cambia modelo / encendido del MISMO proveedor.
      if (!row || row.provider !== input.provider) {
        throw new BadRequestException({
          message: 'Pega la llave (API key) de tu cuenta para conectarla.',
          payload: { code: 'AI_KEY_REQUIRED' },
        });
      }
      row.model = model;
      if (typeof input.is_active === 'boolean') {
        row.is_active = input.is_active;
      }
      const saved = await this.repo.save(row);
      this.invalidate(company_id);
      return this.toView(saved);
    }

    const verification = await this.runner.verify(input.provider, api_key);
    if (!verification.valid) {
      throw new UnprocessableEntityException({
        message: verification.failure?.message ?? 'No se pudo verificar la llave.',
        payload: { code: 'AI_KEY_INVALID', details: { kind: verification.failure?.kind ?? null } },
      });
    }

    const entity = row ?? this.repo.create({ company_id: String(company_id) });
    entity.provider = input.provider;
    entity.api_key_ciphertext = encryptSecret(api_key, secret);
    entity.api_key_last4 = keyLast4(api_key);
    entity.model = model;
    entity.is_active = typeof input.is_active === 'boolean' ? input.is_active : true;
    entity.last_verified_at = new Date();
    entity.last_error = null;
    entity.last_error_at = null;
    const saved = await this.repo.save(entity);
    this.invalidate(company_id);
    this.logger.log(
      { companyId: company_id, provider: input.provider, model },
      'Cuenta de IA conectada',
    );
    return this.toView(saved);
  }

  /** Desconecta la cuenta: el negocio vuelve a la IA de PlacePOS. */
  async remove(company_id: number): Promise<AiProviderConnectionView> {
    await this.repo.delete({ company_id: String(company_id) });
    this.invalidate(company_id);
    return this.toView(null);
  }

  /**
   * Credenciales activas del negocio o `null` (= IA de PlacePOS). Nunca lanza:
   * un fallo leyendo la BD tampoco debe tumbar al agente.
   */
  async resolve(company_id: number): Promise<TenantAiCredentials | null> {
    if (!Number.isSafeInteger(company_id) || company_id <= 0) {
      return null;
    }
    const cached = this.cache.get(company_id);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      return cached.credentials;
    }
    try {
      const row = await this.findRow(company_id);
      let credentials: TenantAiCredentials | null = null;
      if (row?.is_active) {
        const api_key = decryptSecret(row.api_key_ciphertext, this.secret);
        if (api_key) {
          credentials = {
            company_id,
            provider: row.provider,
            api_key,
            model: resolveProviderModel(row.provider, row.model),
          };
        } else {
          this.logger.error(
            { companyId: company_id },
            'La llave de IA guardada no se pudo descifrar',
          );
        }
      }
      this.cache.set(company_id, {
        credentials,
        has_error: Boolean(row?.last_error),
        at: Date.now(),
      });
      return credentials;
    } catch (error) {
      this.logger.warn({ err: error, companyId: company_id }, 'No se pudo leer la cuenta de IA');
      return null;
    }
  }

  /** `true` si el negocio usa su propia cuenta (sin tope diario de PlacePOS). */
  async usesOwnAccount(company_id: number): Promise<boolean> {
    return (await this.resolve(company_id)) !== null;
  }

  /** Registra el fallo de la llave para mostrárselo al dueño (nunca lanza). */
  async reportFailure(company_id: number, failure: ProviderFailure): Promise<void> {
    if (TRANSIENT_FAILURES.has(failure.kind)) {
      this.incidents.set(company_id, { message: failure.message, at: Date.now(), successes: 0 });
    }
    if (!PERSISTENT_FAILURES.has(failure.kind)) {
      return;
    }
    try {
      await this.repo.update(
        { company_id: String(company_id) },
        { last_error: failure.message, last_error_at: new Date() },
      );
      const cached = this.cache.get(company_id);
      if (cached) {
        cached.has_error = true;
      }
    } catch (error) {
      this.logger.warn(
        { err: error, companyId: company_id },
        'No se pudo registrar el fallo de IA',
      );
    }
  }

  /** Limpia el aviso de fallo cuando la llave vuelve a funcionar (nunca lanza). */
  async reportSuccess(company_id: number): Promise<void> {
    const incident = this.incidents.get(company_id);
    if (incident && ++incident.successes >= HEALTH_RECOVERY_SUCCESSES) {
      this.incidents.delete(company_id);
    }
    const cached = this.cache.get(company_id);
    if (!cached?.has_error) {
      return;
    }
    cached.has_error = false;
    try {
      await this.repo.update(
        { company_id: String(company_id) },
        { last_error: null, last_error_at: null },
      );
    } catch (error) {
      this.logger.warn({ err: error, companyId: company_id }, 'No se pudo limpiar el fallo de IA');
    }
  }
}

import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { AiConfig } from '@/config/ai.config';
import {
  AI_PROVIDER_RUNNER,
  AiProviderConnectionsService,
} from '@/modules/ai-providers/ai-provider-connections.service';
import { describeProviderFailure } from '@/modules/ai-providers/internal/provider-errors';
import type {
  ProviderRunner,
  TenantAiCredentials,
} from '@/modules/ai-providers/internal/provider-runner';

import {
  describeHttpFailure,
  describeTransportFailure,
  extractApiErrorDetail,
  isRetriableHttpFailure,
} from './gemini-errors';
import { buildStreamUrl } from './gemini-request';
import { parseGeminiEvent, splitSseEvents } from './gemini-sse';
import type {
  GeminiFunctionCall,
  GeminiPart,
  GeminiRequestBody,
  GeminiUsage,
} from './gemini.types';

/** Resultado de UNA ronda de generación (hasta que el modelo calla o pide tools). */
export interface GeminiRoundResult {
  /** Texto visible emitido en la ronda (ya entregado también por `onText`). */
  text: string;
  /** Partes crudas del modelo, para devolverlas en la siguiente ronda. */
  parts: GeminiPart[];
  functionCalls: GeminiFunctionCall[];
  finishReason?: string;
  blockReason?: string;
  /** Mensaje de error YA traducido al español, listo para el usuario. */
  error?: string;
  /** Tokens de la ronda (la última trama de Gemini trae el total). */
  usage?: GeminiUsage;
  /**
   * `proveedor/modelo` que respondió cuando fue la cuenta PROPIA del negocio
   * (p. ej. `openai/gpt-5-mini`). Ausente = IA de PlacePOS.
   */
  provider_model?: string;
}

/** Pausa antes del único reintento de un fallo transitorio. */
const RETRY_DELAY_MS = 600;

export interface GeminiRoundOptions {
  model: string;
  /** Se llama con cada pedacito de texto en cuanto llega. */
  onText: (text: string) => void;
  /** Aborta si el cliente cierra la conexión. */
  signal?: AbortSignal;
  /**
   * Negocio que consume. Si conectó su propia cuenta de IA, la ronda va con SU
   * llave (Gemini, OpenAI o Claude). Sin él, o sin cuenta propia: IA de
   * PlacePOS, exactamente como siempre.
   */
  company_id?: number;
  /**
   * Chat de Place y agente de ventas: la ronda SOLO puede ir con la cuenta del
   * negocio. Sin ella no se llama a ninguna IA (nunca se gasta la de PlacePOS).
   */
  own_account_only?: boolean;
}

/** Mensaje cuando una función exige la cuenta propia y no la hay. */
export const OWN_AI_REQUIRED_ERROR =
  'Conecta tu cuenta de IA en Configuraciones → Inteligencia artificial.';

/** Ronda de Gemini con el status HTTP del fallo, si lo hubo. */
interface GeminiRawRound {
  result: GeminiRoundResult;
  failedStatus?: number;
}

/**
 * Cliente HTTP de Gemini. Es la ÚNICA pieza impura del módulo: hace el fetch y
 * va empujando el texto al callback. Todo el parseo vive en `gemini-sse.ts`
 * (puro y testeado).
 */
@Injectable()
export class GeminiClient {
  private readonly logger = new Logger(GeminiClient.name);

  constructor(
    private readonly configService: ConfigService,
    @Optional() private readonly connections?: AiProviderConnectionsService,
    @Optional() @Inject(AI_PROVIDER_RUNNER) private readonly runner?: ProviderRunner,
  ) {}

  private get config(): AiConfig {
    return this.configService.getOrThrow<AiConfig>('ai');
  }

  /** `false` cuando el servidor no tiene llave configurada. */
  isEnabled(): boolean {
    return this.config.apiKey.length > 0;
  }

  /** Hay IA para el negocio: la de PlacePOS o su propia cuenta conectada. */
  async isEnabledFor(company_id: number): Promise<boolean> {
    if (this.isEnabled()) {
      return true;
    }
    return (await this.connections?.usesOwnAccount(company_id)) ?? false;
  }

  /** `true` si el negocio conectó su propia cuenta de IA y está activa. */
  async hasOwnAccount(company_id: number): Promise<boolean> {
    return (await this.connections?.usesOwnAccount(company_id)) ?? false;
  }

  /** Cuenta propia del negocio para ESTA ronda, o `null`. */
  private async tenantFor(company_id: number | undefined): Promise<TenantAiCredentials | null> {
    if (!company_id || !this.connections) {
      return null;
    }
    return this.connections.resolve(company_id);
  }

  resolveModel(requested?: string): string {
    const { defaultModel, allowedModels } = this.config;
    const model = requested?.trim();
    if (!model) {
      return defaultModel;
    }
    return allowedModels.includes(model) ? model : defaultModel;
  }

  isModelAllowed(model: string): boolean {
    return this.config.allowedModels.includes(model.trim());
  }

  get allowedModels(): string[] {
    return [...this.config.allowedModels];
  }

  async streamRound(
    body: GeminiRequestBody,
    options: GeminiRoundOptions,
  ): Promise<GeminiRoundResult> {
    const tenant = await this.tenantFor(options.company_id);
    if (!tenant) {
      if (options.own_account_only) {
        return { text: '', parts: [], functionCalls: [], error: OWN_AI_REQUIRED_ERROR };
      }
      return (await this.geminiRound(body, options, this.config.apiKey)).result;
    }
    return this.tenantRound(tenant, body, options);
  }

  /** Ronda con la cuenta propia del negocio. Nunca lanza. */
  private async tenantRound(
    tenant: TenantAiCredentials,
    body: GeminiRequestBody,
    options: GeminiRoundOptions,
  ): Promise<GeminiRoundResult> {
    const provider_model = `${tenant.provider}/${tenant.model}`;
    let result: GeminiRoundResult;
    let failure: ReturnType<typeof describeProviderFailure> | undefined;

    if (tenant.provider === 'gemini') {
      // El presupuesto de razonamiento es del modelo que pidió el proceso; con
      // otro modelo (p. ej. Pro, que no acepta 0) se deja el del modelo.
      const generationConfig = { ...body.generationConfig } as Record<string, unknown>;
      if (tenant.model !== options.model) {
        delete generationConfig.thinkingConfig;
      }
      const raw = await this.geminiRound(
        { ...body, generationConfig: generationConfig as GeminiRequestBody['generationConfig'] },
        { ...options, model: tenant.model },
        tenant.api_key,
      );
      result = raw.result;
      if (raw.failedStatus !== undefined) {
        failure = describeProviderFailure('gemini', { status: raw.failedStatus }, tenant.model);
        result = { ...result, error: failure.message };
      }
    } else if (this.runner) {
      const outcome = await this.runner.run(tenant, body, {
        onText: options.onText,
        signal: options.signal,
        timeoutMs: this.config.requestTimeoutMs,
      });
      result = outcome.result;
      failure = outcome.failure;
    } else {
      return { text: '', parts: [], functionCalls: [], error: 'Proveedor de IA no disponible.' };
    }

    if (failure) {
      this.logger.warn(
        { companyId: tenant.company_id, provider: tenant.provider, kind: failure.kind },
        'La cuenta de IA del negocio falló',
      );
      void this.connections?.reportFailure(tenant.company_id, failure);
    } else if (!result.error) {
      void this.connections?.reportSuccess(tenant.company_id);
    }
    return { ...result, provider_model };
  }

  private async geminiRound(
    body: GeminiRequestBody,
    { model, onText, signal }: GeminiRoundOptions,
    apiKey: string,
  ): Promise<GeminiRawRound> {
    const config = this.config;
    const url = buildStreamUrl(config.baseUrl, model, apiKey);

    const controller = new AbortController();
    const abortOuter = (): void => controller.abort();
    signal?.addEventListener('abort', abortOuter, { once: true });
    const timeout = setTimeout(() => controller.abort(), config.requestTimeoutMs);

    const accumulated: GeminiRoundResult = { text: '', parts: [], functionCalls: [] };

    try {
      // Un fallo reintentable (5xx o el 404 fantasma de Google) se reintenta UNA
      // vez con una pausa corta. Es seguro porque todavía no se emitió texto:
      // la respuesta o llega buena, o llega el error de verdad con su mensaje.
      let response: Response | null = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (signal?.aborted) {
          return { result: accumulated };
        }

        const current = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        if (current.ok) {
          response = current;
          break;
        }

        const rawBody = await current.text().catch(() => '');
        const retriable = attempt === 0 && isRetriableHttpFailure(current.status, rawBody);
        this.logger[retriable ? 'warn' : 'error'](
          {
            status: current.status,
            detail: extractApiErrorDetail(rawBody),
            model,
            attempt: attempt + 1,
            willRetry: retriable,
          },
          'Gemini respondió con error',
        );

        if (!retriable) {
          return {
            result: { ...accumulated, error: describeHttpFailure(current.status, rawBody) },
            failedStatus: current.status,
          };
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      }

      if (!response?.body) {
        return { result: { ...accumulated, error: describeHttpFailure(502) } };
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }

        buffer += decoder.decode(value, { stream: true });
        const { data, rest } = splitSseEvents(buffer);
        buffer = rest;

        for (const payload of data) {
          const event = parseGeminiEvent(payload);
          if (event.error) {
            accumulated.error = event.error;
            continue;
          }
          if (event.usage) {
            accumulated.usage = event.usage;
          }
          if (event.blockReason) {
            accumulated.blockReason = event.blockReason;
          }
          if (event.finishReason) {
            accumulated.finishReason = event.finishReason;
          }
          if (event.parts.length > 0) {
            accumulated.parts.push(...event.parts);
          }
          if (event.functionCalls.length > 0) {
            accumulated.functionCalls.push(...event.functionCalls);
          }
          if (event.text.length > 0) {
            accumulated.text += event.text;
            onText(event.text);
          }
        }
      }

      // Cola: lo que quedó sin separador final (Google no siempre lo manda).
      const tail = splitSseEvents(`${buffer}\n\n`);
      for (const payload of tail.data) {
        const event = parseGeminiEvent(payload);
        if (event.error) {
          accumulated.error = event.error;
          continue;
        }
        if (event.usage) {
          accumulated.usage = event.usage;
        }
        if (event.blockReason) {
          accumulated.blockReason = event.blockReason;
        }
        if (event.finishReason) {
          accumulated.finishReason = event.finishReason;
        }
        if (event.parts.length > 0) {
          accumulated.parts.push(...event.parts);
        }
        if (event.functionCalls.length > 0) {
          accumulated.functionCalls.push(...event.functionCalls);
        }
        if (event.text.length > 0) {
          accumulated.text += event.text;
          onText(event.text);
        }
      }

      return { result: accumulated };
    } catch (error) {
      // Aborto pedido por el cliente: no es un error que haya que reportar.
      if (signal?.aborted) {
        return { result: accumulated };
      }
      this.logger.error({ err: error, model }, 'Fallo de transporte hablando con Gemini');
      return { result: { ...accumulated, error: describeTransportFailure(error) } };
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abortOuter);
    }
  }
}

import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';

import type { GeminiRoundResult } from '@/modules/ai/internal/gemini-client';
import type { GeminiRequestBody } from '@/modules/ai/internal/gemini.types';

import { AI_PROVIDER_CATALOG, type AiProvider } from './ai-provider-catalog';
import { fromAnthropicResponse, toAnthropicRequest } from './anthropic-translate';
import { fromOpenAiResponse, toOpenAiRequest } from './openai-translate';
import { describeProviderFailure, type ProviderFailure } from './provider-errors';

/** Credenciales de IA ya descifradas de un negocio. Nunca salen del servidor. */
export interface TenantAiCredentials {
  company_id: number;
  provider: AiProvider;
  api_key: string;
  model: string;
}

export interface ProviderRoundOptions {
  onText: (text: string) => void;
  signal?: AbortSignal;
  timeoutMs: number;
}

/** Resultado de una ronda con el fallo clasificado (si lo hubo). */
export interface ProviderRoundOutcome {
  result: GeminiRoundResult;
  failure?: ProviderFailure;
}

export interface KeyVerification {
  valid: boolean;
  failure?: ProviderFailure;
}

/** Fábrica de clientes de los SDK: se reemplaza en los tests. */
export interface ProviderSdkFactory {
  openai(apiKey: string, timeoutMs: number): Pick<OpenAI, 'chat' | 'models'>;
  anthropic(apiKey: string, timeoutMs: number): Pick<Anthropic, 'beta' | 'models'>;
  fetch: typeof fetch;
}

export const defaultSdkFactory: ProviderSdkFactory = {
  openai: (apiKey, timeoutMs) => new OpenAI({ apiKey, timeout: timeoutMs, maxRetries: 1 }),
  anthropic: (apiKey, timeoutMs) => new Anthropic({ apiKey, timeout: timeoutMs, maxRetries: 1 }),
  fetch: (...args) => fetch(...args),
};

const VERIFY_TIMEOUT_MS = 15_000;
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

/**
 * Ejecuta rondas en OpenAI y Claude con la llave del negocio (Gemini con llave
 * propia lo sigue corriendo `GeminiClient`, con su streaming). Sin streaming:
 * el texto completo se entrega de una vez por `onText`. Nunca lanza.
 */
export class ProviderRunner {
  constructor(private readonly sdk: ProviderSdkFactory = defaultSdkFactory) {}

  async run(
    credentials: TenantAiCredentials,
    body: GeminiRequestBody,
    { onText, signal, timeoutMs }: ProviderRoundOptions,
  ): Promise<ProviderRoundOutcome> {
    const empty: GeminiRoundResult = { text: '', parts: [], functionCalls: [] };
    if (signal?.aborted) {
      return { result: empty };
    }
    try {
      let result: GeminiRoundResult;
      if (credentials.provider === 'openai') {
        const client = this.sdk.openai(credentials.api_key, timeoutMs);
        const completion = await client.chat.completions.create(
          toOpenAiRequest(body, credentials.model),
          { signal },
        );
        result = fromOpenAiResponse(completion);
      } else if (credentials.provider === 'anthropic') {
        const client = this.sdk.anthropic(credentials.api_key, timeoutMs);
        const message = await client.beta.messages.create(
          toAnthropicRequest(body, credentials.model),
          { signal },
        );
        result = fromAnthropicResponse(message);
      } else {
        // Gemini no pasa por aquí: lo corre GeminiClient.
        return {
          result: { ...empty, error: 'Proveedor de IA no soportado.' },
        };
      }
      if (result.text.length > 0) {
        onText(result.text);
      }
      return { result };
    } catch (error) {
      if (signal?.aborted) {
        return { result: empty };
      }
      const failure = describeProviderFailure(credentials.provider, error, credentials.model);
      return { result: { ...empty, error: failure.message }, failure };
    }
  }

  /** Comprueba que la llave funcione listando modelos. Nunca lanza. */
  async verify(provider: AiProvider, apiKey: string): Promise<KeyVerification> {
    try {
      if (provider === 'openai') {
        await this.sdk.openai(apiKey, VERIFY_TIMEOUT_MS).models.list();
      } else if (provider === 'anthropic') {
        await this.sdk.anthropic(apiKey, VERIFY_TIMEOUT_MS).models.list({ limit: 1 });
      } else {
        const response = await this.sdk.fetch(
          `${GEMINI_BASE_URL}/models?pageSize=1&key=${encodeURIComponent(apiKey)}`,
          { signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS) },
        );
        if (!response.ok) {
          const detail = await response.text().catch(() => '');
          // Google responde 400 (no 401) ante una llave inválida.
          const status = response.status === 400 && /api.key/i.test(detail) ? 401 : response.status;
          throw Object.assign(new Error(detail), { status });
        }
      }
      return { valid: true };
    } catch (error) {
      return { valid: false, failure: describeProviderFailure(provider, error) };
    }
  }
}

export const providerLabel = (provider: AiProvider): string => AI_PROVIDER_CATALOG[provider].label;

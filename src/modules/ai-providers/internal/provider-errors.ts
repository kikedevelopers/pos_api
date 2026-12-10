import { AI_PROVIDER_CATALOG, type AiProvider } from './ai-provider-catalog';

/**
 * Traducción de fallos de un proveedor de IA a mensajes en español para el
 * dueño del negocio. Puro.
 */

export type ProviderFailureKind =
  | 'invalid_key'
  | 'no_quota'
  | 'rate_limited'
  | 'model_unavailable'
  | 'bad_request'
  | 'unavailable'
  | 'network';

export interface ProviderFailure {
  kind: ProviderFailureKind;
  message: string;
}

const SETTINGS_HINT = 'Revísala en Configuraciones → Inteligencia artificial.';

/** Representación textual (en minúsculas) de un error, para buscar señales. */
const asText = (value: unknown): string => {
  if (typeof value === 'string') {
    return value;
  }
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return '';
    }
  }
  return typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
};

const errorText = (error: unknown): string => {
  if (!error || typeof error !== 'object') {
    return asText(error).toLowerCase();
  }
  const record = error as { message?: unknown; error?: unknown };
  return `${asText(record.message)} ${asText(record.error)}`.toLowerCase();
};

export const statusOf = (error: unknown): number | null => {
  if (!error || typeof error !== 'object') {
    return null;
  }
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' ? status : null;
};

/** Clasifica un error del SDK / HTTP de un proveedor. */
export const describeProviderFailure = (
  provider: AiProvider,
  error: unknown,
  model?: string,
): ProviderFailure => {
  const label = AI_PROVIDER_CATALOG[provider].label;
  const status = statusOf(error);
  const text = errorText(error);

  if (
    status === 401 ||
    status === 403 ||
    /api[_ ]?key.*(invalid|not valid)|invalid.*api[_ ]?key/.test(text)
  ) {
    return {
      kind: 'invalid_key',
      message: `La llave de ${label} no es válida o fue revocada. ${SETTINGS_HINT}`,
    };
  }
  if (
    status === 402 ||
    /insufficient_quota|credit balance|billing|exceeded your current quota|resource_exhausted.*quota/.test(
      text,
    )
  ) {
    return {
      kind: 'no_quota',
      message: `Tu cuenta de ${label} no tiene saldo o alcanzó su límite de uso. Recárgala en el sitio de ${label}.`,
    };
  }
  if (status === 429) {
    return {
      kind: 'rate_limited',
      message: `Tu cuenta de ${label} recibió demasiadas solicitudes seguidas. Intenta de nuevo en unos segundos.`,
    };
  }
  if (status === 404) {
    return {
      kind: 'model_unavailable',
      message: `El modelo${model ? ` ${model}` : ''} no está disponible en tu cuenta de ${label}. Elige otro modelo. ${SETTINGS_HINT}`,
    };
  }
  if (status === 400 || status === 413 || status === 422) {
    return {
      kind: 'bad_request',
      message: `${label} rechazó la solicitud. Intenta reformular tu mensaje.`,
    };
  }
  if (status !== null && status >= 500) {
    return {
      kind: 'unavailable',
      message: `${label} no está disponible en este momento. Intenta de nuevo en unos minutos.`,
    };
  }
  return {
    kind: 'network',
    message: `No se pudo conectar con ${label}. Revisa tu conexión e intenta de nuevo.`,
  };
};

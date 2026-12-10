/**
 * Catálogo de proveedores de IA que un negocio puede conectar con su propia
 * llave (API key). Puro: sin Nest ni red.
 *
 * Con una conexión activa, los procesos de IA del negocio (Place, el agente de
 * ventas, los seguimientos y la sugerencia de perfil) consumen SU cuenta en vez
 * de la de PlacePOS. Sin conexión, todo sigue igual: cuenta de Gemini de la
 * plataforma.
 */

export const AI_PROVIDERS = ['gemini', 'openai', 'anthropic'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

export interface AiProviderModel {
  id: string;
  label: string;
  /** Una línea para que el dueño elija sin saber de modelos. */
  hint: string;
}

export interface AiProviderInfo {
  provider: AiProvider;
  label: string;
  /** Dónde se crea la llave (se abre desde la app). */
  keys_url: string;
  /** Prefijo típico de la llave, para avisar si pegaron otra cosa. */
  key_prefix: string;
  default_model: string;
  models: AiProviderModel[];
}

/**
 * Modelos ofrecidos por proveedor. El primero de la lista es el de defecto.
 * Claude: Opus es el más capaz; Sonnet y Haiku, más rápidos y económicos.
 */
export const AI_PROVIDER_CATALOG: Record<AiProvider, AiProviderInfo> = {
  gemini: {
    provider: 'gemini',
    label: 'Google Gemini',
    keys_url: 'https://aistudio.google.com/app/apikey',
    key_prefix: 'AIza',
    default_model: 'gemini-flash-lite-latest',
    models: [
      {
        id: 'gemini-flash-lite-latest',
        label: 'Gemini Flash-Lite',
        hint: 'El más rápido y económico.',
      },
      {
        id: 'gemini-flash-latest',
        label: 'Gemini Flash',
        hint: 'Equilibrio entre costo y calidad.',
      },
      { id: 'gemini-pro-latest', label: 'Gemini Pro', hint: 'El más capaz, más costoso.' },
    ],
  },
  openai: {
    provider: 'openai',
    label: 'OpenAI (ChatGPT)',
    keys_url: 'https://platform.openai.com/api-keys',
    key_prefix: 'sk-',
    default_model: 'gpt-5-mini',
    models: [
      { id: 'gpt-5-mini', label: 'GPT-5 mini', hint: 'Rápido y económico.' },
      { id: 'gpt-5', label: 'GPT-5', hint: 'El más capaz, más costoso.' },
      { id: 'gpt-5-nano', label: 'GPT-5 nano', hint: 'El más barato, para negocios con poco uso.' },
    ],
  },
  anthropic: {
    provider: 'anthropic',
    label: 'Anthropic (Claude)',
    keys_url: 'https://platform.claude.com/settings/keys',
    key_prefix: 'sk-ant-',
    default_model: 'claude-opus-5-5',
    models: [
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', hint: 'El más capaz.' },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', hint: 'Rápido y muy capaz.' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', hint: 'El más rápido y económico.' },
    ],
  },
};

export const isAiProvider = (value: unknown): value is AiProvider =>
  typeof value === 'string' && (AI_PROVIDERS as readonly string[]).includes(value);

/** El modelo pedido si es del catálogo del proveedor; si no, el de defecto. */
export const resolveProviderModel = (provider: AiProvider, requested?: string | null): string => {
  const info = AI_PROVIDER_CATALOG[provider];
  const model = requested?.trim();
  return model && info.models.some((item) => item.id === model) ? model : info.default_model;
};

/** Últimos 4 caracteres de la llave: lo único que se le muestra al dueño. */
export const keyLast4 = (apiKey: string): string => apiKey.trim().slice(-4);

/** Normaliza lo que pegó el usuario (espacios, saltos, comillas). */
export const normalizeApiKey = (raw: string | null | undefined): string =>
  (raw ?? '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\s+/g, '');

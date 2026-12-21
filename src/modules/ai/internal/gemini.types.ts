/**
 * Tipos del protocolo de Google Gemini (`generateContent` / `streamGenerateContent`)
 * y del contrato interno del módulo `ai`.
 *
 * Solo modelamos lo que realmente usamos: texto, archivos del Files API
 * (`fileData`: fotos y PDF que adjunta el usuario) y function calling. Las partes
 * desconocidas (p.ej. `thoughtSignature` de los modelos con razonamiento) se
 * preservan tal cual porque hay que devolvérselas al modelo en la siguiente
 * ronda; por eso `GeminiPart` es abierto.
 */

export type ChatRole = 'user' | 'assistant';

/** Un turno del historial tal y como lo manda el cliente. */
export interface ChatTurn {
  role: ChatRole;
  content: string;
  /** Adjuntos del turno (ids de `ai_attachments`); solo en turnos del usuario. */
  attachment_ids?: string[];
}

export interface GeminiFunctionCall {
  name: string;
  args?: Record<string, unknown>;
}

export interface GeminiFunctionResponse {
  name: string;
  response: Record<string, unknown>;
}

/** Archivo ya subido al Files API de Google, referenciado por su URI. */
export interface GeminiFileData {
  mimeType: string;
  fileUri: string;
}

/** Archivo que viaja con la petición (foto, PDF o nota de voz). */
export interface GeminiInlineData {
  mimeType: string;
  /** Contenido en base64. */
  data: string;
}

export interface GeminiPart {
  text?: string;
  inlineData?: GeminiInlineData;
  fileData?: GeminiFileData;
  functionCall?: GeminiFunctionCall;
  functionResponse?: GeminiFunctionResponse;
  /** Marca las partes de "razonamiento": no se muestran al usuario. */
  thought?: boolean;
  /** Firma opaca del razonamiento; se devuelve intacta en la siguiente ronda. */
  thoughtSignature?: string;
  [key: string]: unknown;
}

export interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

/** Declaración de una herramienta (JSON Schema recortado que acepta Google). */
export interface GeminiFunctionDeclaration {
  name: string;
  description: string;
  parameters?: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface GeminiRequestBody {
  contents: GeminiContent[];
  systemInstruction?: { parts: GeminiPart[] };
  generationConfig: {
    temperature: number;
    topP: number;
    maxOutputTokens: number;
  };
  tools?: [{ functionDeclarations: GeminiFunctionDeclaration[] }];
  /**
   * Cómo puede usar las herramientas. `NONE` obliga a responder con TEXTO
   * aunque estén declaradas (p. ej. en la última ronda permitida).
   */
  toolConfig?: { functionCallingConfig: { mode: 'AUTO' | 'ANY' | 'NONE' } };
}

/** Un evento SSE ya parseado del stream de Gemini. */
/**
 * Consumo de tokens que informa Gemini (`usageMetadata`). En streaming cada
 * trama trae el acumulado de la ronda: la última es el total de esa ronda.
 */
export interface GeminiUsage {
  /** Entrada: prompt de sistema + historial + resultados de herramientas. */
  prompt_tokens: number;
  /** Salida visible (`candidatesTokenCount`). */
  output_tokens: number;
  /** Razonamiento interno del modelo (`thoughtsTokenCount`); se cobra como salida. */
  thoughts_tokens: number;
  /** Parte de la entrada servida desde caché (`cachedContentTokenCount`). */
  cached_tokens: number;
  total_tokens: number;
}

export interface GeminiStreamEvent {
  /** Texto visible acumulable (excluye partes de razonamiento). */
  text: string;
  /** Partes crudas del candidato, para reenviarlas en la siguiente ronda. */
  parts: GeminiPart[];
  functionCalls: GeminiFunctionCall[];
  finishReason?: string;
  /** Motivo por el que el prompt fue bloqueado por seguridad, si aplica. */
  blockReason?: string;
  /** Error embebido en el propio stream (Google los manda como data JSON). */
  error?: string;
  /** Consumo acumulado de la ronda hasta esta trama, si Gemini lo informó. */
  usage?: GeminiUsage;
}

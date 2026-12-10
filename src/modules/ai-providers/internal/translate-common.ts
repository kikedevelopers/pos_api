import type {
  GeminiContent,
  GeminiFunctionDeclaration,
  GeminiPart,
  GeminiRequestBody,
} from '@/modules/ai/internal/gemini.types';

/**
 * Piezas comunes de los traductores Gemini → OpenAI / Anthropic. Puro.
 *
 * El formato INTERNO del sistema sigue siendo el de Gemini (`GeminiRequestBody`
 * y `GeminiPart`): los consumidores (Place, el agente, los seguimientos) no
 * cambian. Solo en el borde se traduce al proveedor que conectó el negocio.
 */

/** Clave (no enviada a Google) con el id de la llamada del proveedor. */
export const CALL_ID_KEY = 'provider_call_id';

/** Tokens mínimos para modelos que razonan antes de responder. */
export const MIN_REASONING_OUTPUT_TOKENS = 4096;

/** ¿El body trae archivos o audio? Eso solo lo sabe leer Gemini (Files API). */
export const hasGoogleOnlyParts = (body: GeminiRequestBody): boolean =>
  body.contents.some((content) =>
    content.parts.some((part) => part.fileData !== undefined || part.inlineData !== undefined),
  );

export const systemTextOf = (body: GeminiRequestBody): string =>
  (body.systemInstruction?.parts ?? [])
    .map((part) => part.text ?? '')
    .filter((text) => text.trim().length > 0)
    .join('\n\n');

/** Texto visible de unas partes (sin las de razonamiento). */
export const textOf = (parts: GeminiPart[]): string =>
  parts
    .filter((part) => typeof part.text === 'string' && part.thought !== true)
    .map((part) => part.text as string)
    .filter((text) => text.length > 0)
    .join('\n\n');

/** Id estable de una llamada: el del proveedor si lo trae, si no uno derivado. */
export const callIdOf = (part: GeminiPart, contentIndex: number, callIndex: number): string => {
  const stored = part[CALL_ID_KEY];
  return typeof stored === 'string' && stored.length > 0
    ? stored
    : `call_${contentIndex}_${callIndex}`;
};

/**
 * Ids de las llamadas de un turno del modelo, en orden. Las respuestas del
 * turno siguiente (`functionResponse`) se emparejan con ellos POR ORDEN, que es
 * como las construyen todos los consumidores.
 */
export const callIdsOf = (content: GeminiContent, contentIndex: number): string[] =>
  content.parts
    .filter((part) => part.functionCall !== undefined)
    .map((part, callIndex) => callIdOf(part, contentIndex, callIndex));

/** Herramientas usadas en el historial (para declararlas si la ronda no trae). */
export const toolNamesInHistory = (body: GeminiRequestBody): string[] => {
  const names = new Set<string>();
  for (const content of body.contents) {
    for (const part of content.parts) {
      if (part.functionCall?.name) {
        names.add(part.functionCall.name);
      }
      if (part.functionResponse?.name) {
        names.add(part.functionResponse.name);
      }
    }
  }
  return [...names];
};

export const declarationsOf = (body: GeminiRequestBody): GeminiFunctionDeclaration[] =>
  body.tools?.[0]?.functionDeclarations ?? [];

/** Esquema de parámetros de una herramienta (los proveedores exigen `object`). */
export const parametersOf = (
  declaration: Pick<GeminiFunctionDeclaration, 'parameters'>,
): { type: 'object'; properties: Record<string, unknown>; required?: string[] } => ({
  type: 'object',
  properties: declaration.parameters?.properties ?? {},
  ...(declaration.parameters?.required?.length
    ? { required: declaration.parameters.required }
    : {}),
});

/** Resultado de una herramienta como texto (los proveedores lo reciben así). */
export const stringifyToolResponse = (response: unknown): string => {
  try {
    return JSON.stringify(response ?? {});
  } catch {
    return '{}';
  }
};

/** Argumentos que devolvió el modelo (JSON); `{}` si no se entienden. */
export const parseToolArguments = (raw: unknown): Record<string, unknown> => {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

/** Modo de herramientas pedido (`NONE` = responder con texto). */
export const toolModeOf = (body: GeminiRequestBody): 'AUTO' | 'ANY' | 'NONE' =>
  body.toolConfig?.functionCallingConfig.mode ?? 'AUTO';

import type {
  BetaContentBlockParam,
  BetaMessage,
  BetaMessageParam,
  BetaToolUnion,
  MessageCreateParamsNonStreaming,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';

import type { GeminiRoundResult } from '@/modules/ai/internal/gemini-client';
import type {
  GeminiPart,
  GeminiRequestBody,
  GeminiUsage,
} from '@/modules/ai/internal/gemini.types';

import {
  CALL_ID_KEY,
  MIN_REASONING_OUTPUT_TOKENS,
  callIdsOf,
  declarationsOf,
  parametersOf,
  parseToolArguments,
  stringifyToolResponse,
  systemTextOf,
  textOf,
  toolModeOf,
  toolNamesInHistory,
  PORTABLE_IMAGE_TYPES,
  UNREADABLE_FILE_NOTE,
} from './translate-common';

/**
 * Clave (no enviada a Google) con el contenido CRUDO que devolvió Claude en un
 * turno. Se le reenvía intacto en la siguiente ronda: la API exige recibir de
 * vuelta sus bloques de razonamiento (`thinking`) tal cual.
 */
export const ANTHROPIC_CONTENT_KEY = 'anthropic_content';

/** Beta del respaldo automático del servidor ante un rechazo del modelo. */
export const SERVER_FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** Modelos que aceptan `fallbacks: 'default'` (Haiku no tiene respaldo). */
const supportsServerFallback = (model: string): boolean =>
  /^claude-(opus|sonnet|fable)-/.test(model);

type UserBlock = BetaContentBlockParam;

/** Contenido crudo de Claude guardado en las partes de un turno, si lo hay. */
const rawContentOf = (parts: GeminiPart[]): BetaContentBlockParam[] | null => {
  for (const part of parts) {
    const raw = part[ANTHROPIC_CONTENT_KEY];
    if (Array.isArray(raw) && raw.length > 0) {
      return raw as BetaContentBlockParam[];
    }
  }
  return null;
};

/** Turno del usuario con archivos: texto, fotos y PDF en su orden. */
const userBlocksOf = (parts: GeminiPart[]): UserBlock[] =>
  parts.flatMap((part): UserBlock[] => {
    if (part.inlineData) {
      const { mimeType, data } = part.inlineData;
      if (mimeType === 'application/pdf') {
        return [{ type: 'document', source: { type: 'base64', media_type: mimeType, data } }];
      }
      return PORTABLE_IMAGE_TYPES.has(mimeType)
        ? [
            {
              type: 'image',
              source: { type: 'base64', media_type: mimeType as 'image/jpeg', data },
            },
          ]
        : [{ type: 'text', text: UNREADABLE_FILE_NOTE }];
    }
    return part.text ? [{ type: 'text', text: part.text }] : [];
  });

/** Traduce el body interno (formato Gemini) a la Messages API de Claude. */
export const toAnthropicRequest = (
  body: GeminiRequestBody,
  model: string,
): MessageCreateParamsNonStreaming => {
  const messages: BetaMessageParam[] = [];

  // Claude exige alternancia: turnos seguidos del mismo rol se fusionan.
  const push = (role: 'user' | 'assistant', blocks: UserBlock[]): void => {
    if (blocks.length === 0) {
      return;
    }
    const last = messages[messages.length - 1];
    if (last && last.role === role && Array.isArray(last.content)) {
      // Los tool_result deben ir antes que el texto en un turno del usuario.
      const merged = [...last.content, ...blocks];
      last.content =
        role === 'user'
          ? [
              ...merged.filter((block) => block.type === 'tool_result'),
              ...merged.filter((block) => block.type !== 'tool_result'),
            ]
          : merged;
      return;
    }
    messages.push({ role, content: blocks });
  };

  let pendingCallIds: string[] = [];

  body.contents.forEach((content, contentIndex) => {
    if (content.role === 'model') {
      const raw = rawContentOf(content.parts);
      if (raw) {
        pendingCallIds = raw
          .filter((block) => block.type === 'tool_use')
          .map((block) => (block as { id: string }).id);
        push('assistant', raw);
        return;
      }
      const ids = callIdsOf(content, contentIndex);
      pendingCallIds = ids;
      const blocks: UserBlock[] = [];
      const text = textOf(content.parts);
      if (text) {
        blocks.push({ type: 'text', text });
      }
      content.parts
        .filter((part) => part.functionCall !== undefined)
        .forEach((part, index) => {
          blocks.push({
            type: 'tool_use',
            id: ids[index],
            name: part.functionCall?.name ?? '',
            input: part.functionCall?.args ?? {},
          });
        });
      push('assistant', blocks);
      return;
    }

    const blocks: UserBlock[] = [];
    let responseIndex = 0;
    for (const part of content.parts) {
      if (!part.functionResponse) {
        continue;
      }
      const id = pendingCallIds[responseIndex] ?? `call_orphan_${contentIndex}_${responseIndex}`;
      responseIndex += 1;
      blocks.push({
        type: 'tool_result',
        tool_use_id: id,
        content: stringifyToolResponse(part.functionResponse.response),
      });
    }
    pendingCallIds = [];
    if (content.parts.some((part) => part.inlineData)) {
      blocks.push(...userBlocksOf(content.parts));
    } else if (textOf(content.parts)) {
      const text = textOf(content.parts);
      blocks.push({ type: 'text', text });
    }
    push('user', blocks);
  });

  const declared = declarationsOf(body);
  // Claude rechaza un historial con herramientas si la ronda no las declara:
  // se declaran mínimas y se prohíbe usarlas (responde con texto).
  const names = declared.length > 0 ? [] : toolNamesInHistory(body);
  const tools: BetaToolUnion[] =
    declared.length > 0
      ? declared.map((declaration) => ({
          name: declaration.name,
          description: declaration.description,
          input_schema: parametersOf(declaration),
        }))
      : names.map((name) => ({
          name,
          description: name,
          input_schema: { type: 'object' as const, properties: {} },
        }));

  // Los modelos actuales de Claude no aceptan forzar herramientas (`any`):
  // se pide `auto` y el prompt guía. `none` sí se respeta.
  const mode = declared.length > 0 ? toolModeOf(body) : 'NONE';
  const system = systemTextOf(body);
  const fallback = supportsServerFallback(model);

  return {
    model,
    // El razonamiento consume del mismo tope: nunca se pide menos del mínimo.
    max_tokens: Math.max(
      Math.trunc(body.generationConfig.maxOutputTokens),
      MIN_REASONING_OUTPUT_TOKENS,
    ),
    messages,
    ...(system ? { system } : {}),
    ...(tools.length > 0
      ? {
          tools,
          tool_choice: mode === 'NONE' ? { type: 'none' as const } : { type: 'auto' as const },
        }
      : {}),
    // Chat y atención al cliente: esfuerzo bajo = respuestas rápidas y baratas.
    output_config: { effort: 'low' },
    // Caché automática del prefijo (sistema + herramientas): abarata cada ronda.
    cache_control: { type: 'ephemeral' },
    ...(fallback ? { betas: [SERVER_FALLBACK_BETA], fallbacks: 'default' as const } : {}),
  };
};

const toUsage = (usage: BetaMessage['usage'] | undefined): GeminiUsage | undefined => {
  if (!usage) {
    return undefined;
  }
  const cached = usage.cache_read_input_tokens ?? 0;
  const created = usage.cache_creation_input_tokens ?? 0;
  const prompt = (usage.input_tokens ?? 0) + cached + created;
  const output = usage.output_tokens ?? 0;
  return {
    prompt_tokens: prompt,
    output_tokens: output,
    thoughts_tokens: 0,
    cached_tokens: cached,
    total_tokens: prompt + output,
  };
};

const FINISH_REASONS: Record<string, string> = {
  end_turn: 'STOP',
  tool_use: 'STOP',
  stop_sequence: 'STOP',
  pause_turn: 'STOP',
  max_tokens: 'MAX_TOKENS',
  model_context_window_exceeded: 'MAX_TOKENS',
  refusal: 'SAFETY',
};

/** Traduce la respuesta de Claude al resultado de ronda interno. */
export const fromAnthropicResponse = (message: BetaMessage): GeminiRoundResult => {
  const content = message.content ?? [];
  const text = content
    .filter((block) => block.type === 'text')
    .map((block) => (block as { text: string }).text)
    .join('');

  const functionCalls: GeminiRoundResult['functionCalls'] = [];
  const parts: GeminiPart[] = [];
  for (const block of content) {
    if (block.type !== 'tool_use') {
      continue;
    }
    const functionCall = { name: block.name, args: parseToolArguments(block.input) };
    functionCalls.push(functionCall);
    parts.push({ functionCall, [CALL_ID_KEY]: block.id });
  }
  if (text) {
    parts.unshift({ text });
  }
  // El contenido crudo viaja en la primera parte para reenviarlo intacto.
  const first: GeminiPart = parts[0] ?? { text: '' };
  first[ANTHROPIC_CONTENT_KEY] = content;
  if (parts.length === 0) {
    parts.push(first);
  }

  return {
    text,
    parts,
    functionCalls,
    finishReason: FINISH_REASONS[message.stop_reason ?? 'end_turn'] ?? 'STOP',
    usage: toUsage(message.usage),
  };
};

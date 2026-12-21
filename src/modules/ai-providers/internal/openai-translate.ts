import type {
  ChatCompletion,
  ChatCompletionContentPart,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';

import type { GeminiRoundResult } from '@/modules/ai/internal/gemini-client';
import type {
  GeminiPart,
  GeminiRequestBody,
  GeminiUsage,
} from '@/modules/ai/internal/gemini.types';

import {
  CALL_ID_KEY,
  MIN_REASONING_OUTPUT_TOKENS,
  PORTABLE_IMAGE_TYPES,
  UNREADABLE_FILE_NOTE,
  callIdsOf,
  declarationsOf,
  parametersOf,
  parseToolArguments,
  stringifyToolResponse,
  systemTextOf,
  textOf,
  toolModeOf,
  toolNamesInHistory,
} from './translate-common';

/** Modelos de OpenAI que razonan: no aceptan `temperature` distinta de 1. */
export const isOpenAiReasoningModel = (model: string): boolean => /^(gpt-5|o\d)/i.test(model);

/** Turno del usuario con archivos: texto, fotos y PDF en su orden. */
const userContentOf = (parts: GeminiPart[]): ChatCompletionContentPart[] =>
  parts.flatMap((part): ChatCompletionContentPart[] => {
    if (part.inlineData) {
      const { mimeType, data } = part.inlineData;
      const url = `data:${mimeType};base64,${data}`;
      if (mimeType === 'application/pdf') {
        return [{ type: 'file', file: { filename: 'adjunto.pdf', file_data: url } }];
      }
      return PORTABLE_IMAGE_TYPES.has(mimeType)
        ? [{ type: 'image_url', image_url: { url } }]
        : [{ type: 'text', text: UNREADABLE_FILE_NOTE }];
    }
    return part.text ? [{ type: 'text', text: part.text }] : [];
  });

/** Traduce el body interno (formato Gemini) a Chat Completions de OpenAI. */
export const toOpenAiRequest = (
  body: GeminiRequestBody,
  model: string,
): ChatCompletionCreateParamsNonStreaming => {
  const messages: ChatCompletionMessageParam[] = [];
  const system = systemTextOf(body);
  if (system) {
    messages.push({ role: 'system', content: system });
  }

  // Ids de las llamadas del último turno del modelo, para emparejar respuestas.
  let pendingCallIds: string[] = [];

  body.contents.forEach((content, contentIndex) => {
    if (content.role === 'model') {
      const ids = callIdsOf(content, contentIndex);
      const calls = content.parts.filter((part) => part.functionCall !== undefined);
      const text = textOf(content.parts);
      pendingCallIds = ids;
      if (calls.length === 0) {
        if (text) {
          messages.push({ role: 'assistant', content: text });
        }
        return;
      }
      messages.push({
        role: 'assistant',
        content: text || null,
        tool_calls: calls.map((part, index) => ({
          id: ids[index],
          type: 'function' as const,
          function: {
            name: part.functionCall?.name ?? '',
            arguments: stringifyToolResponse(part.functionCall?.args ?? {}),
          },
        })),
      });
      return;
    }

    // Turno del usuario: primero las respuestas de herramientas, luego el texto.
    let responseIndex = 0;
    for (const part of content.parts) {
      if (!part.functionResponse) {
        continue;
      }
      const id = pendingCallIds[responseIndex] ?? `call_orphan_${contentIndex}_${responseIndex}`;
      responseIndex += 1;
      messages.push({
        role: 'tool',
        tool_call_id: id,
        content: stringifyToolResponse(part.functionResponse.response),
      });
    }
    pendingCallIds = [];
    if (content.parts.some((part) => part.inlineData)) {
      messages.push({ role: 'user', content: userContentOf(content.parts) });
      return;
    }
    const text = textOf(content.parts);
    if (text) {
      messages.push({ role: 'user', content: text });
    }
  });

  const declared = declarationsOf(body);
  // Si la ronda no declara herramientas pero el historial las usó, se declaran
  // mínimas y se prohíbe usarlas: así el modelo responde con texto.
  const names = declared.length > 0 ? [] : toolNamesInHistory(body);
  const tools: ChatCompletionTool[] =
    declared.length > 0
      ? declared.map((declaration) => ({
          type: 'function' as const,
          function: {
            name: declaration.name,
            description: declaration.description,
            parameters: parametersOf(declaration),
          },
        }))
      : names.map((name) => ({
          type: 'function' as const,
          function: { name, description: name, parameters: { type: 'object', properties: {} } },
        }));

  const mode = declared.length > 0 ? toolModeOf(body) : 'NONE';
  const reasoning = isOpenAiReasoningModel(model);
  const requested = Math.trunc(body.generationConfig.maxOutputTokens);

  return {
    model,
    messages,
    ...(tools.length > 0
      ? {
          tools,
          tool_choice:
            mode === 'NONE'
              ? ('none' as const)
              : mode === 'ANY'
                ? ('required' as const)
                : ('auto' as const),
        }
      : {}),
    ...(reasoning
      ? {
          reasoning_effort: 'low' as const,
          max_completion_tokens: Math.max(requested, MIN_REASONING_OUTPUT_TOKENS),
        }
      : {
          temperature: body.generationConfig.temperature,
          max_completion_tokens: requested,
        }),
  };
};

const FINISH_REASONS: Record<string, string> = {
  stop: 'STOP',
  tool_calls: 'STOP',
  function_call: 'STOP',
  length: 'MAX_TOKENS',
  content_filter: 'SAFETY',
};

const toUsage = (usage: ChatCompletion['usage']): GeminiUsage | undefined => {
  if (!usage) {
    return undefined;
  }
  const thoughts = usage.completion_tokens_details?.reasoning_tokens ?? 0;
  return {
    prompt_tokens: usage.prompt_tokens ?? 0,
    output_tokens: Math.max(0, (usage.completion_tokens ?? 0) - thoughts),
    thoughts_tokens: thoughts,
    cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
    total_tokens: usage.total_tokens ?? 0,
  };
};

/** Traduce la respuesta de OpenAI al resultado de ronda interno. */
export const fromOpenAiResponse = (completion: ChatCompletion): GeminiRoundResult => {
  const choice = completion.choices?.[0];
  const message = choice?.message;
  const text = typeof message?.content === 'string' ? message.content : '';
  const parts: GeminiPart[] = [];
  if (text) {
    parts.push({ text });
  }

  const functionCalls: GeminiRoundResult['functionCalls'] = [];
  for (const call of message?.tool_calls ?? []) {
    if (call.type !== 'function') {
      continue;
    }
    const functionCall = {
      name: call.function.name,
      args: parseToolArguments(call.function.arguments),
    };
    functionCalls.push(functionCall);
    parts.push({ functionCall, [CALL_ID_KEY]: call.id });
  }

  const refusal = typeof message?.refusal === 'string' && message.refusal.length > 0;
  return {
    text,
    parts,
    functionCalls,
    finishReason: refusal ? 'SAFETY' : (FINISH_REASONS[choice?.finish_reason ?? 'stop'] ?? 'STOP'),
    usage: toUsage(completion.usage),
  };
};

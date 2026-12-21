import type { BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { ChatCompletion } from 'openai/resources/chat/completions';

import type { GeminiRequestBody } from '@/modules/ai/internal/gemini.types';

import {
  ANTHROPIC_CONTENT_KEY,
  SERVER_FALLBACK_BETA,
  fromAnthropicResponse,
  toAnthropicRequest,
} from '../internal/anthropic-translate';
import {
  fromOpenAiResponse,
  isOpenAiReasoningModel,
  toOpenAiRequest,
} from '../internal/openai-translate';
import {
  CALL_ID_KEY,
  UNREADABLE_FILE_NOTE,
  audioPartOf,
  parseToolArguments,
  stringifyToolResponse,
} from '../internal/translate-common';
import { ProviderRunner } from '../internal/provider-runner';

const TOOL = {
  name: 'search_products',
  description: 'Busca productos',
  parameters: { type: 'object' as const, properties: { q: { type: 'string' } }, required: ['q'] },
};

/** Conversación con UNA ronda de herramientas ya resuelta. */
const toolLoopBody = (overrides: Partial<GeminiRequestBody> = {}): GeminiRequestBody => ({
  systemInstruction: { parts: [{ text: 'Eres Place.' }] },
  contents: [
    { role: 'user', parts: [{ text: '¿Tienes arroz?' }] },
    {
      role: 'model',
      parts: [
        { text: 'Déjame revisar.' },
        { functionCall: { name: 'search_products', args: { q: 'arroz' } } },
        { functionCall: { name: 'search_products', args: { q: 'diana' } } },
      ],
    },
    {
      role: 'user',
      parts: [
        { functionResponse: { name: 'search_products', response: { items: [1] } } },
        { functionResponse: { name: 'search_products', response: { items: [] } } },
      ],
    },
  ],
  generationConfig: { temperature: 0.7, topP: 0.95, maxOutputTokens: 1024 },
  tools: [{ functionDeclarations: [TOOL] }],
  ...overrides,
});

describe('translate-common', () => {
  it('audioPartOf encuentra la nota de voz y no confunde una foto', () => {
    expect(audioPartOf(toolLoopBody())).toBeNull();
    const withFile = toolLoopBody();
    withFile.contents[0].parts.unshift({ inlineData: { mimeType: 'image/png', data: 'AA' } });
    expect(audioPartOf(withFile)).toBeNull();
    withFile.contents[0].parts.unshift({ inlineData: { mimeType: 'audio/ogg', data: 'BB' } });
    expect(audioPartOf(withFile)).toEqual({ mimeType: 'audio/ogg', data: 'BB' });
  });

  it('archivos: foto y PDF viajan a OpenAI y a Claude; HEIC avisa que no se puede', () => {
    const body = toolLoopBody();
    body.contents[0].parts.unshift(
      { inlineData: { mimeType: 'image/png', data: 'IMG' } },
      { inlineData: { mimeType: 'application/pdf', data: 'PDF' } },
      { inlineData: { mimeType: 'image/heic', data: 'HEIC' } },
    );
    const openai = toOpenAiRequest(body, 'gpt-5-mini').messages[1];
    expect(openai.content).toEqual([
      { type: 'image_url', image_url: { url: 'data:image/png;base64,IMG' } },
      {
        type: 'file',
        file: { filename: 'adjunto.pdf', file_data: 'data:application/pdf;base64,PDF' },
      },
      { type: 'text', text: UNREADABLE_FILE_NOTE },
      { type: 'text', text: '¿Tienes arroz?' },
    ]);
    const claude = toAnthropicRequest(body, 'claude-opus-5-5').messages[0];
    expect(claude.content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'IMG' } },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'PDF' } },
      { type: 'text', text: UNREADABLE_FILE_NOTE },
      { type: 'text', text: '¿Tienes arroz?' },
    ]);
  });

  it('parseToolArguments tolera JSON inválido y objetos', () => {
    expect(parseToolArguments('{"a":1}')).toEqual({ a: 1 });
    expect(parseToolArguments('no json')).toEqual({});
    expect(parseToolArguments('[1,2]')).toEqual({});
    expect(parseToolArguments('')).toEqual({});
    expect(parseToolArguments({ b: 2 })).toEqual({ b: 2 });
    expect(parseToolArguments(null)).toEqual({});
  });

  it('stringifyToolResponse nunca lanza (referencias circulares)', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(stringifyToolResponse(circular)).toBe('{}');
    expect(stringifyToolResponse(undefined)).toBe('{}');
  });
});

describe('OpenAI · toOpenAiRequest', () => {
  it('traduce sistema, turnos, llamadas y respuestas emparejadas por orden', () => {
    const request = toOpenAiRequest(toolLoopBody(), 'gpt-5-mini');
    expect(request.model).toBe('gpt-5-mini');
    expect(request.messages[0]).toEqual({ role: 'system', content: 'Eres Place.' });
    expect(request.messages[1]).toEqual({ role: 'user', content: '¿Tienes arroz?' });
    const assistant = request.messages[2] as {
      role: string;
      content: string;
      tool_calls: Array<{ id: string; function: { name: string; arguments: string } }>;
    };
    expect(assistant.role).toBe('assistant');
    expect(assistant.content).toBe('Déjame revisar.');
    expect(assistant.tool_calls.map((c) => c.function.arguments)).toEqual([
      '{"q":"arroz"}',
      '{"q":"diana"}',
    ]);
    const [first, second] = assistant.tool_calls.map((c) => c.id);
    expect(first).not.toBe(second);
    expect(request.messages[3]).toEqual({
      role: 'tool',
      tool_call_id: first,
      content: '{"items":[1]}',
    });
    expect(request.messages[4]).toEqual({
      role: 'tool',
      tool_call_id: second,
      content: '{"items":[]}',
    });
  });

  it('usa el id real del proveedor guardado en la parte', () => {
    const body = toolLoopBody();
    body.contents[1].parts[1][CALL_ID_KEY] = 'call_real_A';
    const request = toOpenAiRequest(body, 'gpt-5-mini');
    expect((request.messages[3] as { tool_call_id: string }).tool_call_id).toBe('call_real_A');
  });

  it('declara herramientas en formato function y modo auto', () => {
    const request = toOpenAiRequest(toolLoopBody(), 'gpt-5-mini');
    expect(request.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'search_products',
          description: 'Busca productos',
          parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
        },
      },
    ]);
    expect(request.tool_choice).toBe('auto');
  });

  it('NONE → tool_choice none; ANY → required', () => {
    const none = toOpenAiRequest(
      toolLoopBody({ toolConfig: { functionCallingConfig: { mode: 'NONE' } } }),
      'gpt-5-mini',
    );
    expect(none.tool_choice).toBe('none');
    const any = toOpenAiRequest(
      toolLoopBody({ toolConfig: { functionCallingConfig: { mode: 'ANY' } } }),
      'gpt-5-mini',
    );
    expect(any.tool_choice).toBe('required');
  });

  it('sin herramientas declaradas pero con historial de herramientas: las declara mínimas y prohíbe usarlas', () => {
    const request = toOpenAiRequest(toolLoopBody({ tools: undefined }), 'gpt-5-mini');
    expect(request.tools?.map((t) => (t as { function: { name: string } }).function.name)).toEqual([
      'search_products',
    ]);
    expect(request.tool_choice).toBe('none');
  });

  it('sin herramientas en ningún lado no manda tools ni tool_choice', () => {
    const request = toOpenAiRequest(
      {
        contents: [{ role: 'user', parts: [{ text: 'hola' }] }],
        generationConfig: { temperature: 0.2, topP: 1, maxOutputTokens: 300 },
      },
      'gpt-5-mini',
    );
    expect(request.tools).toBeUndefined();
    expect(request.tool_choice).toBeUndefined();
    expect(request.messages).toEqual([{ role: 'user', content: 'hola' }]);
  });

  it('modelos que razonan: sin temperature, esfuerzo bajo y tope mínimo de tokens', () => {
    const request = toOpenAiRequest(toolLoopBody(), 'gpt-5-mini');
    expect(request.temperature).toBeUndefined();
    expect(request.reasoning_effort).toBe('low');
    expect(request.max_completion_tokens).toBe(4096);
  });

  it('modelos que no razonan conservan temperature y el tope pedido', () => {
    const request = toOpenAiRequest(toolLoopBody(), 'gpt-4.1-mini');
    expect(request.temperature).toBe(0.7);
    expect(request.max_completion_tokens).toBe(1024);
    expect(request.reasoning_effort).toBeUndefined();
  });

  it('isOpenAiReasoningModel', () => {
    expect(isOpenAiReasoningModel('gpt-5')).toBe(true);
    expect(isOpenAiReasoningModel('o4-mini')).toBe(true);
    expect(isOpenAiReasoningModel('gpt-4.1')).toBe(false);
  });

  it('omite las partes de razonamiento (thought) del texto', () => {
    const request = toOpenAiRequest(
      {
        contents: [
          { role: 'user', parts: [{ text: 'hola' }] },
          { role: 'model', parts: [{ text: 'pensando', thought: true }, { text: 'Hola!' }] },
        ],
        generationConfig: { temperature: 0, topP: 1, maxOutputTokens: 300 },
      },
      'gpt-5-mini',
    );
    expect(request.messages[1]).toEqual({ role: 'assistant', content: 'Hola!' });
  });
});

describe('OpenAI · fromOpenAiResponse', () => {
  const completion = (message: Record<string, unknown>, finish = 'stop', usage?: unknown) =>
    ({ choices: [{ message, finish_reason: finish }], usage }) as unknown as ChatCompletion;

  it('texto + uso de tokens (razonamiento aparte)', () => {
    const result = fromOpenAiResponse(
      completion({ content: 'Hola' }, 'stop', {
        prompt_tokens: 100,
        completion_tokens: 30,
        total_tokens: 130,
        completion_tokens_details: { reasoning_tokens: 10 },
        prompt_tokens_details: { cached_tokens: 40 },
      }),
    );
    expect(result.text).toBe('Hola');
    expect(result.parts).toEqual([{ text: 'Hola' }]);
    expect(result.finishReason).toBe('STOP');
    expect(result.usage).toEqual({
      prompt_tokens: 100,
      output_tokens: 20,
      thoughts_tokens: 10,
      cached_tokens: 40,
      total_tokens: 130,
    });
  });

  it('llamadas a herramientas con su id guardado', () => {
    const result = fromOpenAiResponse(
      completion(
        {
          content: null,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'search_products', arguments: '{"q":"x"}' },
            },
            { id: 'call_2', type: 'custom', custom: { name: 'z', input: '' } },
          ],
        },
        'tool_calls',
      ),
    );
    expect(result.functionCalls).toEqual([{ name: 'search_products', args: { q: 'x' } }]);
    expect(result.parts).toEqual([
      { functionCall: { name: 'search_products', args: { q: 'x' } }, [CALL_ID_KEY]: 'call_1' },
    ]);
    expect(result.finishReason).toBe('STOP');
    expect(result.usage).toBeUndefined();
  });

  it('length → MAX_TOKENS; content_filter y refusal → SAFETY', () => {
    expect(fromOpenAiResponse(completion({ content: 'a' }, 'length')).finishReason).toBe(
      'MAX_TOKENS',
    );
    expect(fromOpenAiResponse(completion({ content: '' }, 'content_filter')).finishReason).toBe(
      'SAFETY',
    );
    expect(fromOpenAiResponse(completion({ content: null, refusal: 'no' })).finishReason).toBe(
      'SAFETY',
    );
  });

  it('respuesta vacía no rompe', () => {
    const result = fromOpenAiResponse({ choices: [] } as unknown as ChatCompletion);
    expect(result).toMatchObject({ text: '', parts: [], functionCalls: [], finishReason: 'STOP' });
  });
});

describe('Claude · toAnthropicRequest', () => {
  it('traduce sistema, tool_use y tool_result emparejados', () => {
    const request = toAnthropicRequest(toolLoopBody(), 'claude-haiku-5-5');
    expect(request.system).toBe('Eres Place.');
    expect(request.messages[0]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: '¿Tienes arroz?' }],
    });
    const assistant = request.messages[1].content as Array<{
      type: string;
      id?: string;
      input?: unknown;
    }>;
    expect(assistant.map((b) => b.type)).toEqual(['text', 'tool_use', 'tool_use']);
    expect(assistant[1].input).toEqual({ q: 'arroz' });
    const results = request.messages[2].content as Array<{
      type: string;
      tool_use_id: string;
      content: string;
    }>;
    expect(results.map((b) => b.tool_use_id)).toEqual([assistant[1].id, assistant[2].id]);
    expect(results[0].content).toBe('{"items":[1]}');
  });

  it('declara herramientas con input_schema y modo auto; nunca fuerza any', () => {
    const request = toAnthropicRequest(
      toolLoopBody({ toolConfig: { functionCallingConfig: { mode: 'ANY' } } }),
      'claude-haiku-5-5',
    );
    expect(request.tools).toEqual([
      {
        name: 'search_products',
        description: 'Busca productos',
        input_schema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      },
    ]);
    expect(request.tool_choice).toEqual({ type: 'auto' });
  });

  it('NONE → tool_choice none', () => {
    const request = toAnthropicRequest(
      toolLoopBody({ toolConfig: { functionCallingConfig: { mode: 'NONE' } } }),
      'claude-haiku-5-5',
    );
    expect(request.tool_choice).toEqual({ type: 'none' });
  });

  it('sin herramientas pero con historial: declaraciones mínimas + none', () => {
    const request = toAnthropicRequest(toolLoopBody({ tools: undefined }), 'claude-haiku-5-5');
    expect(request.tools).toEqual([
      {
        name: 'search_products',
        description: 'search_products',
        input_schema: { type: 'object', properties: {} },
      },
    ]);
    expect(request.tool_choice).toEqual({ type: 'none' });
  });

  it('esfuerzo bajo, caché automática y tope mínimo de tokens; sin temperature', () => {
    const request = toAnthropicRequest(toolLoopBody(), 'claude-haiku-5-5');
    expect(request.output_config).toEqual({ effort: 'low' });
    expect(request.cache_control).toEqual({ type: 'ephemeral' });
    expect(request.max_tokens).toBe(4096);
    expect((request as unknown as Record<string, unknown>).temperature).toBeUndefined();
  });

  it('Opus/Sonnet usan el respaldo del servidor; Haiku no', () => {
    const opus = toAnthropicRequest(toolLoopBody(), 'claude-opus-5-5');
    expect(opus.betas).toEqual([SERVER_FALLBACK_BETA]);
    expect(opus.fallbacks).toBe('default');
    const sonnet = toAnthropicRequest(toolLoopBody(), 'claude-sonnet-5-5');
    expect(sonnet.fallbacks).toBe('default');
    const haiku = toAnthropicRequest(toolLoopBody(), 'claude-haiku-5-5');
    expect(haiku.betas).toBeUndefined();
    expect(haiku.fallbacks).toBeUndefined();
  });

  it('reenvía INTACTO el contenido crudo de Claude (bloques de razonamiento) y empareja con sus ids', () => {
    const raw = [
      { type: 'thinking', thinking: '', signature: 'sig' },
      { type: 'tool_use', id: 'toolu_A', name: 'search_products', input: { q: 'arroz' } },
    ];
    const body = toolLoopBody();
    body.contents[1] = {
      role: 'model',
      parts: [
        {
          functionCall: { name: 'search_products', args: { q: 'arroz' } },
          [ANTHROPIC_CONTENT_KEY]: raw,
        },
      ],
    };
    body.contents[2] = {
      role: 'user',
      parts: [{ functionResponse: { name: 'search_products', response: { ok: true } } }],
    };
    const request = toAnthropicRequest(body, 'claude-opus-5-5');
    expect(request.messages[1].content).toBe(raw);
    expect((request.messages[2].content as Array<{ tool_use_id: string }>)[0].tool_use_id).toBe(
      'toolu_A',
    );
  });

  it('fusiona turnos seguidos del usuario con los tool_result primero', () => {
    const body = toolLoopBody();
    body.contents.push({ role: 'user', parts: [{ text: 'Responde ya.' }] });
    const request = toAnthropicRequest(body, 'claude-haiku-5-5');
    expect(request.messages).toHaveLength(3);
    const last = request.messages[2].content as Array<{ type: string }>;
    expect(last.map((b) => b.type)).toEqual(['tool_result', 'tool_result', 'text']);
  });

  it('sin sistema no manda system', () => {
    const request = toAnthropicRequest(
      {
        contents: [{ role: 'user', parts: [{ text: 'hola' }] }],
        generationConfig: { temperature: 0, topP: 1, maxOutputTokens: 8000 },
      },
      'claude-haiku-5-5',
    );
    expect(request.system).toBeUndefined();
    expect(request.tools).toBeUndefined();
    expect(request.max_tokens).toBe(8000);
  });
});

describe('Claude · fromAnthropicResponse', () => {
  const message = (content: unknown[], stop_reason = 'end_turn', usage?: unknown) =>
    ({ content, stop_reason, usage }) as unknown as BetaMessage;

  it('texto, llamadas y contenido crudo guardado para la siguiente ronda', () => {
    const content = [
      { type: 'thinking', thinking: '', signature: 's' },
      { type: 'text', text: 'Busco…' },
      { type: 'tool_use', id: 'toolu_1', name: 'search_products', input: { q: 'x' } },
    ];
    const result = fromAnthropicResponse(message(content, 'tool_use'));
    expect(result.text).toBe('Busco…');
    expect(result.functionCalls).toEqual([{ name: 'search_products', args: { q: 'x' } }]);
    expect(result.parts[0]).toMatchObject({ text: 'Busco…' });
    expect(result.parts[0][ANTHROPIC_CONTENT_KEY]).toBe(content);
    expect(result.parts[1]).toMatchObject({ [CALL_ID_KEY]: 'toolu_1' });
    expect(result.finishReason).toBe('STOP');
  });

  it('uso de tokens suma la caché a la entrada', () => {
    const result = fromAnthropicResponse(
      message([{ type: 'text', text: 'ok' }], 'end_turn', {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 20,
      }),
    );
    expect(result.usage).toEqual({
      prompt_tokens: 130,
      output_tokens: 5,
      thoughts_tokens: 0,
      cached_tokens: 100,
      total_tokens: 135,
    });
  });

  it('refusal → SAFETY; max_tokens → MAX_TOKENS', () => {
    expect(fromAnthropicResponse(message([], 'refusal')).finishReason).toBe('SAFETY');
    expect(
      fromAnthropicResponse(message([{ type: 'text', text: 'a' }], 'max_tokens')).finishReason,
    ).toBe('MAX_TOKENS');
  });

  it('respuesta sin bloques deja una parte con el contenido crudo vacío', () => {
    const result = fromAnthropicResponse(message([]));
    expect(result.text).toBe('');
    expect(result.parts).toHaveLength(1);
    expect(result.functionCalls).toEqual([]);
  });
});

describe('ProviderRunner · notas de voz', () => {
  const body: GeminiRequestBody = {
    contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/ogg', data: 'AAAA' } }] }],
    generationConfig: { temperature: 0, topP: 1, maxOutputTokens: 10 },
  };
  const options = { onText: jest.fn(), timeoutMs: 1000 };

  it('OpenAI las transcribe con la llave del negocio', async () => {
    const create = jest.fn().mockResolvedValue({ text: 'quiero uva pasa' });
    const openai = jest.fn().mockReturnValue({ audio: { transcriptions: { create } } });
    const runner = new ProviderRunner({ openai, anthropic: jest.fn(), fetch });
    const { result } = await runner.run(
      { company_id: 7, provider: 'openai', api_key: 'sk-own', model: 'gpt-5-mini' },
      body,
      options,
    );
    expect(openai).toHaveBeenCalledWith('sk-own', 1000);
    expect(result.text).toBe('quiero uva pasa');
  });

  it('Claude no escucha audios: error sin llamar ni culpar a la llave', async () => {
    const anthropic = jest.fn();
    const runner = new ProviderRunner({ openai: jest.fn(), anthropic, fetch });
    const outcome = await runner.run(
      { company_id: 7, provider: 'anthropic', api_key: 'sk-ant', model: 'claude-opus-5-5' },
      body,
      options,
    );
    expect(outcome.result.error).toMatch(/notas de voz/);
    expect(outcome.failure).toBeUndefined();
    expect(anthropic).not.toHaveBeenCalled();
  });
});

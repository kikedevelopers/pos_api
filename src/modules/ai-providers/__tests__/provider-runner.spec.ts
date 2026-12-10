import type { GeminiRequestBody } from '@/modules/ai/internal/gemini.types';

import { describeProviderFailure } from '../internal/provider-errors';
import {
  ProviderRunner,
  type ProviderSdkFactory,
  type TenantAiCredentials,
} from '../internal/provider-runner';

const BODY: GeminiRequestBody = {
  contents: [{ role: 'user', parts: [{ text: 'hola' }] }],
  generationConfig: { temperature: 0.5, topP: 1, maxOutputTokens: 500 },
};

const creds = (provider: TenantAiCredentials['provider'], model: string): TenantAiCredentials => ({
  company_id: 7,
  provider,
  api_key: 'KEY',
  model,
});

const apiError = (status: number, message = 'fail') =>
  Object.assign(new Error(message), { status });

function makeSdk() {
  const openaiCreate = jest.fn();
  const openaiModels = jest.fn().mockResolvedValue({ data: [] });
  const anthropicCreate = jest.fn();
  const anthropicModels = jest.fn().mockResolvedValue({ data: [] });
  const fetchMock = jest.fn();
  const openaiFactory = jest.fn(() => ({
    chat: { completions: { create: openaiCreate } },
    models: { list: openaiModels },
  }));
  const anthropicFactory = jest.fn(() => ({
    beta: { messages: { create: anthropicCreate } },
    models: { list: anthropicModels },
  }));
  const sdk = {
    openai: openaiFactory,
    anthropic: anthropicFactory,
    fetch: fetchMock,
  } as unknown as ProviderSdkFactory;
  return {
    runner: new ProviderRunner(sdk),
    openaiCreate,
    openaiModels,
    anthropicCreate,
    anthropicModels,
    fetchMock,
    openaiFactory,
    anthropicFactory,
  };
}

describe('ProviderRunner.run', () => {
  it('OpenAI: traduce, llama con la llave del negocio y entrega el texto por onText', async () => {
    const h = makeSdk();
    h.openaiCreate.mockResolvedValue({
      choices: [{ message: { content: 'Hola 👋' }, finish_reason: 'stop' }],
    });
    const onText = jest.fn();
    const signal = new AbortController().signal;
    const outcome = await h.runner.run(creds('openai', 'gpt-5-mini'), BODY, {
      onText,
      signal,
      timeoutMs: 1000,
    });
    expect(h.openaiFactory).toHaveBeenCalledWith('KEY', 1000);
    expect(h.openaiCreate).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-5-mini' }), {
      signal,
    });
    expect(onText).toHaveBeenCalledWith('Hola 👋');
    expect(outcome.result.text).toBe('Hola 👋');
    expect(outcome.failure).toBeUndefined();
  });

  it('Claude: usa la Messages API beta con el modelo del negocio', async () => {
    const h = makeSdk();
    h.anthropicCreate.mockResolvedValue({
      content: [{ type: 'text', text: 'Listo' }],
      stop_reason: 'end_turn',
    });
    const outcome = await h.runner.run(creds('anthropic', 'claude-haiku-5-5'), BODY, {
      onText: jest.fn(),
      timeoutMs: 1000,
    });
    expect(h.anthropicCreate).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'claude-haiku-5-5' }),
      { signal: undefined },
    );
    expect(outcome.result.text).toBe('Listo');
  });

  it('sin texto no llama onText', async () => {
    const h = makeSdk();
    h.anthropicCreate.mockResolvedValue({
      content: [{ type: 'tool_use', id: 't', name: 'x', input: {} }],
      stop_reason: 'tool_use',
    });
    const onText = jest.fn();
    await h.runner.run(creds('anthropic', 'claude-haiku-5-5'), BODY, { onText, timeoutMs: 1000 });
    expect(onText).not.toHaveBeenCalled();
  });

  it('un fallo del proveedor se devuelve clasificado y nunca lanza', async () => {
    const h = makeSdk();
    h.openaiCreate.mockRejectedValue(apiError(401));
    const outcome = await h.runner.run(creds('openai', 'gpt-5-mini'), BODY, {
      onText: jest.fn(),
      timeoutMs: 1000,
    });
    expect(outcome.failure?.kind).toBe('invalid_key');
    expect(outcome.result.error).toMatch(/llave de OpenAI/);
    expect(outcome.result.functionCalls).toEqual([]);
  });

  it('abortado antes de empezar: no llama al proveedor', async () => {
    const h = makeSdk();
    const controller = new AbortController();
    controller.abort();
    const outcome = await h.runner.run(creds('openai', 'gpt-5-mini'), BODY, {
      onText: jest.fn(),
      signal: controller.signal,
      timeoutMs: 1000,
    });
    expect(h.openaiCreate).not.toHaveBeenCalled();
    expect(outcome.result.error).toBeUndefined();
  });

  it('abortado durante la llamada: sin error (lo pidió el cliente)', async () => {
    const h = makeSdk();
    const controller = new AbortController();
    h.openaiCreate.mockImplementation(async () => {
      controller.abort();
      throw new Error('aborted');
    });
    const outcome = await h.runner.run(creds('openai', 'gpt-5-mini'), BODY, {
      onText: jest.fn(),
      signal: controller.signal,
      timeoutMs: 1000,
    });
    expect(outcome.result.error).toBeUndefined();
    expect(outcome.failure).toBeUndefined();
  });

  it('Gemini no pasa por el runner (lo corre GeminiClient)', async () => {
    const h = makeSdk();
    const outcome = await h.runner.run(creds('gemini', 'gemini-flash-latest'), BODY, {
      onText: jest.fn(),
      timeoutMs: 1000,
    });
    expect(outcome.result.error).toBe('Proveedor de IA no soportado.');
  });
});

describe('ProviderRunner.verify', () => {
  it('OpenAI y Claude: llave válida si listar modelos funciona', async () => {
    const h = makeSdk();
    await expect(h.runner.verify('openai', 'k')).resolves.toEqual({ valid: true });
    await expect(h.runner.verify('anthropic', 'k')).resolves.toEqual({ valid: true });
    expect(h.anthropicModels).toHaveBeenCalledWith({ limit: 1 });
  });

  it('llave rechazada → inválida con mensaje claro', async () => {
    const h = makeSdk();
    h.anthropicModels.mockRejectedValue(apiError(401));
    const result = await h.runner.verify('anthropic', 'k');
    expect(result.valid).toBe(false);
    expect(result.failure?.kind).toBe('invalid_key');
    expect(result.failure?.message).toMatch(/Claude/);
  });

  it('Gemini: consulta la lista de modelos con la llave', async () => {
    const h = makeSdk();
    h.fetchMock.mockResolvedValue({ ok: true });
    await expect(h.runner.verify('gemini', 'AIza k')).resolves.toEqual({ valid: true });
    expect(String(h.fetchMock.mock.calls[0][0])).toContain('key=AIza%20k');
  });

  it('Gemini: el 400 de "API key not valid" cuenta como llave inválida', async () => {
    const h = makeSdk();
    h.fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => '{"error":{"message":"API key not valid. Please pass a valid API key."}}',
    });
    const result = await h.runner.verify('gemini', 'k');
    expect(result).toMatchObject({ valid: false, failure: { kind: 'invalid_key' } });
  });

  it('error de red → inválida, nunca lanza', async () => {
    const h = makeSdk();
    h.fetchMock.mockRejectedValue(new Error('ECONNRESET'));
    const result = await h.runner.verify('gemini', 'k');
    expect(result).toMatchObject({ valid: false, failure: { kind: 'network' } });
  });
});

describe('describeProviderFailure', () => {
  it.each([
    [401, 'invalid_key'],
    [403, 'invalid_key'],
    [402, 'no_quota'],
    [429, 'rate_limited'],
    [404, 'model_unavailable'],
    [400, 'bad_request'],
    [500, 'unavailable'],
    [529, 'unavailable'],
  ])('status %i → %s', (status, kind) => {
    expect(describeProviderFailure('openai', apiError(status)).kind).toBe(kind);
  });

  it('429 por cuota agotada es "sin saldo", no ráfaga', () => {
    const failure = describeProviderFailure(
      'openai',
      apiError(429, 'You exceeded your current quota, please check your plan and billing details.'),
    );
    expect(failure.kind).toBe('no_quota');
    expect(failure.message).toMatch(/saldo/);
  });

  it('modelo no disponible menciona el modelo', () => {
    expect(describeProviderFailure('anthropic', apiError(404), 'claude-x').message).toContain(
      'claude-x',
    );
  });

  it('sin status → error de conexión', () => {
    expect(describeProviderFailure('gemini', new Error('fetch failed')).kind).toBe('network');
    expect(describeProviderFailure('gemini', 'raro').kind).toBe('network');
  });
});

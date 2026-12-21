import type { ConfigService } from '@nestjs/config';

import { GeminiClient, OWN_AI_REQUIRED_ERROR } from '@/modules/ai/internal/gemini-client';
import type { GeminiRequestBody } from '@/modules/ai/internal/gemini.types';

import type { AiProviderConnectionsService } from '../ai-provider-connections.service';
import type { ProviderRunner, TenantAiCredentials } from '../internal/provider-runner';

// ---------------------------------------------------------------------------
// Enrutamiento por negocio en GeminiClient: sin cuenta propia todo va por la
// IA de PlacePOS EXACTAMENTE como antes; con cuenta propia va por la llave del
// negocio; archivos y audios siempre por PlacePOS.
// ---------------------------------------------------------------------------

const CONFIG = {
  apiKey: 'PLATFORM-KEY',
  baseUrl: 'https://gemini.test/v1beta',
  defaultModel: 'gemini-flash-lite-latest',
  allowedModels: ['gemini-flash-lite-latest', 'gemini-flash-latest'],
  temperature: 0.7,
  maxOutputTokens: 1024,
  requestTimeoutMs: 5000,
  maxToolRounds: 2,
};

const BODY: GeminiRequestBody = {
  contents: [{ role: 'user', parts: [{ text: 'hola' }] }],
  generationConfig: { temperature: 0.5, topP: 1, maxOutputTokens: 500 },
};

const sseResponse = (text: string) => {
  const payload = `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] })}\n\n`;
  return new Response(payload, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
};

function build(opts: { tenant?: TenantAiCredentials | null; platformKey?: string } = {}) {
  const config = {
    getOrThrow: () => ({ ...CONFIG, apiKey: opts.platformKey ?? CONFIG.apiKey }),
  } as unknown as ConfigService;
  const connections = {
    resolve: jest.fn(async () => opts.tenant ?? null),
    usesOwnAccount: jest.fn(async () => Boolean(opts.tenant)),
    reportFailure: jest.fn(async () => undefined),
    reportSuccess: jest.fn(async () => undefined),
  };
  const runner = {
    run: jest.fn(async () => ({
      result: { text: 'de OpenAI', parts: [{ text: 'de OpenAI' }], functionCalls: [] },
    })),
  };
  const client = new GeminiClient(
    config,
    connections as unknown as AiProviderConnectionsService,
    runner as unknown as ProviderRunner,
  );
  return { client, connections, runner };
}

const fetchSpy = jest.spyOn(global, 'fetch');

afterEach(() => fetchSpy.mockReset());
afterAll(() => fetchSpy.mockRestore());

describe('GeminiClient · sin cuenta propia (comportamiento de siempre)', () => {
  it('sin company_id usa la llave de PlacePOS y no consulta conexiones', async () => {
    const { client, connections } = build({ tenant: null });
    fetchSpy.mockResolvedValue(sseResponse('Hola'));
    const result = await client.streamRound(BODY, {
      model: 'gemini-flash-lite-latest',
      onText: jest.fn(),
    });
    expect(connections.resolve).not.toHaveBeenCalled();
    expect(String(fetchSpy.mock.calls[0][0])).toContain('key=PLATFORM-KEY');
    expect(result.text).toBe('Hola');
    expect(result.provider_model).toBeUndefined();
  });

  it('con company_id pero sin conexión: llave de PlacePOS', async () => {
    const { client, connections } = build({ tenant: null });
    fetchSpy.mockResolvedValue(sseResponse('Hola'));
    await client.streamRound(BODY, {
      model: 'gemini-flash-lite-latest',
      onText: jest.fn(),
      company_id: 7,
    });
    expect(connections.resolve).toHaveBeenCalledWith(7);
    expect(String(fetchSpy.mock.calls[0][0])).toContain('key=PLATFORM-KEY');
  });

  it('funciona aunque el módulo de conexiones no esté (instancias antiguas / tests)', async () => {
    const client = new GeminiClient({ getOrThrow: () => CONFIG } as unknown as ConfigService);
    fetchSpy.mockResolvedValue(sseResponse('ok'));
    const result = await client.streamRound(BODY, { model: 'm', onText: jest.fn(), company_id: 7 });
    expect(result.text).toBe('ok');
    await expect(client.isEnabledFor(7)).resolves.toBe(true);
  });
});

describe('GeminiClient · con cuenta propia', () => {
  it('Gemini propio: misma ruta con la llave y el modelo del negocio', async () => {
    const { client, connections } = build({
      tenant: {
        company_id: 7,
        provider: 'gemini',
        api_key: 'TENANT-KEY',
        model: 'gemini-flash-latest',
      },
    });
    fetchSpy.mockResolvedValue(sseResponse('Hola'));
    const result = await client.streamRound(
      {
        ...BODY,
        generationConfig: {
          ...BODY.generationConfig,
          thinkingConfig: { thinkingBudget: 0 },
        } as never,
      },
      { model: 'gemini-flash-lite-latest', onText: jest.fn(), company_id: 7 },
    );
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toContain('key=TENANT-KEY');
    expect(String(url)).toContain('/models/gemini-flash-latest:');
    // Otro modelo: el presupuesto de razonamiento del proceso no se arrastra.
    expect(
      JSON.parse(String((init as RequestInit).body)).generationConfig.thinkingConfig,
    ).toBeUndefined();
    expect(result.provider_model).toBe('gemini/gemini-flash-latest');
    await new Promise(setImmediate);
    expect(connections.reportSuccess).toHaveBeenCalledWith(7);
  });

  it('Gemini propio con el MISMO modelo conserva el thinkingConfig del proceso', async () => {
    const { client } = build({
      tenant: {
        company_id: 7,
        provider: 'gemini',
        api_key: 'T',
        model: 'gemini-flash-lite-latest',
      },
    });
    fetchSpy.mockResolvedValue(sseResponse('x'));
    await client.streamRound(
      {
        ...BODY,
        generationConfig: {
          ...BODY.generationConfig,
          thinkingConfig: { thinkingBudget: 0 },
        } as never,
      },
      { model: 'gemini-flash-lite-latest', onText: jest.fn(), company_id: 7 },
    );
    const body = JSON.parse(String((fetchSpy.mock.calls[0][1] as RequestInit).body));
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
  });

  it('Gemini propio con llave inválida: mensaje claro y se registra el fallo', async () => {
    const { client, connections } = build({
      tenant: { company_id: 7, provider: 'gemini', api_key: 'BAD', model: 'gemini-flash-latest' },
    });
    fetchSpy.mockResolvedValue(new Response('{"error":{"message":"denied"}}', { status: 403 }));
    const result = await client.streamRound(BODY, { model: 'm', onText: jest.fn(), company_id: 7 });
    expect(result.error).toMatch(/llave de Google Gemini/);
    expect(connections.reportFailure).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ kind: 'invalid_key' }),
    );
  });

  it('OpenAI/Claude: va por el runner, nunca llama a Google', async () => {
    const tenant: TenantAiCredentials = {
      company_id: 7,
      provider: 'openai',
      api_key: 'sk',
      model: 'gpt-5-mini',
    };
    const { client, runner } = build({ tenant });
    const onText = jest.fn();
    const result = await client.streamRound(BODY, {
      model: 'gemini-flash-lite-latest',
      onText,
      company_id: 7,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(runner.run).toHaveBeenCalledWith(tenant, BODY, {
      onText,
      signal: undefined,
      timeoutMs: 5000,
    });
    expect(result).toMatchObject({ text: 'de OpenAI', provider_model: 'openai/gpt-5-mini' });
  });

  it('un fallo del proveedor se registra y se devuelve como error', async () => {
    const { client, runner, connections } = build({
      tenant: { company_id: 7, provider: 'anthropic', api_key: 'k', model: 'claude-haiku-5-5' },
    });
    runner.run.mockResolvedValueOnce({
      result: { text: '', parts: [], functionCalls: [], error: 'Sin saldo' },
      failure: { kind: 'no_quota', message: 'Sin saldo' },
    } as never);
    const result = await client.streamRound(BODY, { model: 'm', onText: jest.fn(), company_id: 7 });
    expect(result.error).toBe('Sin saldo');
    expect(connections.reportFailure).toHaveBeenCalledWith(7, {
      kind: 'no_quota',
      message: 'Sin saldo',
    });
    expect(connections.reportSuccess).not.toHaveBeenCalled();
  });

  const AUDIO: GeminiRequestBody = {
    ...BODY,
    contents: [
      {
        role: 'user',
        parts: [{ inlineData: { mimeType: 'audio/ogg', data: 'AA' } }, { text: 'transcribe' }],
      },
    ],
  };

  it('archivos y audio van con la llave del negocio, nunca con la de PlacePOS', async () => {
    const { client } = build({
      tenant: { company_id: 7, provider: 'gemini', api_key: 'OWN-KEY', model: 'm' },
    });
    fetchSpy.mockResolvedValue(sseResponse('transcrito'));
    const result = await client.streamRound(AUDIO, {
      model: 'm',
      onText: jest.fn(),
      company_id: 7,
      own_account_only: true,
    });
    expect(String(fetchSpy.mock.calls[0][0])).toContain('key=OWN-KEY');
    expect(result.text).toBe('transcrito');
  });

  it('own_account_only sin cuenta propia: error, sin llamar a ninguna IA', async () => {
    const { client, runner } = build({ tenant: null });
    const result = await client.streamRound(BODY, {
      model: 'm',
      onText: jest.fn(),
      company_id: 7,
      own_account_only: true,
    });
    expect(result.error).toBe(OWN_AI_REQUIRED_ERROR);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('isEnabledFor: sin llave de PlacePOS, la cuenta propia habilita la IA', async () => {
    const withTenant = build({
      platformKey: '',
      tenant: { company_id: 7, provider: 'openai', api_key: 'sk', model: 'gpt-5-mini' },
    });
    expect(withTenant.client.isEnabled()).toBe(false);
    await expect(withTenant.client.isEnabledFor(7)).resolves.toBe(true);
    const none = build({ platformKey: '', tenant: null });
    await expect(none.client.isEnabledFor(7)).resolves.toBe(false);
  });
});

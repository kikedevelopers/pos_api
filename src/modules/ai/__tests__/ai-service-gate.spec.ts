import { ForbiddenException } from '@nestjs/common';

import { AiService } from '../ai.service';

// ---------------------------------------------------------------------------
// Gate de acceso por cuenta: Place exige `companies.ai_enabled = true` Y la
// cuenta de IA propia del negocio. Nunca consume la IA de PlacePOS.
// ---------------------------------------------------------------------------

const USER = { user_id: 1, type: 'owner' } as never;
const ACTOR = { companyId: 7, isAdmin: true, permissions: new Set<string>(), userId: 1 };

function build(opts: {
  geminiEnabled: boolean;
  companyAiEnabled: boolean | null;
  /** Créditos que quedan hoy (ya no limitan: el negocio paga su IA). */
  remaining?: number;
  /** `false` = el negocio no ha conectado su IA (por defecto sí). */
  ownAccount?: boolean;
  /** `false` = instancia sin el módulo de conexiones (como antes). */
  withConnections?: boolean;
}) {
  const remaining = opts.remaining ?? 5;
  const credits = {
    status: jest.fn().mockResolvedValue({ daily_limit: 5, used_today: 5 - remaining, remaining }),
    reserve: jest.fn().mockResolvedValue(
      remaining > 0
        ? {
            company_id: 7,
            day: '2026-10-17',
            status: { daily_limit: 5, used_today: 6 - remaining, remaining: remaining - 1 },
          }
        : null,
    ),
    refund: jest.fn().mockResolvedValue(undefined),
  };
  const streamExecute = jest.fn().mockResolvedValue(undefined);
  const greetingExecute = jest.fn().mockResolvedValue({ text: 'hola', source: 'ai' });
  const resolveExecute = jest.fn().mockResolvedValue(ACTOR);

  const geminiClient = {
    isEnabled: jest.fn().mockReturnValue(opts.geminiEnabled),
    isEnabledFor: jest.fn().mockResolvedValue(opts.geminiEnabled),
    resolveModel: jest.fn().mockReturnValue('gemini-flash-lite-latest'),
    allowedModels: ['gemini-flash-lite-latest'],
  };

  // company === null simula "no existe" → sin acceso.
  const company =
    opts.companyAiEnabled === null ? null : { id: '7', ai_enabled: opts.companyAiEnabled };
  const companiesRepo = { findOne: jest.fn().mockResolvedValue(company) };

  const service = new AiService(
    { execute: streamExecute } as never,
    { execute: greetingExecute } as never,
    { execute: resolveExecute } as never,
    geminiClient as never,
    credits as never,
    { upload: jest.fn() } as never,
    companiesRepo as never,
    ...(opts.withConnections === false
      ? []
      : [{ usesOwnAccount: jest.fn().mockResolvedValue(opts.ownAccount ?? true) } as never]),
  );

  return { service, streamExecute, greetingExecute, credits };
}

describe('AiService · gate de acceso por cuenta', () => {
  it('status.enabled = false cuando la cuenta NO tiene acceso (aunque Gemini esté ok)', async () => {
    const { service } = build({ geminiEnabled: true, companyAiEnabled: false });
    const status = await service.status(USER, 7);
    expect(status.enabled).toBe(false);
  });

  it('status.enabled = true cuando Gemini está ok Y la cuenta tiene acceso', async () => {
    const { service } = build({ geminiEnabled: true, companyAiEnabled: true });
    const status = await service.status(USER, 7);
    expect(status.enabled).toBe(true);
  });

  it('status: no depende de la llave de PlacePOS', async () => {
    const { service } = build({ geminiEnabled: false, companyAiEnabled: true });
    const status = await service.status(USER, 7);
    expect(status).toMatchObject({ enabled: true, needs_own_ai: false, own_ai_account: true });
  });

  it('status.enabled = false si la company no existe', async () => {
    const { service } = build({ geminiEnabled: true, companyAiEnabled: null });
    const status = await service.status(USER, 7);
    expect(status.enabled).toBe(false);
  });

  it('chat lanza 403 (AI_NOT_ENABLED) y NO llama al stream cuando la cuenta está apagada', async () => {
    const { service, streamExecute } = build({ geminiEnabled: true, companyAiEnabled: false });
    expect.assertions(3);
    try {
      await service.chat({ companyId: 7 } as never);
    } catch (err) {
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getResponse()).toMatchObject({
        payload: { code: 'AI_NOT_ENABLED' },
      });
    }
    expect(streamExecute).not.toHaveBeenCalled();
  });

  it('chat llama al stream cuando la cuenta tiene acceso', async () => {
    const { service, streamExecute } = build({ geminiEnabled: true, companyAiEnabled: true });
    await service.chat({ companyId: 7 } as never);
    expect(streamExecute).toHaveBeenCalledTimes(1);
  });

  it('greeting lanza 403 cuando la cuenta está apagada (no gasta Gemini)', async () => {
    const { service, greetingExecute } = build({ geminiEnabled: true, companyAiEnabled: false });
    await expect(service.greeting(USER, 7)).rejects.toBeInstanceOf(ForbiddenException);
    expect(greetingExecute).not.toHaveBeenCalled();
  });

  it('greeting responde cuando la cuenta tiene acceso', async () => {
    const { service, greetingExecute } = build({ geminiEnabled: true, companyAiEnabled: true });
    const greeting = await service.greeting(USER, 7);
    expect(greeting).toEqual({ text: 'hola', source: 'ai' });
    expect(greetingExecute).toHaveBeenCalledTimes(1);
  });

  it('greeting usa IA aunque no queden créditos de PlacePOS', async () => {
    const { service, greetingExecute } = build({
      geminiEnabled: true,
      companyAiEnabled: true,
      remaining: 0,
    });
    await service.greeting(USER, 7);
    expect(greetingExecute).toHaveBeenCalledWith(USER, 7, expect.any(Number), true);
  });
});

describe('AiService · cada negocio paga su IA', () => {
  it.each([{ ownAccount: false }, { withConnections: false }])(
    'sin cuenta propia (%p): 403 AI_NOT_CONNECTED sin tocar IA ni créditos',
    async (opts) => {
      const h = build({ geminiEnabled: true, companyAiEnabled: true, ...opts });
      const denied = { response: { payload: { code: 'AI_NOT_CONNECTED' } } };
      await expect(h.service.reserveChatCredit(7)).rejects.toMatchObject(denied);
      await expect(h.service.chat({ companyId: 7 } as never)).rejects.toMatchObject(denied);
      await expect(h.service.greeting(USER, 7)).rejects.toMatchObject(denied);
      expect(h.streamExecute).not.toHaveBeenCalled();
      expect(h.greetingExecute).not.toHaveBeenCalled();
      expect(h.credits.reserve).not.toHaveBeenCalled();
      await expect(h.service.status(USER, 7)).resolves.toMatchObject({
        enabled: true,
        needs_own_ai: true,
        own_ai_account: false,
      });
    },
  );

  it('con cuenta propia no hay tope: no reserva ni devuelve créditos', async () => {
    const { service, credits } = build({
      geminiEnabled: true,
      companyAiEnabled: true,
      remaining: 0,
    });
    const reservation = await service.reserveChatCredit(7);
    expect(reservation).toMatchObject({ company_id: 7, status: null, unmetered: true });
    await service.refundChatCredit(reservation);
    expect(credits.reserve).not.toHaveBeenCalled();
    expect(credits.refund).not.toHaveBeenCalled();
    expect((await service.status(USER, 7)).credits).toBeNull();
  });

  it('el interruptor de kdevs (ai_enabled) sigue mandando', async () => {
    const { service } = build({ geminiEnabled: true, companyAiEnabled: false });
    await expect(service.reserveChatCredit(7)).rejects.toBeInstanceOf(ForbiddenException);
  });
});

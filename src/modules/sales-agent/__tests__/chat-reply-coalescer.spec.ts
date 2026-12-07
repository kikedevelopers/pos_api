import {
  BURST_GRACE_MS,
  BURST_INCOMPLETE_GRACE_MS,
  BURST_MAX_WAIT_MS,
} from '../internal/burst-timing';
import {
  BURST_MAX_RESTARTS,
  ChatReplyCoalescer,
  type BurstContext,
  type BurstOutcome,
} from '../internal/chat-reply-coalescer';

/** Reloj y temporizadores controlados a mano. */
const fakeClock = () => {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => {
      seq += 1;
      timers.set(seq, { at: now + ms, fn });
      return seq;
    },
    clearTimer: (handle: unknown) => {
      timers.delete(handle as number);
    },
    /** Avanza el reloj disparando los temporizadores vencidos. */
    async advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) {
          break;
        }
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await flush();
      }
      now = target;
      await flush();
    },
    pending: () => timers.size,
  };
};

const flush = async () => {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
};

const setup = () => {
  const clock = fakeClock();
  const coalescer = new ChatReplyCoalescer({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  return { clock, coalescer };
};

describe('ChatReplyCoalescer', () => {
  /** Corrida que espera a que el test la suelte (simula la IA pensando). */
  const pausedRun = () => {
    const releases: Array<() => void> = [];
    const contexts: BurstContext[] = [];
    const run = jest.fn(async (_batch: string[], context: BurstContext) => {
      contexts.push(context);
      await new Promise<void>((resolve) => releases.push(resolve));
      return 'done' as BurstOutcome;
    });
    return { run, releases, contexts };
  };

  it('un mensaje suelto arranca casi de inmediato (gracia corta)', async () => {
    const { clock, coalescer } = setup();
    const run = jest.fn((_batch: unknown[]) => Promise.resolve<BurstOutcome>('done'));
    coalescer.submit('k', '¿tienes jamaica?', run);
    await clock.advance(BURST_GRACE_MS - 1);
    expect(run).not.toHaveBeenCalled();
    await clock.advance(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(coalescer.isBusy('k')).toBe(false);
  });

  it('respeta la gracia que indica el canal (mensaje cortado espera un poco más)', async () => {
    const { clock, coalescer } = setup();
    const run = jest.fn((_batch: unknown[]) => Promise.resolve<BurstOutcome>('done'));
    coalescer.submit('k', 'Hola', run, BURST_INCOMPLETE_GRACE_MS);
    await clock.advance(BURST_GRACE_MS);
    expect(run).not.toHaveBeenCalled();
    await clock.advance(BURST_INCOMPLETE_GRACE_MS - BURST_GRACE_MS);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('una ráfaga rápida antes de arrancar sale en UNA respuesta, en orden', async () => {
    const { clock, coalescer } = setup();
    const run = jest.fn((_batch: unknown[]) => Promise.resolve<BurstOutcome>('done'));
    coalescer.submit('k', 'Hola', run, BURST_INCOMPLETE_GRACE_MS);
    await clock.advance(700);
    coalescer.submit('k', 'Tienes flor de jamaica y', run, BURST_INCOMPLETE_GRACE_MS);
    await clock.advance(700);
    coalescer.submit('k', 'Arandanos??', run);
    await clock.advance(BURST_GRACE_MS);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toEqual(['Hola', 'Tienes flor de jamaica y', 'Arandanos??']);
  });

  it('nunca espera más que el tope desde el primer mensaje', async () => {
    const { clock, coalescer } = setup();
    const run = jest.fn((_batch: unknown[]) => Promise.resolve<BurstOutcome>('done'));
    for (let i = 0; i < 20; i += 1) {
      coalescer.submit('k', `y ${i} y`, run, BURST_INCOMPLETE_GRACE_MS);
      await clock.advance(1_000);
      if (run.mock.calls.length > 0) {
        break;
      }
    }
    expect(run).toHaveBeenCalledTimes(1);
    expect(clock.now()).toBeLessThanOrEqual(BURST_MAX_WAIT_MS + 1_000);
  });

  it('chats distintos no se mezclan', async () => {
    const { clock, coalescer } = setup();
    const runA = jest.fn((_batch: unknown[]) => Promise.resolve<BurstOutcome>('done'));
    const runB = jest.fn((_batch: unknown[]) => Promise.resolve<BurstOutcome>('done'));
    coalescer.submit('a', 1, runA);
    coalescer.submit('b', 2, runB);
    await clock.advance(BURST_GRACE_MS);
    expect(runA.mock.calls[0][0]).toEqual([1]);
    expect(runB.mock.calls[0][0]).toEqual([2]);
  });

  it('mensaje mientras la IA piensa: ABORTA la corrida y la rehace con TODO', async () => {
    const { clock, coalescer } = setup();
    const { run, releases, contexts } = pausedRun();

    coalescer.submit('k', 'Hola', run);
    await clock.advance(BURST_GRACE_MS);
    expect(run).toHaveBeenCalledTimes(1);
    expect(contexts[0].signal.aborted).toBe(false);

    coalescer.submit('k', 'tienes jamaica?', run);
    expect(contexts[0].signal.aborted).toBe(true);
    expect(contexts[0].superseded()).toBe(true);
    releases.shift()?.();
    await flush();
    await clock.advance(BURST_GRACE_MS);

    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][0]).toEqual(['Hola', 'tienes jamaica?']);
    expect(contexts[1].signal.aborted).toBe(false);
  });

  it('una corrida que lanza al abortarse no se registra como error y se rehace', async () => {
    const { clock, coalescer } = setup();
    const run = jest
      .fn<Promise<BurstOutcome>, [string[], BurstContext]>()
      .mockImplementationOnce(
        (_batch, context) =>
          new Promise((_resolve, reject) =>
            context.signal.addEventListener('abort', () => reject(new Error('aborted'))),
          ),
      )
      .mockResolvedValue('done');
    coalescer.submit('k', 'Hola', run);
    await clock.advance(BURST_GRACE_MS);
    coalescer.submit('k', 'precio?', run);
    await flush();
    await clock.advance(BURST_GRACE_MS);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][0]).toEqual(['Hola', 'precio?']);
  });

  it('una corrida comprometida (cerró un pedido) NO se aborta; lo nuevo se responde aparte', async () => {
    const { clock, coalescer } = setup();
    const { run, releases, contexts } = pausedRun();

    coalescer.submit('k', 'sí, confirmo', run);
    await clock.advance(BURST_GRACE_MS);
    contexts[0].commit();
    coalescer.submit('k', 'gracias', run);
    expect(contexts[0].signal.aborted).toBe(false);
    expect(contexts[0].superseded()).toBe(false);
    releases.shift()?.();
    await flush();
    await clock.advance(BURST_GRACE_MS);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][0]).toEqual(['gracias']);
  });

  it('si la corrida no se descarta, lo nuevo se responde aparte', async () => {
    const { clock, coalescer } = setup();
    let release: () => void = () => undefined;
    const run = jest
      .fn<Promise<BurstOutcome>, [string[], BurstContext]>()
      .mockImplementationOnce(async (_batch, context) => {
        context.commit();
        await new Promise<void>((resolve) => (release = resolve));
        return 'done';
      })
      .mockResolvedValue('done');

    coalescer.submit('k', 'sí, confirmo', run);
    await clock.advance(BURST_GRACE_MS);
    coalescer.submit('k', 'gracias', run);
    release();
    await flush();
    await clock.advance(BURST_GRACE_MS);
    expect(run.mock.calls[1][0]).toEqual(['gracias']);
  });

  it(`no cancela para siempre: tras ${BURST_MAX_RESTARTS} cancelaciones la corrida termina`, async () => {
    const { clock, coalescer } = setup();
    const { run, releases, contexts } = pausedRun();

    coalescer.submit('k', '0', run);
    for (let round = 1; round <= BURST_MAX_RESTARTS + 1; round += 1) {
      await clock.advance(BURST_GRACE_MS);
      coalescer.submit('k', String(round), run);
      releases.shift()?.();
      await flush();
    }
    expect(contexts.map((context) => context.signal.aborted)).toEqual([true, true, false]);
    // La tercera corrida respondió; lo último se atiende después.
    await clock.advance(BURST_GRACE_MS);
    expect(run).toHaveBeenCalledTimes(BURST_MAX_RESTARTS + 2);
  });

  it('si la respuesta falla, no se traba: el chat queda libre', async () => {
    const { clock, coalescer } = setup();
    const run = jest.fn((_batch: unknown[]) => Promise.reject(new Error('boom')));
    coalescer.submit('k', 'hola', run);
    await clock.advance(BURST_GRACE_MS);
    expect(coalescer.isBusy('k')).toBe(false);

    const ok = jest.fn((_batch: unknown[]) => Promise.resolve<BurstOutcome>('done'));
    coalescer.submit('k', 'otra', ok);
    await clock.advance(BURST_GRACE_MS);
    expect(ok.mock.calls[0][0]).toEqual(['otra']);
  });

  it('cancelar antes de responder descarta la ráfaga', async () => {
    const { clock, coalescer } = setup();
    const run = jest.fn((_batch: unknown[]) => Promise.resolve<BurstOutcome>('done'));
    coalescer.submit('k', 'hola', run);
    expect(coalescer.cancel('k')).toEqual(['hola']);
    await clock.advance(BURST_MAX_WAIT_MS);
    expect(run).not.toHaveBeenCalled();
    expect(coalescer.isBusy('k')).toBe(false);
    expect(coalescer.cancel('nada')).toEqual([]);
  });

  it('cancelar durante la corrida la aborta y no regenera', async () => {
    const { clock, coalescer } = setup();
    const { run, releases, contexts } = pausedRun();
    coalescer.submit('k', 'hola', run);
    await clock.advance(BURST_GRACE_MS);
    coalescer.submit('k', 'otra', run);
    expect(coalescer.cancel('k')).toEqual(['otra']);
    expect(contexts[0].signal.aborted).toBe(true);
    releases.shift()?.();
    await flush();
    await clock.advance(BURST_MAX_WAIT_MS);
    expect(run).toHaveBeenCalledTimes(1);
    expect(coalescer.isBusy('k')).toBe(false);
  });

  it('al apagar el módulo se limpian los temporizadores', () => {
    const { clock, coalescer } = setup();
    coalescer.submit('k', 'hola', jest.fn());
    expect(clock.pending()).toBe(1);
    coalescer.onModuleDestroy();
    expect(clock.pending()).toBe(0);
    expect(coalescer.isBusy('k')).toBe(false);
  });

  it('key compone negocio, canal y chat', () => {
    expect(ChatReplyCoalescer.key(3, 'telegram', 'b:9')).toBe('3:telegram:b:9');
  });
});

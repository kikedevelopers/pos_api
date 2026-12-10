import { ReplyStopwatch } from '../internal/reply-timing';

const clockAt = (start: number) => {
  let now = start;
  return {
    now: () => now,
    tick: (ms: number) => {
      now += ms;
    },
  };
};

describe('ReplyStopwatch', () => {
  it('mide cola, rondas de IA, herramientas y total', async () => {
    const clock = clockAt(1_000);
    const watch = new ReplyStopwatch(clock.now, 400);

    await watch.round(() => {
      clock.tick(2_500);
      return Promise.resolve('r1');
    });
    await watch.tool('search_products', () => {
      clock.tick(120);
      return Promise.resolve(null);
    });
    await watch.round(() => {
      clock.tick(1_800);
      return Promise.resolve('r2');
    });

    expect(watch.summary()).toEqual({
      queue_ms: 600,
      ai_ms: [2_500, 1_800],
      tools_ms: [{ name: 'search_products', ms: 120 }],
      total_ms: 4_420,
      aborted: false,
      timed_out: false,
    });
  });

  it('sin hora de llegada, la cola es null; nunca negativa', () => {
    expect(new ReplyStopwatch(() => 10).summary().queue_ms).toBeNull();
    expect(new ReplyStopwatch(() => 10, 50).summary().queue_ms).toBe(0);
  });

  it('una ronda que lanza igual queda medida', async () => {
    const clock = clockAt(0);
    const watch = new ReplyStopwatch(clock.now);
    await expect(
      watch.round(() => {
        clock.tick(300);
        return Promise.reject(new Error('boom'));
      }),
    ).rejects.toThrow('boom');
    expect(watch.summary().ai_ms).toEqual([300]);
  });

  it('registra si se abortó o se agotó el tiempo', () => {
    const watch = new ReplyStopwatch(() => 0);
    watch.aborted = true;
    watch.timedOut = true;
    expect(watch.summary()).toMatchObject({ aborted: true, timed_out: true });
  });
});

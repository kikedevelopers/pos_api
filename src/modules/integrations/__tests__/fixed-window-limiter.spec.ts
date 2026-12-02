import { FixedWindowLimiter } from '../internal/fixed-window-limiter';

describe('FixedWindowLimiter', () => {
  let now = 0;
  const clock = (): number => now;

  beforeEach(() => {
    now = 1_000_000;
  });

  it('cuenta hits por clave dentro de la ventana', () => {
    const limiter = new FixedWindowLimiter(60_000, clock);
    expect(limiter.hit('a').count).toBe(1);
    expect(limiter.hit('a').count).toBe(2);
    expect(limiter.hit('b').count).toBe(1);
    expect(limiter.peek('a').count).toBe(2);
  });

  it('reinicia al vencer la ventana e informa el tiempo restante', () => {
    const limiter = new FixedWindowLimiter(60_000, clock);
    limiter.hit('a');
    now += 20_000;
    expect(limiter.hit('a')).toEqual({ count: 2, reset_in_ms: 40_000 });
    now += 40_000;
    expect(limiter.peek('a').count).toBe(0);
    expect(limiter.hit('a').count).toBe(1);
  });

  it('peek no suma', () => {
    const limiter = new FixedWindowLimiter(60_000, clock);
    limiter.peek('a');
    limiter.peek('a');
    expect(limiter.hit('a').count).toBe(1);
  });

  it('reset borra la clave', () => {
    const limiter = new FixedWindowLimiter(60_000, clock);
    limiter.hit('a');
    limiter.reset('a');
    expect(limiter.peek('a').count).toBe(0);
  });

  it('memoria acotada: no pasa de maxKeys (descarta la más vieja)', () => {
    const limiter = new FixedWindowLimiter(60_000, clock, 3);
    ['a', 'b', 'c', 'd'].forEach((k) => limiter.hit(k));
    expect(limiter.size).toBe(3);
    expect(limiter.peek('a').count).toBe(0);
    expect(limiter.peek('d').count).toBe(1);
  });

  it('barre las ventanas vencidas periódicamente', () => {
    const limiter = new FixedWindowLimiter(1_000, clock, 1_000, 5);
    ['a', 'b', 'c'].forEach((k) => limiter.hit(k));
    now += 2_000;
    limiter.hit('x');
    limiter.hit('x');
    expect(limiter.size).toBe(1);
  });
});

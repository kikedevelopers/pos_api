import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';

import { BURST_GRACE_MS, BURST_MAX_WAIT_MS } from './burst-timing';

/**
 * Los clientes escriben en ráfagas ("Hola" / "Tienes flor de jamaica y" /
 * "Arandanos??" / "???"). Una persona lee todo y contesta una vez, pero
 * tampoco deja esperando al cliente. Este agrupador, por chat:
 *
 *   1. Arranca CASI DE INMEDIATO: solo una gracia corta que decide el canal
 *      según el mensaje (ver `burst-timing.ts`), con un tope desde el primero.
 *   2. Si mientras la IA piensa llega otro mensaje, CANCELA la corrida en curso
 *      (`context.signal` se aborta: se corta el streaming de la IA) y la rehace
 *      con todo — hasta `maxRestarts` veces.
 *   3. Una corrida que ya hizo algo irreversible (cerró o cambió un pedido)
 *      llama `context.commit()`: ya no se cancela; lo nuevo se responde después.
 *
 * Vive en memoria: el despliegue es una sola instancia. Un chat nunca tiene dos
 * respuestas en vuelo a la vez.
 */

/** Veces que una respuesta puede cancelarse por mensajes nuevos. */
export const BURST_MAX_RESTARTS = 2;

export type BurstOutcome = 'done' | 'discarded';

export interface BurstContext {
  /** Se aborta si llega otro mensaje y la corrida aún se puede rehacer. */
  readonly signal: AbortSignal;
  /**
   * `true` si llegaron mensajes nuevos mientras se generaba esta respuesta y
   * aún se puede descartar para responder a todo junto.
   */
  superseded(): boolean;
  /** La corrida hizo algo irreversible: desde aquí no se cancela. */
  commit(): void;
}

export type BurstRunner<T> = (batch: T[], context: BurstContext) => Promise<BurstOutcome | void>;

export interface CoalescerOptions {
  /** Gracia por defecto si el canal no la indica al enviar. */
  graceMs?: number;
  maxWaitMs?: number;
  maxRestarts?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface BurstState {
  pending: unknown[];
  firstAt: number;
  lastAt: number;
  grace: number;
  timer: unknown;
  running: boolean;
  committed: boolean;
  controller: AbortController | null;
  restarts: number;
  run: BurstRunner<unknown>;
}

@Injectable()
export class ChatReplyCoalescer implements OnModuleDestroy {
  private readonly logger = new Logger(ChatReplyCoalescer.name);
  private readonly states = new Map<string, BurstState>();
  private readonly graceMs: number;
  private readonly maxWaitMs: number;
  private readonly maxRestarts: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(options: CoalescerOptions = {}) {
    this.graceMs = options.graceMs ?? BURST_GRACE_MS;
    this.maxWaitMs = options.maxWaitMs ?? BURST_MAX_WAIT_MS;
    this.maxRestarts = options.maxRestarts ?? BURST_MAX_RESTARTS;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((fn, ms): unknown => setTimeout(fn, ms));
    this.clearTimer =
      options.clearTimer ??
      ((handle): void => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** Clave de un chat de un canal de un negocio. */
  static key(companyId: number, channel: string, chatId: string): string {
    return `${companyId}:${channel}:${chatId}`;
  }

  /**
   * Suma un mensaje a la ráfaga del chat. `run` recibe todos los acumulados
   * (en orden de llegada); se usa el `run` del último mensaje. `graceMs`: cuánto
   * esperar por si viene otro (según lo que escribió el cliente).
   */
  submit<T>(key: string, payload: T, run: BurstRunner<T>, graceMs?: number): void {
    const now = this.now();
    const grace = Math.max(0, graceMs ?? this.graceMs);
    const state = this.states.get(key);
    if (state) {
      state.pending.push(payload);
      state.run = run as BurstRunner<unknown>;
      state.lastAt = now;
      state.grace = grace;
      if (state.running) {
        // Llegó más mientras la IA pensaba: se cancela y se rehace con todo
        // (salvo que ya haya hecho algo irreversible o se agotaron los reintentos).
        if (!state.committed && state.restarts < this.maxRestarts) {
          state.controller?.abort();
        }
        return;
      }
      if (state.pending.length === 1) {
        state.firstAt = now;
      }
      this.schedule(key, state);
      return;
    }
    const fresh: BurstState = {
      pending: [payload],
      firstAt: now,
      lastAt: now,
      grace,
      timer: null,
      running: false,
      committed: false,
      controller: null,
      restarts: 0,
      run: run as BurstRunner<unknown>,
    };
    this.states.set(key, fresh);
    this.schedule(key, fresh);
  }

  /** ¿Hay una ráfaga esperando o respondiéndose en este chat? */
  isBusy(key: string): boolean {
    return this.states.has(key);
  }

  /** Resuelve cuando no queda ninguna ráfaga esperando ni respondiéndose. */
  async whenIdle(pollMs = 1): Promise<void> {
    while (this.states.size > 0) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  /**
   * Olvida la ráfaga de un chat (p. ej. una persona tomó el control). Devuelve
   * los mensajes pendientes que se descartaron (no los de la corrida en curso:
   * esa termina por su cuenta, abortada si aún se podía).
   */
  cancel<T = unknown>(key: string): T[] {
    const state = this.states.get(key);
    if (!state) {
      return [];
    }
    if (state.timer !== null) {
      this.clearTimer(state.timer);
      state.timer = null;
    }
    const dropped = state.pending as T[];
    state.pending = [];
    if (state.running) {
      // Corta la corrida en curso (si se puede) y no regenera con lo pendiente.
      state.restarts = this.maxRestarts;
      if (!state.committed) {
        state.controller?.abort();
      }
      return dropped;
    }
    this.states.delete(key);
    return dropped;
  }

  onModuleDestroy(): void {
    for (const state of this.states.values()) {
      if (state.timer !== null) {
        this.clearTimer(state.timer);
      }
      state.controller?.abort();
    }
    this.states.clear();
  }

  private schedule(key: string, state: BurstState): void {
    if (state.timer !== null) {
      this.clearTimer(state.timer);
    }
    const now = this.now();
    const afterGrace = state.lastAt + state.grace - now;
    const beforeCap = state.firstAt + this.maxWaitMs - now;
    const wait = Math.max(0, Math.min(afterGrace, beforeCap));
    state.timer = this.setTimer(() => {
      state.timer = null;
      void this.fire(key, state);
    }, wait);
  }

  private async fire(key: string, state: BurstState): Promise<void> {
    const batch = state.pending;
    state.pending = [];
    state.running = true;
    state.committed = false;
    const controller = new AbortController();
    state.controller = controller;
    let outcome: BurstOutcome | void = 'done';
    try {
      outcome = await state.run(batch, {
        signal: controller.signal,
        superseded: () =>
          state.pending.length > 0 && !state.committed && state.restarts < this.maxRestarts,
        commit: () => {
          state.committed = true;
        },
      });
    } catch (error) {
      if (!controller.signal.aborted) {
        this.logger.error({ err: error, key }, 'Falló la respuesta agrupada del chat.');
      }
    }
    // Abortada por un mensaje nuevo (y sin nada irreversible): se rehace.
    if (controller.signal.aborted && !state.committed && state.pending.length > 0) {
      outcome = 'discarded';
    }
    state.running = false;
    state.controller = null;

    if (outcome === 'discarded' && state.pending.length > 0) {
      // Lo descartado vuelve a la cola, delante de lo nuevo.
      state.restarts += 1;
      state.pending = [...batch, ...state.pending];
    } else if (outcome !== 'discarded') {
      state.restarts = 0;
    }
    if (state.pending.length === 0) {
      if (this.states.get(key) === state) {
        this.states.delete(key);
      }
      return;
    }
    // Lo que llegó mientras se respondía: arranca tras la gracia del último.
    state.firstAt = Math.min(state.lastAt, this.now());
    this.schedule(key, state);
  }
}

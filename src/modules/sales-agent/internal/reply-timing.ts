/**
 * Cronómetro de una respuesta del agente, para saber DÓNDE se va el tiempo
 * (espera en cola, cada ronda de la IA, cada herramienta). Se loguea al final
 * como `agent_reply_timing` y el total se guarda en `ai_usage_events.latency_ms`.
 */

export interface ReplyToolTiming {
  name: string;
  ms: number;
}

export interface ReplyTiming {
  /** Desde que llegó el primer mensaje hasta que arrancó la IA (null si no se sabe). */
  queue_ms: number | null;
  /** Duración de cada ronda de la IA (incluye su reintento). */
  ai_ms: number[];
  tools_ms: ReplyToolTiming[];
  /** Desde que arrancó la respuesta hasta que terminó. */
  total_ms: number;
  aborted: boolean;
  timed_out: boolean;
}

export class ReplyStopwatch {
  private readonly startedAt: number;
  private readonly queueMs: number | null;
  private readonly rounds: number[] = [];
  private readonly tools: ReplyToolTiming[] = [];
  aborted = false;
  timedOut = false;

  constructor(
    private readonly clock: () => number = Date.now,
    receivedAt?: number,
  ) {
    this.startedAt = clock();
    this.queueMs = typeof receivedAt === 'number' ? Math.max(0, this.startedAt - receivedAt) : null;
  }

  /** Mide `task` como una ronda de la IA. */
  async round<T>(task: () => Promise<T>): Promise<T> {
    const start = this.clock();
    try {
      return await task();
    } finally {
      this.rounds.push(this.clock() - start);
    }
  }

  /** Mide `task` como la herramienta `name`. */
  async tool<T>(name: string, task: () => Promise<T>): Promise<T> {
    const start = this.clock();
    try {
      return await task();
    } finally {
      this.tools.push({ name, ms: this.clock() - start });
    }
  }

  /** Milisegundos desde que arrancó la respuesta. */
  elapsed(): number {
    return this.clock() - this.startedAt;
  }

  summary(): ReplyTiming {
    return {
      queue_ms: this.queueMs,
      ai_ms: [...this.rounds],
      tools_ms: [...this.tools],
      total_ms: this.elapsed(),
      aborted: this.aborted,
      timed_out: this.timedOut,
    };
  }
}

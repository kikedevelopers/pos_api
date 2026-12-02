/**
 * Contador de ventana fija EN MEMORIA, por clave.
 *
 * Se usa para dos cosas en la API de integraciones:
 *   - Límite de peticiones POR API KEY (clave = `key_id`).
 *   - Intentos fallidos de autenticación POR IP (anti fuerza bruta).
 *
 * En memoria es suficiente: pos_api corre en UNA sola instancia (una VM). Si
 * algún día escala horizontalmente, esto pasa a Redis con la misma interfaz.
 *
 * La memoria está acotada: las ventanas vencidas se barren al pasar
 * `sweepEvery` operaciones y nunca se guardan más de `maxKeys` claves (si se
 * llena, se descarta la ventana más vieja).
 */
export interface LimiterHit {
  /** Cuenta tras este hit dentro de la ventana actual. */
  count: number;
  /** Ms hasta que se reinicia la ventana. */
  reset_in_ms: number;
}

interface Bucket {
  window_start: number;
  count: number;
}

export class FixedWindowLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private operations = 0;

  constructor(
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
    private readonly maxKeys = 50_000,
    private readonly sweepEvery = 1_000,
  ) {}

  /** Suma un hit a la clave y devuelve el estado de su ventana. */
  hit(key: string): LimiterHit {
    const now = this.now();
    this.maybeSweep(now);
    let bucket = this.buckets.get(key);
    if (!bucket || now - bucket.window_start >= this.windowMs) {
      bucket = { window_start: now, count: 0 };
      if (!this.buckets.has(key) && this.buckets.size >= this.maxKeys) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) {
          this.buckets.delete(oldest);
        }
      }
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    return { count: bucket.count, reset_in_ms: this.windowMs - (now - bucket.window_start) };
  }

  /** Cuenta actual SIN sumar (0 si no hay ventana vigente). */
  peek(key: string): LimiterHit {
    const now = this.now();
    const bucket = this.buckets.get(key);
    if (!bucket || now - bucket.window_start >= this.windowMs) {
      return { count: 0, reset_in_ms: 0 };
    }
    return { count: bucket.count, reset_in_ms: this.windowMs - (now - bucket.window_start) };
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  get size(): number {
    return this.buckets.size;
  }

  private maybeSweep(now: number): void {
    this.operations += 1;
    if (this.operations < this.sweepEvery) {
      return;
    }
    this.operations = 0;
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.window_start >= this.windowMs) {
        this.buckets.delete(key);
      }
    }
  }
}

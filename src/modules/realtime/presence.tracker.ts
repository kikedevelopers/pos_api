import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { DataSource } from 'typeorm';

/** Margen antes de dar a alguien por desconectado (recargas, cortes breves). */
export const PRESENCE_GRACE_MS = 20_000;

export type PresenceListener = (change: { user_id: number; company_id: number }) => void;

interface PresenceState {
  sockets: number;
  company_id: number;
  offlineTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Quién tiene la app abierta. Vive en memoria (una sola instancia) a partir de
 * los sockets; en `users` quedan `online_since` y `last_seen_at` para poder
 * decir desde cuándo.
 */
@Injectable()
export class PresenceTracker implements OnModuleDestroy {
  private readonly logger = new Logger(PresenceTracker.name);
  private readonly states = new Map<number, PresenceState>();
  private readonly listeners: PresenceListener[] = [];

  constructor(private readonly dataSource: DataSource) {}

  onChange(listener: PresenceListener): void {
    this.listeners.push(listener);
  }

  isOnline(userId: number): boolean {
    return this.states.has(userId);
  }

  async connected(userId: number, companyId: number): Promise<void> {
    const state = this.states.get(userId);
    if (state) {
      state.sockets += 1;
      state.company_id = companyId;
      if (state.offlineTimer !== null) {
        // Volvió dentro del margen: sigue "en línea" desde la misma hora.
        clearTimeout(state.offlineTimer);
        state.offlineTimer = null;
      }
      return;
    }
    this.states.set(userId, { sockets: 1, company_id: companyId, offlineTimer: null });
    await this.save('UPDATE users SET online_since = now() WHERE id = $1', userId);
    this.publish(userId, companyId);
  }

  disconnected(userId: number): void {
    const state = this.states.get(userId);
    if (!state) {
      return;
    }
    state.sockets -= 1;
    if (state.sockets > 0) {
      return;
    }
    const leftAt = new Date();
    state.offlineTimer = setTimeout(() => {
      this.states.delete(userId);
      void this.save('UPDATE users SET last_seen_at = $2 WHERE id = $1', userId, leftAt).then(() =>
        this.publish(userId, state.company_id),
      );
    }, PRESENCE_GRACE_MS);
  }

  /** Al apagar (despliegue) queda anotado hasta cuándo estuvo cada quien. */
  async onModuleDestroy(): Promise<void> {
    const online = [...this.states.entries()];
    this.states.clear();
    for (const [userId, state] of online) {
      if (state.offlineTimer !== null) {
        clearTimeout(state.offlineTimer);
      }
      await this.save('UPDATE users SET last_seen_at = $2 WHERE id = $1', userId, new Date());
    }
  }

  private async save(sql: string, userId: number, at?: Date): Promise<void> {
    try {
      await this.dataSource.query(sql, at ? [userId, at] : [userId]);
    } catch (error) {
      this.logger.warn({ err: error, userId }, 'No se pudo guardar la presencia.');
    }
  }

  private publish(userId: number, companyId: number): void {
    for (const listener of this.listeners) {
      listener({ user_id: userId, company_id: companyId });
    }
  }
}

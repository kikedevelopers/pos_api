import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { SalesBotTakeoverEntity, type TakeoverMode } from './entities/sales-bot-takeover.entity';
import { nextDayStartBogota } from './internal/takeover-window';

/** Estado del control de un chat. `mode = null` → atiende el agente. */
export interface TakeoverState {
  mode: TakeoverMode | null;
  paused_until: string | null;
  taken_by_user_id: number | null;
  taken_by_name: string | null;
}

export const AGENT_IN_CONTROL: TakeoverState = {
  mode: null,
  paused_until: null,
  taken_by_user_id: null,
  taken_by_name: null,
};

/**
 * Toma de control HUMANA de un chat. Dos formas:
 *   - automática (`pause`): una persona respondió desde el teléfono; el agente
 *     calla hasta el inicio del día siguiente (hora Colombia).
 *   - manual (`takeManual`): alguien tomó el chat desde la app; no vence hasta
 *     que lo devuelve al agente (`release`).
 * Persistido en BD para sobrevivir reinicios.
 */
@Injectable()
export class SalesBotTakeoverService {
  constructor(
    @InjectRepository(SalesBotTakeoverEntity)
    private readonly repo: Repository<SalesBotTakeoverEntity>,
  ) {}

  /**
   * Pausa automática hasta mañana. Si el chat ya está tomado a mano, NO lo
   * degrada a una pausa con vencimiento. Devuelve hasta cuándo (`null` = manual).
   */
  async pause(
    companyId: number,
    channel: string,
    chatId: string,
    now: Date = new Date(),
  ): Promise<{ paused_until: string | null }> {
    const where = { company_id: String(companyId), channel, chat_id: chatId };
    const existing = await this.repo.findOne({ where });
    if (existing?.mode === 'manual') {
      return { paused_until: null };
    }
    const pausedUntil = nextDayStartBogota(now);
    const entity = existing ?? this.repo.create(where);
    entity.mode = 'auto';
    entity.paused_until = pausedUntil;
    await this.repo.save(entity);
    return { paused_until: pausedUntil.toISOString() };
  }

  /** Una persona toma el chat desde la app: el agente calla hasta que lo devuelva. */
  async takeManual(
    companyId: number,
    channel: string,
    chatId: string,
    user: { userId: number; name: string | null },
  ): Promise<TakeoverState> {
    const where = { company_id: String(companyId), channel, chat_id: chatId };
    const entity = (await this.repo.findOne({ where })) ?? this.repo.create(where);
    entity.mode = 'manual';
    entity.paused_until = null;
    entity.taken_by_user_id = String(user.userId);
    entity.taken_by_name = user.name?.trim() || null;
    const saved = await this.repo.save(entity);
    return toState(saved);
  }

  /** Devuelve el chat al agente (quita cualquier pausa). Idempotente. */
  async release(companyId: number, channel: string, chatId: string): Promise<void> {
    await this.repo.delete({ company_id: String(companyId), channel, chat_id: chatId });
  }

  /** `true` si una persona tiene el chat (manual, o pausa automática vigente). */
  async isPaused(
    companyId: number,
    channel: string,
    chatId: string,
    now: Date = new Date(),
  ): Promise<boolean> {
    const entity = await this.repo.findOne({
      where: { company_id: String(companyId), channel, chat_id: chatId },
    });
    return isActive(entity, now);
  }

  /** Estado vigente del control del chat (vencido = atiende el agente). */
  async getState(
    companyId: number,
    channel: string,
    chatId: string,
    now: Date = new Date(),
  ): Promise<TakeoverState> {
    const entity = await this.repo.findOne({
      where: { company_id: String(companyId), channel, chat_id: chatId },
    });
    return entity && isActive(entity, now) ? toState(entity) : AGENT_IN_CONTROL;
  }
}

const isActive = (entity: SalesBotTakeoverEntity | null, now: Date): boolean => {
  if (!entity) {
    return false;
  }
  if (entity.mode === 'manual') {
    return true;
  }
  return Boolean(entity.paused_until && entity.paused_until.getTime() > now.getTime());
};

const toState = (entity: SalesBotTakeoverEntity): TakeoverState => ({
  mode: entity.mode,
  paused_until: entity.paused_until ? entity.paused_until.toISOString() : null,
  taken_by_user_id: entity.taken_by_user_id ? Number(entity.taken_by_user_id) : null,
  taken_by_name: entity.taken_by_name,
});

/**
 * Interés del cliente en un pedido por tomar: 🔥 caliente (atiéndelo ya),
 * tibio o ❄️ frío (puede esperar). Reglas simples sobre señales del chat: es
 * gratis, instantáneo y explicable (cada punto deja una razón para el tooltip).
 */

export type OrderHeat = 'hot' | 'warm' | 'cold';

export interface OrderHeatSignals {
  /** Ahora (epoch ms). */
  now: number;
  /** Cuándo se cerró el pedido (epoch ms). */
  orderedAt: number;
  /** Mensajes del cliente en los últimos 30 min. */
  recentCustomerMessages: number;
  /** Mensajes del cliente DESPUÉS de cerrar el pedido (está esperando). */
  messagesAfterOrder: number;
  /** Último mensaje del cliente (epoch ms) o `null` si no se sabe. */
  lastCustomerAt: number | null;
  /** El cliente ajustó el pedido después de cerrarlo. */
  customerUpdated: boolean;
  /** Lo que escribió el cliente últimamente (para detectar prisa). */
  recentText: string;
  /** Total del pedido y promedio del negocio (0 = sin promedio). */
  total: number;
  averageTotal: number;
  /** Pedidos anteriores ya tomados de este mismo chat. */
  priorTakenOrders: number;
}

export interface OrderHeatResult {
  heat: OrderHeat;
  reasons: string[];
}

/** Desde cuántos puntos es caliente; con 0 o menos, frío. */
export const HOT_THRESHOLD = 4;

const MINUTE = 60_000;

const URGENCY =
  /\b(urgente|urge|rapido|rápido|pronto|ya mismo|para ya|lo antes posible|hoy mismo|cu[aá]ndo (me )?llega|a qu[eé] hora|cu[aá]nto (se )?demora|estoy esperando|me lo traen)\b/i;

const elapsedLabel = (ms: number): string => {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  if (minutes < 60) {
    return `${minutes} min`;
  }
  const hours = Math.round(minutes / 60);
  return `${hours} h`;
};

export const scoreOrderHeat = (signals: OrderHeatSignals): OrderHeatResult => {
  let points = 0;
  const reasons: string[] = [];
  const add = (value: number, reason: string): void => {
    points += value;
    reasons.push(reason);
  };

  if (signals.messagesAfterOrder > 0) {
    add(3, 'Escribió después de pedir: está esperando');
  }

  if (signals.recentCustomerMessages >= 3) {
    add(2, `${signals.recentCustomerMessages} mensajes en los últimos 30 min`);
  } else if (signals.recentCustomerMessages >= 1) {
    add(1, 'Activo en el chat');
  }

  // Última señal de vida: su último mensaje o, si no hay, el pedido.
  const lastActivity = signals.lastCustomerAt ?? signals.orderedAt;
  const idle = Math.max(0, signals.now - lastActivity);
  if (idle <= 10 * MINUTE) {
    add(2, `Escribió hace ${elapsedLabel(idle)}`);
  } else if (idle <= 60 * MINUTE) {
    add(1, `Escribió hace ${elapsedLabel(idle)}`);
  } else if (idle > 180 * MINUTE) {
    add(-2, `Sin actividad hace ${elapsedLabel(idle)}`);
  }

  if (signals.customerUpdated) {
    add(1, 'Ajustó su pedido');
  }

  if (URGENCY.test(signals.recentText)) {
    add(2, 'Tiene prisa');
  }

  if (signals.averageTotal > 0) {
    if (signals.total >= signals.averageTotal * 1.5) {
      add(1, 'Pedido grande');
    } else if (signals.total < signals.averageTotal * 0.5) {
      add(-1, 'Pedido pequeño');
    }
  }

  if (signals.priorTakenOrders > 0) {
    add(1, 'Cliente que repite');
  }

  const heat: OrderHeat = points >= HOT_THRESHOLD ? 'hot' : points <= 0 ? 'cold' : 'warm';
  return { heat, reasons };
};

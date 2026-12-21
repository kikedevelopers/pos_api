import { addDays } from '../subscriptions.constants';
import type { SubscriptionPlan } from '../entities/subscription.entity';

import { isPaidPlan } from './subscription-state';

/**
 * Control de plan: cuándo se puede pagar y cuándo un cambio solo se PROGRAMA.
 *
 * Regla de negocio:
 *   - Con un plan de pago vigente NO se compra otro plan encima. Se puede
 *     cambiar de plan, pero el cambio arranca al terminar el período pagado.
 *   - Faltando `RENEWAL_WINDOW_DAYS` días o más para el corte, el cambio solo
 *     se anota (`scheduled_plan`): no se cobra nada todavía.
 *   - Faltando menos, se abre la renovación: el siguiente cobro se puede pagar
 *     ya, y sus días se suman DESPUÉS del corte con el plan elegido.
 *   - Sin plan de pago vigente (prueba gratis o vencida) se paga y aplica ya.
 *
 * Función PURA: decide si se le cobra a alguien, así que vive sin BD y con un
 * test por rama.
 */
export const RENEWAL_WINDOW_DAYS = 30;

export interface PlanPolicyInput {
  plan: SubscriptionPlan;
  expires_at: Date;
  now: Date;
}

/** Hay un período PAGADO corriendo (no la prueba, no vencido). */
export const hasRunningPaidPeriod = ({ plan, expires_at, now }: PlanPolicyInput): boolean =>
  isPaidPlan(plan) && expires_at.getTime() > now.getTime();

/** Desde cuándo se puede pagar el siguiente período. */
export const renewalOpensAt = (expires_at: Date): Date => addDays(expires_at, -RENEWAL_WINDOW_DAYS);

/**
 * El cambio de plan que ya está en camino. Solo se permite UNO por período:
 * mientras exista, no se puede pasar a otro (tampoco volver al actual).
 */
export interface PendingChange {
  plan: SubscriptionPlan;
  /** Ya hay un período pagado de ese plan esperando su turno. */
  paid: boolean;
}

export function resolvePendingChange(input: {
  current_plan: SubscriptionPlan;
  scheduled_plan: SubscriptionPlan | null;
  /** Planes de los períodos pagados que aún no empiezan. */
  upcoming_plans: SubscriptionPlan[];
}): PendingChange | null {
  const { current_plan, scheduled_plan, upcoming_plans } = input;
  const paidAhead = upcoming_plans.find((plan) => plan !== current_plan) ?? null;
  if (scheduled_plan && scheduled_plan !== current_plan) {
    return { plan: scheduled_plan, paid: paidAhead === scheduled_plan };
  }
  return paidAhead ? { plan: paidAhead, paid: true } : null;
}

export type CheckoutDecision =
  | {
      allowed: true;
      /**
       * `now`: el plan pagado aplica de inmediato (prueba o vencida).
       * `at_period_end`: se suma después del período vigente.
       */
      plan_switch: 'now' | 'at_period_end';
    }
  | {
      allowed: false;
      code: 'RENEWAL_NOT_OPEN' | 'PLAN_CHANGE_LOCKED';
      renewal_opens_at: Date;
      period_ends_at: Date;
    };

/**
 * ¿Se puede abrir un pago ahora?
 *
 * Más tiempo del MISMO plan se compra cuando sea. Otro plan solo en la ventana
 * de renovación; y con un cambio ya en camino, solo se paga el plan elegido.
 * Sin `target_plan` responde si la ventana de renovación está abierta.
 */
export function resolveCheckoutDecision(
  input: PlanPolicyInput & {
    target_plan?: SubscriptionPlan;
    pending_change?: PendingChange | null;
  },
): CheckoutDecision {
  if (!hasRunningPaidPeriod(input)) {
    return { allowed: true, plan_switch: 'now' };
  }
  const { target_plan, pending_change = null } = input;
  const opensAt = renewalOpensAt(input.expires_at);
  const refuse = (code: 'RENEWAL_NOT_OPEN' | 'PLAN_CHANGE_LOCKED'): CheckoutDecision => ({
    allowed: false,
    code,
    renewal_opens_at: opensAt,
    period_ends_at: input.expires_at,
  });

  if (target_plan && pending_change && target_plan !== pending_change.plan) {
    return refuse('PLAN_CHANGE_LOCKED');
  }
  const extendsOwnPlan = pending_change
    ? pending_change.paid && target_plan === pending_change.plan
    : target_plan === input.plan;
  // "Le queda exactamente un mes o más" → otro plan todavía no se cobra.
  if (!extendsOwnPlan && input.now.getTime() <= opensAt.getTime()) {
    return refuse('RENEWAL_NOT_OPEN');
  }
  return { allowed: true, plan_switch: 'at_period_end' };
}

/**
 * Al aprobarse un pago: ¿el plan de la suscripción cambia ya o espera al corte?
 *
 * Cambia ya si no había un período pagado corriendo (la prueba gratis no se
 * respeta como "plan": quien paga, pasa al plan pagado y conserva los días de
 * prueba) o si el plan es el mismo. Si es OTRO plan con período vigente, el
 * plan actual se respeta hasta el corte y lo promueve el barrido.
 */
export function planSwitchesNow(input: PlanPolicyInput & { paid_plan: SubscriptionPlan }): boolean {
  return !hasRunningPaidPeriod(input) || input.plan === input.paid_plan;
}

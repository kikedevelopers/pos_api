import { SubscriptionPlan } from '@/modules/subscriptions/entities/subscription.entity';

/**
 * Lo que compra cada plan. El PRECIO vive en el servidor (`platform_settings`,
 * ajustable desde kdevs-admin): el cliente solo dice "quiero el anual". Si el
 * monto viniera del navegador, cualquiera podría pagar $1 por un año.
 */
export type PayablePlan = SubscriptionPlan.MONTHLY | SubscriptionPlan.ANNUAL;

export interface PaidPlanTerms {
  plan: PayablePlan;
  name: string;
  /** Pesos colombianos. */
  price_cop: number;
  /** Lo que se le manda a Wompi: pesos × 100. */
  amount_in_cents: number;
  days: number;
}

export const PAID_PLANS: Record<PayablePlan, { name: string; days: number; max_quantity: number }> =
  {
    // `max_quantity`: períodos que se pueden pagar de una vez.
    [SubscriptionPlan.MONTHLY]: { name: 'Mensual', days: 30, max_quantity: 12 },
    [SubscriptionPlan.ANNUAL]: { name: 'Anual', days: 365, max_quantity: 5 },
  };

/** ¿Es un plan que se cobra? `'__proto__'` o `'toString'` no lo son. */
export function isPayablePlan(plan: string): plan is PayablePlan {
  return Object.prototype.hasOwnProperty.call(PAID_PLANS, plan);
}

/**
 * Lo que se cobra por `quantity` períodos con los precios vigentes, o `null` si
 * el plan no se cobra o la cantidad no es válida.
 */
export function termsForPlan(
  plan: string,
  prices: { monthly_price_cop: number; annual_price_cop: number },
  quantity = 1,
): PaidPlanTerms | null {
  if (!isPayablePlan(plan)) {
    return null;
  }
  const { name, days, max_quantity } = PAID_PLANS[plan];
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > max_quantity) {
    return null;
  }
  const unit =
    plan === SubscriptionPlan.ANNUAL ? prices.annual_price_cop : prices.monthly_price_cop;
  const price_cop = unit * quantity;
  return { plan, name, price_cop, amount_in_cents: price_cop * 100, days: days * quantity };
}

export const BILLING_CURRENCY = 'COP';

/** Vida del link de pago. Pasado esto, Wompi deja de aceptar pagos en él. */
export const PAYMENT_LINK_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Un link pendiente se REUTILIZA si le queda al menos esto de vida: así un
 * dueño que hace clic tres veces no termina con tres links (y, en el peor caso,
 * tres cobros). Con menos margen se crea uno nuevo para que no le venza a
 * mitad del pago.
 */
export const PAYMENT_LINK_REUSE_MIN_REMAINING_MS = 2 * 60 * 60 * 1000;

/**
 * Un pago sin transacción conocida se marca `expired` solo cuando ya pasó
 * esto DESPUÉS de vencer el link. Wompi reintenta el webhook hasta 24 h; antes
 * de eso, "no sabemos nada" no significa "no pagó". Aun así `expired` no es
 * final: si después llega una transacción aprobada, se aplica.
 */
export const PAYMENT_EXPIRE_GRACE_MS = 48 * 60 * 60 * 1000;

/** Ventana del barrido: pagos sin aplicar más viejos que esto ya no se consultan. */
export const RECONCILE_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

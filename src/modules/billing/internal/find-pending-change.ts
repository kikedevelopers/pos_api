import { type EntityManager, MoreThan } from 'typeorm';

import type { Subscription } from '@/modules/subscriptions/entities/subscription.entity';
import {
  type PendingChange,
  resolvePendingChange,
} from '@/modules/subscriptions/internal/plan-policy';

import {
  SubscriptionPayment,
  SubscriptionPaymentStatus,
} from '../entities/subscription-payment.entity';

/** El cambio de plan en camino, mirando lo programado y lo ya pagado. */
export async function findPendingChange(
  manager: EntityManager,
  subscription: Pick<Subscription, 'id' | 'plan' | 'scheduled_plan'>,
  now: Date,
): Promise<PendingChange | null> {
  const upcoming = await manager.getRepository(SubscriptionPayment).find({
    where: {
      subscription_id: subscription.id,
      status: SubscriptionPaymentStatus.APPROVED,
      period_starts_at: MoreThan(now),
    },
    order: { period_starts_at: 'ASC' },
  });
  return resolvePendingChange({
    current_plan: subscription.plan,
    scheduled_plan: subscription.scheduled_plan ?? null,
    upcoming_plans: upcoming.map((payment) => payment.plan),
  });
}

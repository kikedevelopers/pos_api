import { SubscriptionPlan } from '@/modules/subscriptions/entities/subscription.entity';

import { isPayablePlan, termsForPlan } from '../billing.constants';

const prices = { monthly_price_cop: 60_000, annual_price_cop: 500_000 };

describe('billing.constants — lo que se cobra', () => {
  it('usa los precios vigentes y manda a Wompi centavos exactos', () => {
    expect(termsForPlan('monthly', prices)).toMatchObject({
      price_cop: 60_000,
      amount_in_cents: 6_000_000,
      days: 30,
    });
    expect(termsForPlan('annual', prices)).toMatchObject({
      price_cop: 500_000,
      amount_in_cents: 50_000_000,
      days: 365,
    });
  });

  it('free y planes inexistentes no se cobran', () => {
    for (const plan of [SubscriptionPlan.FREE, 'gold', '__proto__', 'toString']) {
      expect(termsForPlan(plan, prices)).toBeNull();
      expect(isPayablePlan(plan)).toBe(false);
    }
  });
});

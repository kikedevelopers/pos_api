import { PlatformSettingsService } from '@/modules/platform-settings/platform-settings.service';
import { Subscription } from '@/modules/subscriptions/entities/subscription.entity';

import { SubscriptionPaymentStatus } from '../../entities/subscription-payment.entity';
import { toPaymentResponseDto } from '../../dto/payment-response.dto';
import { ApplyWompiTransactionAction } from '../apply-wompi-transaction.action';

const CHANGED_AT = new Date('2026-12-21T15:00:00.000Z');
const BEFORE = '2026-12-21T14:00:00.000Z';
const AFTER = '2026-12-21T16:00:00.000Z';
const prices = (monthly: number) => ({
  trial_days: 7,
  monthly_price_cop: monthly,
  annual_price_cop: 400_000,
  agent_monthly_price_cop: 50_000,
});

/** El mensual subió de 50.000 a 60.000 en `CHANGED_AT`. */
async function pay(paidAt: string | undefined, amount_cop: number) {
  const payment = {
    id: '9',
    reference: 'r',
    subscription_id: '1',
    company_id: '42',
    plan: 'monthly',
    amount_in_cents: String(amount_cop * 100),
    currency: 'COP',
    days_granted: 30,
    payment_link_id: 'L1',
    status: SubscriptionPaymentStatus.PENDING,
    applied_at: null as Date | null,
    failure_reason: null as string | null,
    created_at: new Date(BEFORE),
    link_expires_at: new Date(AFTER),
  };
  const subscription = {
    id: '1',
    plan: 'free',
    status: 'trialing',
    expires_at: new Date('2026-12-25T00:00:00.000Z'),
    started_at: new Date(BEFORE),
  };
  const query = (row: object) => ({
    setLock: function () {
      return this;
    },
    where: function () {
      return this;
    },
    getOne: () => Promise.resolve(row),
  });
  const manager = {
    getRepository: (entity: unknown) => ({
      createQueryBuilder: () => query(entity === Subscription ? subscription : payment),
    }),
    update: jest.fn(),
    save: jest.fn(),
  };
  const update = {
    update: () => update,
    set: () => update,
    where: () => update,
    andWhere: () => update,
    execute: () => Promise.resolve(),
  };
  const settings = new PlatformSettingsService({} as never, {} as never);
  jest
    .spyOn(settings, 'getValuesAt')
    .mockImplementation((date) => Promise.resolve(prices(date < CHANGED_AT ? 50_000 : 60_000)));
  const alerts = { notify: jest.fn() };
  const action = new ApplyWompiTransactionAction(
    {} as never,
    alerts as never,
    { transaction: (fn: (m: typeof manager) => unknown) => fn(manager) } as never,
    { createQueryBuilder: () => update } as never,
    settings,
  );
  const result = await action.applyToPayment(
    '9',
    {
      id: 'T1',
      status: 'APPROVED',
      amount_in_cents: amount_cop * 100,
      currency: 'COP',
      payment_link_id: 'L1',
      created_at: paidAt,
    },
    'webhook',
  );
  return { result, payment, manager, alerts };
}

describe('pago con un precio anterior', () => {
  it('enlace viejo pagado DESPUÉS del cambio: no carga días, avisa y lo marca', async () => {
    const { result, payment, manager, alerts } = await pay(AFTER, 50_000);

    expect(result.outcome).toBe('needs_review');
    expect(manager.update).not.toHaveBeenCalled();
    expect(payment.applied_at).toBeNull();
    expect(alerts.notify).toHaveBeenCalledTimes(1);
    expect(toPaymentResponseDto(payment as never).price_changed).toBe(true);
  });

  it('pagado ANTES del cambio y confirmado tarde: se respeta', async () => {
    const { result, manager } = await pay(BEFORE, 50_000);
    expect(result.outcome).toBe('approve');
    expect(manager.update).toHaveBeenCalled();
  });

  it('pagado con el precio nuevo: se aprueba', async () => {
    const { result } = await pay(AFTER, 60_000);
    expect(result.outcome).toBe('approve');
  });

  it('sin fecha de Wompi compara con el precio de hoy', async () => {
    const { result } = await pay(undefined, 50_000);
    expect(result.outcome).toBe('needs_review');
  });
});

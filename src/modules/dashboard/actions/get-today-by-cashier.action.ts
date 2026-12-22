import { Injectable } from '@nestjs/common';
import Big from 'big.js';
import { DataSource } from 'typeorm';

import { toBig } from '@/common/utils/precision';

import {
  fetchAbonosByCashier,
  fetchNewCreditsByCashier,
  fetchOrdersByCashier,
  fetchSalesCountByCashier,
} from '../internal/cashier-aggregations';
import { round2 } from '../internal/aggregations';
import { parseDateRange, todayUtc } from '../internal/date-range';
import { GetIncludeOrdersInReportsAction } from '@/modules/app-settings/actions/get-include-orders-in-reports.action';
import { fetchContadoSalesBySeller } from '@/modules/financial-facts/internal/contado-sales';

/**
 * Resumen del día agregado por cajero. Es el resumen general (`/dashboard/today`)
 * discriminado: la suma de los cajeros cuadra con él.
 *
 *   - `cashSales` / `transferSales`: contado consolidado por factura (NC resta,
 *     ND suma), atribuido al vendedor de la venta.
 *   - `creditSales`: valor devengado de los créditos generados hoy.
 *   - `ordersTotal`: pedidos del día (0 con `include_orders_in_reports` OFF).
 *   - `totalSales`: cashSales + transferSales + creditSales + ordersTotal.
 *   - `profit`: utilidad de contado + crédito + pedidos (sin abonos).
 *   - `creditPayments*`: abonos recibidos por el cajero; NO entran a totalSales.
 */
export interface CashierSummary {
  userId: number;
  userName: string;
  cashSales: number;
  transferSales: number;
  creditSales: number;
  ordersCount: number;
  ordersTotal: number;
  ordersProfit: number;
  // Ganancia y margen POR MÉTODO (para el desglose): la ganancia de contado se
  // prorratea por método; la del crédito es su ganancia devengada. La suma
  // cashProfit + transferProfit + creditProfit = profit.
  cashProfit: number;
  cashMargin: number;
  transferProfit: number;
  transferMargin: number;
  creditProfit: number;
  creditMargin: number;
  creditPaymentsCash: number;
  creditPaymentsTransfer: number;
  creditPaymentsTotal: number;
  totalSales: number;
  profit: number;
  margin: number;
  surplus: number;
  salesCount: number;
  newCredits: { count: number; total: number };
}

/**
 * Output del endpoint `GET /dashboard/today-by-cashier?date=YYYY-MM-DD`.
 * `cashiers` ordenado por `totalCollected` descendente. `totals` consolida
 * todas las filas devueltas.
 */
export interface TodayByCashierResult {
  date: string;
  cashiers: CashierSummary[];
  totals: {
    cashSales: number;
    transferSales: number;
    creditSales: number;
    ordersCount: number;
    ordersTotal: number;
    creditPaymentsCash: number;
    creditPaymentsTransfer: number;
    creditPaymentsTotal: number;
    totalSales: number;
    profit: number;
    margin: number;
    surplus: number;
    salesCount: number;
    newCreditsCount: number;
    newCreditsTotal: number;
  };
}

interface Bucket {
  userId: number;
  userName: string;
  cashSales: Big;
  transferSales: Big;
  // Ganancia de contado prorrateada por método (para el desglose).
  cashProfit: Big;
  transferProfit: Big;
  creditSales: Big;
  profitCreditSales: Big;
  ordersCount: number;
  ordersTotal: Big;
  ordersProfit: Big;
  creditPaymentsCash: Big;
  creditPaymentsTransfer: Big;
  salesCount: number;
  newCreditsCount: number;
  newCreditsTotal: Big;
}

/**
 * `GET /dashboard/today-by-cashier`.
 *
 * Multi-tenancy: cada query en `cashier-aggregations.ts` filtra
 * `company_id = $1` en TODAS las tablas involucradas.
 *
 * SELECT puro — no requiere transacción.
 */
@Injectable()
export class GetTodayByCashierAction {
  constructor(
    private readonly dataSource: DataSource,
    private readonly getIncludeOrdersInReports: GetIncludeOrdersInReportsAction,
  ) {}

  async execute(companyId: number, dateInput?: string): Promise<TodayByCashierResult> {
    const today = dateInput ?? todayUtc();
    // parseDateRange con from=to valida formato y descarta fechas inválidas.
    const range = parseDateRange(today, today);

    const includeOrders = await this.getIncludeOrdersInReports.execute(companyId);
    const [contadoRows, ordersRows, abonosRows, newCreditsRows, salesCountByUser] =
      await Promise.all([
        fetchContadoSalesBySeller(this.dataSource, companyId, range.dateStart, range.dateEnd),
        includeOrders.enabled
          ? fetchOrdersByCashier(this.dataSource, companyId, range.dateStart, range.dateEnd)
          : Promise.resolve([]),
        fetchAbonosByCashier(this.dataSource, companyId, range.dateStart, range.dateEnd),
        fetchNewCreditsByCashier(this.dataSource, companyId, range.dateStart, range.dateEnd),
        fetchSalesCountByCashier(this.dataSource, companyId, range.dateStart, range.dateEnd),
      ]);

    const byUser = new Map<number, Bucket>();
    const ensure = (userId: number | string | null, userName: string): Bucket => {
      // pg entrega `bigint` (created_by_id) como STRING. Unas queries keyean con
      // string ("6") y otras (salesCount/abonosProfitShare) con Number(6). Como
      // un Map distingue "6" de 6, el mismo cajero se partía en DOS: uno con
      // nombre+recaudo y otro "Sin asignar" con el conteo. Coercemos SIEMPRE a
      // número para unificar la clave.
      const key = userId == null ? 0 : Number(userId);
      const existing = byUser.get(key);
      if (existing) {
        // Promueve el nombre si veníamos del fallback "Sin asignar".
        if (existing.userName === 'Sin asignar' && userName) {
          existing.userName = userName;
        }
        return existing;
      }
      const fresh: Bucket = {
        userId: key,
        userName: userName || 'Sin asignar',
        cashSales: new Big(0),
        transferSales: new Big(0),
        cashProfit: new Big(0),
        transferProfit: new Big(0),
        creditSales: new Big(0),
        profitCreditSales: new Big(0),
        ordersCount: 0,
        ordersTotal: new Big(0),
        ordersProfit: new Big(0),
        creditPaymentsCash: new Big(0),
        creditPaymentsTransfer: new Big(0),
        salesCount: 0,
        newCreditsCount: 0,
        newCreditsTotal: new Big(0),
      };
      byUser.set(key, fresh);
      return fresh;
    };

    for (const row of contadoRows) {
      const b = ensure(row.user_id, row.user_name);
      b.cashSales = b.cashSales.plus(toBig(row.cash_total));
      b.transferSales = b.transferSales.plus(toBig(row.transfer_total));
      b.cashProfit = b.cashProfit.plus(toBig(row.cash_profit));
      b.transferProfit = b.transferProfit.plus(toBig(row.transfer_profit));
    }

    for (const row of ordersRows) {
      const b = ensure(row.user_id, row.user_name);
      b.ordersCount += Number(row.count);
      b.ordersTotal = b.ordersTotal.plus(toBig(row.total));
      b.ordersProfit = b.ordersProfit.plus(toBig(row.profit));
    }

    for (const row of abonosRows) {
      const b = ensure(row.user_id, row.user_name);
      b.creditPaymentsCash = b.creditPaymentsCash.plus(toBig(row.cash_total));
      b.creditPaymentsTransfer = b.creditPaymentsTransfer.plus(toBig(row.transfer_total));
    }

    for (const row of newCreditsRows) {
      const b = ensure(row.user_id, row.user_name);
      b.newCreditsCount += Number(row.count);
      b.newCreditsTotal = b.newCreditsTotal.plus(toBig(row.amount));
      // Créditos como VENTA del cajero (devengado): valor y ganancia íntegros.
      b.creditSales = b.creditSales.plus(toBig(row.amount));
      b.profitCreditSales = b.profitCreditSales.plus(toBig(row.profit));
    }

    for (const [userId, count] of salesCountByUser.entries()) {
      const b = ensure(userId, '');
      b.salesCount += count;
    }

    const cashiers: CashierSummary[] = Array.from(byUser.values())
      .filter(
        (b) =>
          !b.cashSales.eq(0) ||
          !b.transferSales.eq(0) ||
          !b.creditPaymentsCash.eq(0) ||
          !b.creditPaymentsTransfer.eq(0) ||
          !b.ordersTotal.eq(0) ||
          b.salesCount > 0 ||
          b.newCreditsCount > 0,
      )
      .map((b) => {
        const cashSales = round2(b.cashSales.toNumber());
        const transferSales = round2(b.transferSales.toNumber());
        const creditSales = round2(b.creditSales.toNumber());
        const ordersTotal = round2(b.ordersTotal.toNumber());
        const ordersProfit = round2(b.ordersProfit.toNumber());
        const cashProfit = round2(b.cashProfit.toNumber());
        const transferProfit = round2(b.transferProfit.toNumber());
        const creditProfit = round2(b.profitCreditSales.toNumber());
        const creditPaymentsCash = round2(b.creditPaymentsCash.toNumber());
        const creditPaymentsTransfer = round2(b.creditPaymentsTransfer.toNumber());
        const creditPaymentsTotal = round2(
          b.creditPaymentsCash.plus(b.creditPaymentsTransfer).toNumber(),
        );
        // Total VENTAS del cajero (DEVENGADO) = contado + consignación + crédito.
        // Los abonos (Recaudo de cartera) NO entran aquí — van discriminados aparte.
        const totalSales = round2(
          b.cashSales.plus(b.transferSales).plus(b.creditSales).plus(b.ordersTotal).toNumber(),
        );
        // Ganancia DEVENGADA = suma de la ganancia por método (contado + crédito).
        const profit = round2(
          b.cashProfit
            .plus(b.transferProfit)
            .plus(b.profitCreditSales)
            .plus(b.ordersProfit)
            .toNumber(),
        );
        const surplus = round2(toBig(totalSales).minus(toBig(profit)).toNumber());
        const pctMargin = (prof: number, base: number): number =>
          base > 0 ? round2(toBig(prof).div(toBig(base)).times(100).toNumber()) : 0;
        return {
          userId: b.userId,
          userName: b.userName,
          cashSales,
          transferSales,
          creditSales,
          ordersCount: b.ordersCount,
          ordersTotal,
          ordersProfit,
          cashProfit,
          cashMargin: pctMargin(cashProfit, cashSales),
          transferProfit,
          transferMargin: pctMargin(transferProfit, transferSales),
          creditProfit,
          creditMargin: pctMargin(creditProfit, creditSales),
          creditPaymentsCash,
          creditPaymentsTransfer,
          creditPaymentsTotal,
          totalSales,
          profit,
          margin: pctMargin(profit, totalSales),
          surplus,
          salesCount: b.salesCount,
          newCredits: {
            count: b.newCreditsCount,
            total: round2(b.newCreditsTotal.toNumber()),
          },
        };
      })
      .sort((a, b) => b.totalSales - a.totalSales);

    const totalsAcc = cashiers.reduce(
      (acc, c) => ({
        cashSales: acc.cashSales.plus(c.cashSales),
        transferSales: acc.transferSales.plus(c.transferSales),
        creditSales: acc.creditSales.plus(c.creditSales),
        ordersCount: acc.ordersCount + c.ordersCount,
        ordersTotal: acc.ordersTotal.plus(c.ordersTotal),
        creditPaymentsCash: acc.creditPaymentsCash.plus(c.creditPaymentsCash),
        creditPaymentsTransfer: acc.creditPaymentsTransfer.plus(c.creditPaymentsTransfer),
        totalSales: acc.totalSales.plus(c.totalSales),
        profit: acc.profit.plus(c.profit),
        salesCount: acc.salesCount + c.salesCount,
        newCreditsCount: acc.newCreditsCount + c.newCredits.count,
        newCreditsTotal: acc.newCreditsTotal.plus(c.newCredits.total),
      }),
      {
        cashSales: new Big(0),
        transferSales: new Big(0),
        creditSales: new Big(0),
        ordersCount: 0,
        ordersTotal: new Big(0),
        creditPaymentsCash: new Big(0),
        creditPaymentsTransfer: new Big(0),
        totalSales: new Big(0),
        profit: new Big(0),
        salesCount: 0,
        newCreditsCount: 0,
        newCreditsTotal: new Big(0),
      },
    );

    const totalSalesAll = round2(totalsAcc.totalSales.toNumber());
    const profitAll = round2(totalsAcc.profit.toNumber());
    const marginAll =
      totalSalesAll > 0
        ? round2(toBig(profitAll).div(toBig(totalSalesAll)).times(100).toNumber())
        : 0;

    return {
      date: today,
      cashiers,
      totals: {
        cashSales: round2(totalsAcc.cashSales.toNumber()),
        transferSales: round2(totalsAcc.transferSales.toNumber()),
        creditSales: round2(totalsAcc.creditSales.toNumber()),
        ordersCount: totalsAcc.ordersCount,
        ordersTotal: round2(totalsAcc.ordersTotal.toNumber()),
        creditPaymentsCash: round2(totalsAcc.creditPaymentsCash.toNumber()),
        creditPaymentsTransfer: round2(totalsAcc.creditPaymentsTransfer.toNumber()),
        creditPaymentsTotal: round2(
          totalsAcc.creditPaymentsCash.plus(totalsAcc.creditPaymentsTransfer).toNumber(),
        ),
        totalSales: totalSalesAll,
        profit: profitAll,
        margin: marginAll,
        surplus: round2(toBig(totalSalesAll).minus(toBig(profitAll)).toNumber()),
        salesCount: totalsAcc.salesCount,
        newCreditsCount: totalsAcc.newCreditsCount,
        newCreditsTotal: round2(totalsAcc.newCreditsTotal.toNumber()),
      },
    };
  }
}

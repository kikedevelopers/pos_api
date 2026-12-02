import {
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Big from 'big.js';
import { DataSource, type EntityManager } from 'typeorm';

import { preciseNumber, toBig } from '@/common/utils/precision';
import { runSerializableWithRetry } from '@/common/utils/serializable-retry';
import { Bank } from '@/modules/banks/entities/bank.entity';
import {
  CashRegisterLog,
  CashRegisterLogType,
} from '@/modules/cash-register/entities/cash-register-log.entity';
import { CashRegister } from '@/modules/cash-register/entities/cash-register.entity';
import { getOrCreateCashRegisterForUser } from '@/modules/cash-register/internal/get-or-create-cash-register-for-user.helper';
import { restoreCustomerAdvance } from '@/modules/customers/internal/consume-customer-advance';
import { CreditNoteLine } from '@/modules/credit-notes/entities/credit-note-line.entity';
import {
  CreditNote,
  NoteType,
  OperationType,
} from '@/modules/credit-notes/entities/credit-note.entity';
import {
  AccountReference,
  MovementConcept,
  MovementType,
} from '@/modules/financial-movements/entities/financial-movement.entity';
import { FinancialMovementsService } from '@/modules/financial-movements/financial-movements.service';
import { adjustInventory } from '@/modules/products/internal/adjust-inventory.helper';
import { toVariantId, variantOf } from '@/modules/products/internal/variant-of';
import { IncrementTicketNumberAction } from '@/modules/ticket-settings/actions/increment-ticket-number.action';
import { TicketSettingType } from '@/modules/ticket-settings/entities/ticket-setting.entity';
import { Wallet } from '@/modules/wallets/entities/wallet.entity';

import type { SaleCorrectionSourceDto } from '../dto/update-sale.dto';
import { SaleInvoice, TicketType } from '../entities/sale-invoice.entity';
import { SaleInvoiceLine } from '../entities/sale-invoice-line.entity';
import { SalePayment, SalePaymentMethod } from '../entities/sale-payment.entity';
import { SaleStatusEventType } from '../entities/sale-status-history.entity';
import { getConsolidatedInvoice } from '../internal/consolidate-invoice.helper';
import { freeOrderTable } from '../internal/resolve-order-table.helper';
import { recomputeSalePoints } from '../internal/customer-points.helper';
import { recordSaleStatus } from '../internal/record-sale-status.helper';
import { findSaleInCompany } from '../internal/sale-lookups';
import { SALE_SERIALIZABLE_RETRY } from '../internal/sale-serializable-retry';

/**
 * Resultado del action — shape PlacePos `voidTicket`.
 */
export interface VoidSaleActionResult {
  message: string;
  creditNoteId: number | null;
  creditNoteNumber: string | null;
}

/**
 * Actor que ejecuta la anulación. Se persiste como `created_by`/`created_by_id`
 * en la NC y en el log de caja, y se usa para resolver la caja receptora
 * del reembolso CASH.
 */
export interface VoidSaleActor {
  id: number;
  fullName: string;
  type: string | null;
}

/**
 * Anula una venta. Espejo PlacePos `voidTicket`:
 *
 *   - `ORDER` → soft-delete directo (sin NC, sin stock, sin caja).
 *   - `SALE`  → genera NC `FULL_VOID`, devuelve stock, reversa CASH si aplica.
 *     Los pagos TRANSFER se IGNORAN intencionalmente — paridad PlacePos:
 *     `voidSale` local solo busca pagos CASH (`payment_method = 'CASH'`).
 *     Si hubo cobro por transferencia, la reversa del banco se gestiona
 *     manualmente o por `PUT /sales/:id` con `credit_correction_source`.
 *
 * Multi-tenant: el `companyId` se filtra en TODOS los lookups. Transacción
 * SERIALIZABLE para evitar carreras en idempotencia (FULL_VOID) y mutación
 * concurrente de la caja registradora.
 */
@Injectable()
export class VoidSaleAction {
  private readonly logger = new Logger(VoidSaleAction.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly incrementTicketNumberAction: IncrementTicketNumberAction,
    private readonly financialMovementsService: FinancialMovementsService,
  ) {}

  async execute(
    id: number,
    companyId: number,
    actor: VoidSaleActor,
    reason?: string | null,
    refundSource?: SaleCorrectionSourceDto | null,
  ): Promise<VoidSaleActionResult> {
    // Reintento ante 40001 (ver UpdateSaleAction): la transacción se re-ejecuta
    // completa desde cero.
    return runSerializableWithRetry<VoidSaleActionResult>(
      this.dataSource,
      async (manager) => {
        const sale = await findSaleInCompany(manager, id, companyId, {
          requireActive: false,
          lock: true,
        });

        if (sale.is_deleted) {
          throw new UnprocessableEntityException({
            message:
              sale.ticket_type === TicketType.ORDER
                ? 'Este pedido ya fue anulado anteriormente'
                : 'Esta venta ya fue anulada anteriormente',
            payload: { code: 'INVALID_TICKET_STATE' },
          });
        }

        if (sale.ticket_type === TicketType.ORDER) {
          return this.voidOrder(manager, sale, companyId, actor);
        }

        if (sale.ticket_type === TicketType.LOAN) {
          return this.voidLoan(manager, sale, companyId, actor);
        }

        return this.voidSale(manager, sale, companyId, actor, reason, refundSource ?? null);
      },
      SALE_SERIALIZABLE_RETRY,
    );
  }

  // --------------------------------------------------------------------------
  // ORDER: soft-delete directo
  // --------------------------------------------------------------------------

  private async voidOrder(
    manager: EntityManager,
    sale: SaleInvoice,
    companyId: number,
    actor: VoidSaleActor,
  ): Promise<VoidSaleActionResult> {
    await manager.update(
      SaleInvoice,
      { id: sale.id, company_id: String(companyId) },
      { is_deleted: true },
    );
    // Modo restaurante: anular un pedido LIBERA su mesa (si tenía). No-op si no.
    await freeOrderTable(manager, companyId, sale.table_id);
    // HISTORIAL: pedido anulado.
    await recordSaleStatus(manager, {
      companyId,
      saleInvoiceId: Number(sale.id),
      eventType: SaleStatusEventType.VOIDED,
      createdBy: actor.fullName,
    });
    this.logger.log({
      event: 'sale.voided.order',
      companyId,
      saleId: Number(sale.id),
      actorId: actor.id,
    });
    return {
      message: 'Pedido anulado exitosamente',
      creditNoteId: null,
      creditNoteNumber: null,
    };
  }

  // --------------------------------------------------------------------------
  // LOAN: soft-delete + devolución de stock (SIN NC, SIN caja)
  // --------------------------------------------------------------------------
  //
  // Un préstamo a tercero no movió dinero (ni caja, ni crédito, ni pagos), así
  // que anularlo NO genera nota crédito ni reversa de caja: solo devuelve la
  // mercancía al inventario (RETURN, simétrico al DEDUCT de la conversión) y
  // marca la factura como eliminada. Un préstamo nunca tiene notas de ajuste,
  // por lo que las líneas originales SON el estado consolidado.
  private async voidLoan(
    manager: EntityManager,
    sale: SaleInvoice,
    companyId: number,
    actor: VoidSaleActor,
  ): Promise<VoidSaleActionResult> {
    const lines = await manager.find(SaleInvoiceLine, {
      where: {
        sale_invoice_id: sale.id,
        company_id: String(companyId),
      },
    });

    if (lines.length > 0) {
      const inventoryLines = lines.map((l) => ({
        item_id: Number(l.product_id),
        quantity: Number(l.quantity),
        // Factor congelado en la línea → simetría exacta DEDUCT↔RETURN.
        packaging_value: l.packaging_value,
        combo_recipe: l.combo_recipe,
        // VARIANTES: devuelve a la MISMA variante que descontó el cobro.
        ...variantOf(l.variant_id),
      }));
      await adjustInventory(manager, companyId, inventoryLines, 'RETURN', {
        reason: 'SALE_VOID',
        referenceType: 'sale_invoice',
        referenceId: Number(sale.id),
        referenceCode: sale.ticket_number,
        description: `Anulación de préstamo a tercero ${sale.ticket_number}`,
        actorName: actor.fullName,
        actorUserId: actor.id,
        // El préstamo pudo incluir productos compartidos por el principal: la
        // devolución pega en la fila del dueño real (paridad con la conversión).
        crossCompanyAccess: true,
      });
    }

    await manager.update(
      SaleInvoice,
      { id: sale.id, company_id: String(companyId) },
      { is_deleted: true },
    );
    // Si el préstamo venía de un pedido en mesa, liberarla al anularlo.
    await freeOrderTable(manager, companyId, sale.table_id);

    // HISTORIAL: préstamo anulado.
    await recordSaleStatus(manager, {
      companyId,
      saleInvoiceId: Number(sale.id),
      eventType: SaleStatusEventType.VOIDED,
      createdBy: actor.fullName,
    });

    this.logger.log({
      event: 'sale.voided.loan',
      companyId,
      saleId: Number(sale.id),
      actorId: actor.id,
      lineCount: lines.length,
    });

    return {
      message: 'Préstamo anulado exitosamente',
      creditNoteId: null,
      creditNoteNumber: null,
    };
  }

  // --------------------------------------------------------------------------
  // SALE: NC FULL_VOID + reversa CASH
  // --------------------------------------------------------------------------

  private async voidSale(
    manager: EntityManager,
    sale: SaleInvoice,
    companyId: number,
    actor: VoidSaleActor,
    reason?: string | null,
    refundSource?: SaleCorrectionSourceDto | null,
  ): Promise<VoidSaleActionResult> {
    // Idempotencia: una sola FULL_VOID activa por venta.
    const existingFullVoid = await manager.findOne(CreditNote, {
      where: {
        company_id: String(companyId),
        sale_invoice_id: sale.id,
        operation_type: OperationType.FULL_VOID,
        is_deleted: false,
      },
      select: { id: true },
    });
    if (existingFullVoid) {
      throw new UnprocessableEntityException({
        message: 'Esta venta ya tiene una nota crédito de anulación total',
        payload: { code: 'ALREADY_FULL_VOIDED' },
      });
    }

    // La anulación TOTAL opera sobre el estado CONSOLIDADO (original + Σ ND −
    // Σ NC previas) — que es EXACTAMENTE lo que sigue descontado del inventario
    // y "vivo" contablemente. Usar las líneas originales sub-devolvería las
    // unidades añadidas por una ND previa y sobre-devolvería las ya removidas
    // por una NC parcial. El consolidado ya arrastra el `packaging_value`
    // congelado de cada línea (de la sale line original y de la credit_note_line
    // de las ND), así que el RETURN mantiene la simetría del FIX #2. Misma TX y
    // lock que el resto del método.
    const consolidated = await getConsolidatedInvoice(manager, companyId, Number(sale.id));
    if (!consolidated) {
      // Defensivo: la venta está lockeada arriba, así que esto no debería ocurrir.
      throw new NotFoundException('Venta no encontrada');
    }
    const consolidatedLines = consolidated.lines;

    // I-7: TODOS los pagos de la venta deben generar reversa, no solo CASH.
    //  - CASH  → CashRegisterLog(CREDIT_NOTE_FULL_VOID, OUT) en la caja del
    //            actor que anula (paridad PlacePos).
    //  - TRANSFER → FinancialMovement(EXPENSE, CREDIT_NOTE_REFUND) desde la
    //            cuenta bank/wallet indicada en `refund_source`.
    // Si hay pagos TRANSFER y no llega `refund_source` → 422.
    // Excluimos pagos YA reversados (is_voided): su dinero ya fue devuelto a la
    // cuenta original por `delete-sale-payment.action`, reversarlos otra vez
    // descuadraría la caja/banco (feature "eliminar/reversar un pago").
    const allPayments = await manager.find(SalePayment, {
      where: {
        sale_invoice_id: sale.id,
        company_id: String(companyId),
        is_voided: false,
      },
      order: { created_at: 'ASC' },
    });
    const transferPayments = allPayments.filter(
      (p) => p.payment_method === SalePaymentMethod.TRANSFER,
    );
    const cashPayments = allPayments.filter((p) => p.payment_method === SalePaymentMethod.CASH);
    // ADVANCE: pagos con anticipo. El neto se devuelve al `advance_balance` del
    // cliente (NO mueve caja — el anticipo nunca movió caja al consumirse).
    const advancePayments = allPayments.filter(
      (p) =>
        p.payment_method === SalePaymentMethod.ADVANCE || p.account_type === 'customer_advance',
    );

    if (
      transferPayments.length > 0 &&
      transferPayments.some((p) => toBig(p.amount).gt(0)) &&
      !refundSource
    ) {
      throw new UnprocessableEntityException({
        message:
          'La venta tiene cobros por transferencia. Indica refund_source para reembolsar la NC.',
        payload: { code: 'MISSING_REFUND_SOURCE' },
      });
    }

    // Folio CN.
    const cnTicket = await this.incrementTicketNumberAction.execute(
      manager,
      companyId,
      TicketSettingType.CREDIT_NOTE,
    );

    // El total/subtotal de la NC FULL_VOID = total CONSOLIDADO (no el original).
    // Así el consolidado neto de la venta queda en 0 tras anular (total − total)
    // y los puntos del cliente cuadran. tax_total = 0 (paridad con las NC de
    // edición, que no llevan IVA). Cuando todo ya se devolvió por NCs parciales
    // el consolidado no tiene líneas → total = 0.
    const creditNote = manager.create(CreditNote, {
      company_id: String(companyId),
      sale_invoice_id: sale.id,
      customer_id: sale.customer_id,
      note_number: cnTicket.formatted,
      note_type: NoteType.CREDIT,
      operation_type: OperationType.FULL_VOID,
      subtotal: consolidated.total,
      tax_total: 0,
      total: consolidated.total,
      reason: reason?.trim() || 'Anulación total de venta',
      created_by: actor.fullName,
      created_by_id: String(actor.id),
      is_deleted: false,
    });
    const savedNote = await manager.save(CreditNote, creditNote);

    // Una credit_note_line por línea CONSOLIDADA (no por línea original). El
    // consolidado no mapea 1:1 a una sola sale line → original_line_id = null.
    // Guard de vacío: insertar un array vacío revienta y adjustInventory no debe
    // llamarse; igual marcamos is_deleted y reversamos pagos más abajo.
    if (consolidatedLines.length > 0) {
      const noteLines = consolidatedLines.map((l) => ({
        company_id: String(companyId),
        credit_note_id: savedNote.id,
        original_line_id: null as string | null,
        product_id: String(l.item_id),
        packaging_id: null as string | null,
        description: l.name,
        quantity: l.quantity,
        unit_price: l.price,
        unit_cost: l.cost,
        subtotal: l.total,
        iva_percentage: 0,
        iva_amount: 0,
        total: l.total,
        // FIX #2: el RETURN devuelve stock con el MISMO factor congelado de la
        // línea consolidada (snapshot de la sale line original o de la ND).
        packaging_value: l.packaging_value ?? null,
        // FIX #3: y con la MISMA receta de combo con que se descontó.
        combo_recipe: l.combo_recipe ?? null,
        // VARIANTES: la variante de la línea consolidada.
        variant_id: toVariantId(l.variant_id) === null ? null : String(l.variant_id),
      }));
      await manager.insert(CreditNoteLine, noteLines);

      await adjustInventory(
        manager,
        companyId,
        consolidatedLines.map((l) => ({
          item_id: l.item_id,
          quantity: l.quantity,
          // FIX #2: factor congelado de la línea consolidada (simetría DEDUCT↔RETURN).
          packaging_value: l.packaging_value ?? null,
          // FIX #3: receta congelada — el combo se re-explota EXACTAMENTE igual
          // que al vender, aunque hoy tenga otros componentes.
          combo_recipe: l.combo_recipe ?? null,
          ...variantOf(l.variant_id),
        })),
        'RETURN',
        {
          reason: 'SALE_VOID',
          referenceType: 'credit_note',
          referenceId: Number(savedNote.id),
          referenceCode: savedNote.note_number,
          description: `Anulación total de venta — ${savedNote.note_number}`,
          actorName: actor.fullName,
          actorUserId: actor.id,
          // La venta pudo incluir productos COMPARTIDOS del principal (company_id
          // distinto de la sucursal): la devolución de stock debe resolver por el
          // set accesible y reponer en el dueño REAL. Sin esto, anular una venta
          // con productos compartidos no repone el stock del principal.
          crossCompanyAccess: true,
        },
      );
    }

    await manager.update(
      SaleInvoice,
      { id: sale.id, company_id: String(companyId) },
      { is_deleted: true },
    );

    // HISTORIAL: venta anulada (con NC FULL_VOID). VOIDED es un HITO, sin monto:
    // paridad con el backfill y con placepos (el detalle de la anulación vive en
    // la NC, no en el evento).
    await recordSaleStatus(manager, {
      companyId,
      saleInvoiceId: Number(sale.id),
      eventType: SaleStatusEventType.VOIDED,
      createdBy: actor.fullName,
    });

    // PUNTOS: tras emitir la NC FULL_VOID, el total consolidado queda en 0
    // (total − total). El recompute idempotente lleva los puntos otorgados a 0
    // y revierte el saldo del cliente por el delta negativo. La venta sigue
    // siendo ticket_type=SALE (el helper no bailar por is_deleted). Misma TX
    // SERIALIZABLE.
    await recomputeSalePoints(manager, Number(sale.id), companyId);

    // Reversa CASH: por cada pago CASH (puede haber más de uno) descuento
    // de la caja del actor + log CREDIT_NOTE_FULL_VOID. Paridad PlacePos
    // `registerCreditNoteFullVoid`.
    let cashRefunded = new Big(0);
    for (const cashPayment of cashPayments) {
      // Reembolsamos el NETO que entró a caja al cobrar (amount − change), NO
      // el bruto entregado por el cliente. Si hubo sobrepago (change>0), la
      // caja subió sólo por el neto; descontar el bruto la dejaría negativa.
      const amt = toBig(cashPayment.amount).minus(toBig(cashPayment.change_amount));
      if (amt.lte(0)) {
        continue;
      }
      await this.reverseCashPayment(
        manager,
        companyId,
        actor,
        Number(sale.id),
        Number(savedNote.id),
        preciseNumber(amt, 2),
      );
      cashRefunded = cashRefunded.plus(amt);
    }

    // Reversa TRANSFER: por cada pago TRANSFER, registramos un
    // FinancialMovement(EXPENSE, CREDIT_NOTE_REFUND) que descuenta el saldo
    // del bank/wallet destino. Un movimiento por pago original — así el
    // rastro contable coincide con los INCOMEs generados al cobrar.
    let transferRefunded = new Big(0);
    if (transferPayments.length > 0 && refundSource) {
      const target = await this.resolveRefundTarget(manager, companyId, refundSource);
      for (const transfer of transferPayments) {
        // Reversamos el mismo NETO que se acreditó al cobrar. En TRANSFER el
        // vuelto siempre es 0, así que el neto iguala `amount`; restamos
        // `change_amount` por defensa para no divergir si un dato legado lo
        // trajera distinto de 0.
        const amt = toBig(transfer.amount).minus(toBig(transfer.change_amount));
        if (amt.lte(0)) {
          continue;
        }
        await this.reverseTransferPayment(manager, companyId, actor, {
          target,
          amount: amt,
          noteNumber: savedNote.note_number,
          invoiceId: Number(sale.id),
          paymentId: Number(transfer.id),
        });
        transferRefunded = transferRefunded.plus(amt);
      }
    }

    // Reversa ADVANCE: por cada pago con anticipo devolvemos el neto al
    // `advance_balance` del cliente. NO mueve caja. Un pago ADVANCE siempre tuvo
    // un cliente asignado (el cobro lo exigió), así que `sale.customer_id` es
    // no-null; el guard es defensivo. Espejo placepos `voidOperations.ts`.
    let advanceRestored = new Big(0);
    if (advancePayments.length > 0 && sale.customer_id) {
      const customerId = Number(sale.customer_id);
      for (const advance of advancePayments) {
        const amt = toBig(advance.amount).minus(toBig(advance.change_amount));
        if (amt.lte(0)) {
          continue;
        }
        await restoreCustomerAdvance(manager, customerId, companyId, preciseNumber(amt, 2));
        advanceRestored = advanceRestored.plus(amt);
      }
    }

    this.logger.log({
      event: 'sale.voided.sale',
      companyId,
      saleId: Number(sale.id),
      creditNoteId: Number(savedNote.id),
      creditNoteNumber: savedNote.note_number,
      cashRefunded: preciseNumber(cashRefunded, 2),
      transferRefunded: preciseNumber(transferRefunded, 2),
      advanceRestored: preciseNumber(advanceRestored, 2),
      refundSourceType: refundSource?.type ?? null,
      refundSourceId: refundSource?.id ?? null,
      actorId: actor.id,
    });

    return {
      message: 'Venta anulada exitosamente. Se generó nota crédito.',
      creditNoteId: Number(savedNote.id),
      creditNoteNumber: savedNote.note_number,
    };
  }

  /**
   * Descuenta `amount` de la caja del actor + log `CREDIT_NOTE_FULL_VOID`.
   * Lanza 422 INSUFFICIENT_REGISTER_BALANCE si el saldo no alcanza (edge:
   * el cobrador ya gastó el dinero antes de la anulación).
   */
  private async reverseCashPayment(
    manager: EntityManager,
    companyId: number,
    actor: VoidSaleActor,
    invoiceId: number,
    creditNoteId: number,
    amount: number,
  ): Promise<void> {
    const register = await getOrCreateCashRegisterForUser(manager, companyId, actor.id);
    const newBalance = toBig(register.balance).minus(amount);
    if (newBalance.lt(0)) {
      throw new UnprocessableEntityException({
        message:
          'El saldo de la caja no alcanza para reversar el pago en efectivo. Anula manualmente.',
        payload: {
          code: 'INSUFFICIENT_REGISTER_BALANCE',
          required: amount,
          available: Number(register.balance),
        },
      });
    }
    await manager.update(
      CashRegister,
      { id: register.id, company_id: String(companyId) },
      { balance: Number(newBalance.toFixed(2)) },
    );
    const log = manager.create(CashRegisterLog, {
      company_id: String(companyId),
      cash_register_id: register.id,
      type: CashRegisterLogType.CREDIT_NOTE_FULL_VOID,
      direction: 'OUT',
      amount,
      affects_balance: true,
      invoice_id: String(invoiceId),
      credit_note_id: String(creditNoteId),
      description: `Devolución por anulación total — Venta #${invoiceId}`,
      created_by: actor.fullName,
      created_by_id: String(actor.id),
      is_credit_related: false,
    });
    await manager.save(CashRegisterLog, log);
  }

  /**
   * Resuelve y lockea la cuenta destino del reembolso TRANSFER. Solo
   * acepta bank/wallet — `cash_register` se rechaza con 422 porque
   * conceptualmente un cobro TRANSFER no puede reembolsarse a efectivo
   * sin un retiro físico (PlacePos no lo soporta tampoco).
   */
  private async resolveRefundTarget(
    manager: EntityManager,
    companyId: number,
    source: SaleCorrectionSourceDto,
  ): Promise<{ type: 'bank' | 'wallet'; id: number; balance: Big }> {
    if (source.type === 'cash_register') {
      throw new UnprocessableEntityException({
        message:
          'No se puede reembolsar una venta TRANSFER a una caja de efectivo. Selecciona un banco o billetera.',
        payload: { code: 'INVALID_REFUND_DESTINATION' },
      });
    }
    if (source.type === 'wallet') {
      const wallet = await manager.findOne(Wallet, {
        where: {
          id: String(source.id),
          company_id: String(companyId),
          is_archived: false,
        },
        lock: { mode: 'pessimistic_write' },
      });
      if (!wallet) {
        throw new NotFoundException('Billetera destino no encontrada');
      }
      return { type: 'wallet', id: Number(wallet.id), balance: toBig(wallet.balance) };
    }
    const bank = await manager.findOne(Bank, {
      where: {
        id: String(source.id),
        company_id: String(companyId),
        is_archived: false,
      },
      lock: { mode: 'pessimistic_write' },
    });
    if (!bank) {
      throw new NotFoundException('Banco destino no encontrado');
    }
    return { type: 'bank', id: Number(bank.id), balance: toBig(bank.balance) };
  }

  /**
   * Descuenta `amount` de la cuenta bank/wallet destino + emite
   * FinancialMovement(EXPENSE, CREDIT_NOTE_REFUND). Lanza 422
   * INSUFFICIENT_BALANCE si la cuenta no tiene saldo suficiente.
   */
  private async reverseTransferPayment(
    manager: EntityManager,
    companyId: number,
    actor: VoidSaleActor,
    params: {
      target: { type: 'bank' | 'wallet'; id: number; balance: Big };
      amount: Big;
      noteNumber: string;
      invoiceId: number;
      paymentId: number;
    },
  ): Promise<void> {
    const newBalance = params.target.balance.minus(params.amount);
    if (newBalance.lt(0)) {
      throw new UnprocessableEntityException({
        message:
          'El saldo de la cuenta no alcanza para reversar el cobro por transferencia. Selecciona otra cuenta o reconcilia manualmente.',
        payload: {
          code: 'INSUFFICIENT_BALANCE',
          required: preciseNumber(params.amount, 2),
          available: preciseNumber(params.target.balance, 2),
        },
      });
    }
    const newBalanceNum = preciseNumber(newBalance, 2);
    if (params.target.type === 'wallet') {
      await manager.update(
        Wallet,
        { id: String(params.target.id), company_id: String(companyId) },
        { balance: newBalanceNum },
      );
    } else {
      await manager.update(
        Bank,
        { id: String(params.target.id), company_id: String(companyId) },
        { balance: newBalanceNum },
      );
    }
    params.target.balance = newBalance;

    const destinationAccountRef: AccountReference = params.target.type;
    await this.financialMovementsService.record(manager, {
      companyId,
      amount: preciseNumber(params.amount, 2),
      movement_type: MovementType.EXPENSE,
      concept: MovementConcept.CREDIT_NOTE_REFUND,
      description: `Reembolso por anulación de venta — NC ${params.noteNumber} (venta #${params.invoiceId})`,
      source_type: destinationAccountRef,
      source_id: params.target.id,
      destination_type: null,
      destination_id: null,
      reference_code: `SALE-VOID-${params.noteNumber}-PAY-${params.paymentId}`,
      created_by: actor.fullName,
      created_by_id: actor.id,
    });
  }
}

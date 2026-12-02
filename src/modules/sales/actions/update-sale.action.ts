import {
  ForbiddenException,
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
import { CashRegister } from '@/modules/cash-register/entities/cash-register.entity';
import {
  CashRegisterLog,
  CashRegisterLogType,
} from '@/modules/cash-register/entities/cash-register-log.entity';
import { getOrCreateCashRegisterForUser } from '@/modules/cash-register/internal/get-or-create-cash-register-for-user.helper';
import { CreditNoteLine } from '@/modules/credit-notes/entities/credit-note-line.entity';
import {
  CreditNote,
  NoteType,
  OperationType,
} from '@/modules/credit-notes/entities/credit-note.entity';
import { Customer } from '@/modules/customers/entities/customer.entity';
import {
  MovementConcept,
  MovementType,
} from '@/modules/financial-movements/entities/financial-movement.entity';
import { FinancialMovementsService } from '@/modules/financial-movements/financial-movements.service';
import {
  adjustInventory,
  type ComboRecipeSnapshot,
} from '@/modules/products/internal/adjust-inventory.helper';
import { toVariantId, variantOf } from '@/modules/products/internal/variant-of';
import { resolveComboRecipes } from '@/modules/products/internal/resolve-combo-recipe.helper';
import { resolveLineVariants } from '@/modules/products/internal/product-variants.helper';
import { resolvePackagingValues } from '@/modules/products/internal/resolve-packaging-value.helper';
import { IncrementTicketNumberAction } from '@/modules/ticket-settings/actions/increment-ticket-number.action';
import { TicketSettingType } from '@/modules/ticket-settings/entities/ticket-setting.entity';
import { Wallet } from '@/modules/wallets/entities/wallet.entity';

import { SaleCorrectionSourceDto, UpdateSaleDto, UpdateSaleLineDto } from '../dto/update-sale.dto';
import { SaleCredit, SaleCreditStatus } from '../entities/sale-credit.entity';
import { SaleInvoiceLine } from '../entities/sale-invoice-line.entity';
import { SalePayment, SalePaymentMethod } from '../entities/sale-payment.entity';
import { SaleInvoice, TicketType } from '../entities/sale-invoice.entity';
import {
  getConsolidatedInvoice,
  lineKey,
  type ConsolidatedInvoice,
  type ConsolidatedLine,
} from '../internal/consolidate-invoice.helper';
import { translateSaleConstraintError } from '../internal/constraint-errors';
import { recomputeSalePoints } from '../internal/customer-points.helper';
import { getSaleCollectionState } from '../internal/sale-collection-state';
import { SALE_SERIALIZABLE_RETRY } from '../internal/sale-serializable-retry';
import { assertMarginAboveMinimum } from '../internal/margin-guard.helper';
import { findSaleInCompany } from '../internal/sale-lookups';

/**
 * Resultado del action — shape PlacePos `editTicket`.
 */
export interface UpdateSaleActionResult {
  message: string;
  creditNoteId: number | null;
  creditNoteNumber: string | null;
  debitNoteId: number | null;
  debitNoteNumber: string | null;
}

/**
 * Actor que ejecuta la edición (User u Employee). Se persiste como
 * `created_by` en cualquier NC/ND emitida y se usa para evaluar overrides
 * de margen mínimo.
 */
export interface UpdateSaleActor {
  id: number;
  fullName: string;
  type: string | null;
}

export interface PlacePosLineDifference {
  type: 'removed' | 'added' | 'reduced' | 'increased';
  item_id: number;
  name: string;
  cost: number;
  price: number;
  quantity: number;
  total: number;
  /**
   * FIX #2: factor de empaque CONGELADO que se pasa al motor y se persiste en
   * la `credit_note_line`. El valor que va al ajuste DEBE ser el mismo que se
   * guarda (simetría). `removed`/`reduced` lo copian de la línea consolidada
   * (el factor con que se descontó); `added`/`increased` lo resuelven del
   * producto vigente (helper) en el emisor de la ND.
   */
  packaging_value: number | null;
  /**
   * FIX #3: receta del combo CONGELADA, hermana de `packaging_value` y con el
   * mismo reparto: `removed`/`reduced` la copian de la línea consolidada (la
   * receta con que se descontó); `added`/`increased` la resuelven del producto
   * vigente en el emisor de la ND.
   */
  combo_recipe: ComboRecipeSnapshot | null;
  /**
   * VARIANTES: variante de la línea. `removed`/`reduced` la copian de la línea
   * consolidada (la que se descontó); `added`/`increased` la toman del carrito
   * (ya validada). `null` = sin variante → solo se mueve el total.
   */
  variant_id: number | null;
}

/**
 * Edita una venta. Espejo byte-por-byte del `editTicket` (`editOrder` +
 * `editSale`) de PlacePos local. Multi-tenant: el `companyId` se inyecta
 * desde el JWT — nunca del payload.
 *
 * --------------------------------------------------------------------------
 * Flujo según `ticket_type`
 * --------------------------------------------------------------------------
 *
 *   - `ORDER`: reemplazo total (DELETE + INSERT lines, UPDATE cabecera).
 *     Sin NC/ND, sin inventario, sin caja.
 *   - `SALE`:
 *       * Sin delta de líneas:
 *         - Si no cambia el cliente → no-op.
 *         - Si cambia el cliente → UPDATE `customer_*` (guard SaleCredit).
 *       * Con delta:
 *         - NC `PARTIAL_VOID` (o `FULL_VOID` si la edición remueve toda la
 *           venta) por líneas removidas / reducidas.
 *         - ND `ADDITION` por líneas añadidas / incrementadas.
 *         - Si la edición incluye ND → guard de margen consolidado.
 *         - Inventario diferencial (RETURN para NC, DEDUCT para ND).
 *         - Movimientos de caja / banco / wallet si vienen
 *           `credit_correction_source` / `debit_correction_source`.
 *
 * --------------------------------------------------------------------------
 * Transacción SERIALIZABLE
 * --------------------------------------------------------------------------
 *
 * SERIALIZABLE protege contra anomalías de lectura no repetible cuando se
 * evalúa el delta + balance del crédito mientras un cobro paralelo
 * (`POST /payments`) muta el SaleCredit. Espejo CLAUDE.md §9.4.
 */
@Injectable()
export class UpdateSaleAction {
  private readonly logger = new Logger(UpdateSaleAction.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly incrementTicketNumberAction: IncrementTicketNumberAction,
    private readonly financialMovementsService: FinancialMovementsService,
  ) {}

  async execute(
    id: number,
    dto: UpdateSaleDto,
    companyId: number,
    actor: UpdateSaleActor,
  ): Promise<UpdateSaleActionResult> {
    // SERIALIZABLE puede abortar con 40001 aunque el código sea correcto (otra
    // transacción concurrente, incluso de otro negocio, comparte predicados):
    // se reintenta la transacción COMPLETA desde cero (relee el consolidado).
    return runSerializableWithRetry<UpdateSaleActionResult>(
      this.dataSource,
      async (manager) => this.run(manager, id, dto, companyId, actor),
      SALE_SERIALIZABLE_RETRY,
    );
  }

  private async run(
    manager: EntityManager,
    id: number,
    dto: UpdateSaleDto,
    companyId: number,
    actor: UpdateSaleActor,
  ): Promise<UpdateSaleActionResult> {
    if (dto.override_margin === true && actor.type !== 'owner' && actor.type !== 'superadmin') {
      throw new ForbiddenException({
        message: 'Solo el dueño puede forzar el override de margen mínimo.',
        payload: { code: 'OVERRIDE_NOT_ALLOWED' },
      });
    }

    const sale = await findSaleInCompany(manager, id, companyId, {
      requireActive: true,
      lock: true,
    });

    if (sale.ticket_type === TicketType.ORDER) {
      return this.editOrderFlow(manager, sale, dto, companyId, actor);
    }
    return this.editSaleFlow(manager, sale, dto, companyId, actor);
  }

  // --------------------------------------------------------------------------
  // ORDER flow — espejo PlacePos editOrder
  // --------------------------------------------------------------------------

  private async editOrderFlow(
    manager: EntityManager,
    sale: SaleInvoice,
    dto: UpdateSaleDto,
    companyId: number,
    actor: UpdateSaleActor,
  ): Promise<UpdateSaleActionResult> {
    if (!dto.items || dto.items.length === 0) {
      throw new UnprocessableEntityException(
        'Se requieren items para editar el pedido. Para anular usa POST /sales/:id/void.',
      );
    }
    if (
      dto.total === undefined ||
      dto.cost === undefined ||
      dto.profit === undefined ||
      dto.margin === undefined
    ) {
      throw new UnprocessableEntityException(
        'Los totales (total, cost, profit, margin) son obligatorios para editar un pedido.',
      );
    }

    const resolvedCustomer = await this.resolveCustomerForPayload(manager, dto, companyId);

    await manager.delete(SaleInvoiceLine, {
      sale_invoice_id: sale.id,
      company_id: String(companyId),
    });

    // FIX #2: re-snapshot del factor de empaque al reemplazar las líneas del
    // ORDER (el pedido aún no toca inventario, pero al cobrarse el DEDUCT leerá
    // este `packaging_value`). Mismo resolve+store que en la creación, en modo
    // cross-company (el DEDUCT al cobrar usa `crossCompanyAccess:true`).
    const packagingValueByItem = await resolvePackagingValues(
      manager,
      companyId,
      dto.items.map((item) => Number(item.item_id)),
      true,
    );
    // FIX #3: re-snapshot de la receta por el mismo motivo — si el pedido se
    // edita hoy y se cobra mañana, el DEDUCT debe usar la receta de HOY, que es
    // la que quedó registrada en la línea.
    const comboRecipeByItem = await resolveComboRecipes(
      manager,
      companyId,
      dto.items.map((item) => Number(item.item_id)),
      true,
    );
    // VARIANTES: variante validada por línea (null si no trae o están apagadas).
    const variantByLine = await resolveLineVariants(manager, companyId, dto.items);
    const lineRows = dto.items.map((item, index) =>
      mapPayloadLineToRow(
        item,
        sale.id,
        companyId,
        packagingValueByItem.get(Number(item.item_id)) ?? null,
        comboRecipeByItem.get(Number(item.item_id)) ?? null,
        variantByLine[index],
      ),
    );
    await manager.insert(SaleInvoiceLine, lineRows);

    try {
      await manager.update(
        SaleInvoice,
        { id: sale.id, company_id: String(companyId) },
        {
          customer_id: resolvedCustomer.customerId,
          customer_name: resolvedCustomer.customerName,
          subtotal: dto.total,
          tax_total: 0,
          total: dto.total,
          cost: dto.cost,
          profit: dto.profit,
          margin: dto.margin,
        },
      );
    } catch (error) {
      translateSaleConstraintError(error);
      throw error;
    }

    this.logger.log({
      event: 'sale.updated.order',
      companyId,
      saleId: Number(sale.id),
      actorId: actor.id,
    });

    return {
      message: 'Pedido actualizado exitosamente',
      creditNoteId: null,
      creditNoteNumber: null,
      debitNoteId: null,
      debitNoteNumber: null,
    };
  }

  // --------------------------------------------------------------------------
  // SALE flow — espejo PlacePos editSale
  // --------------------------------------------------------------------------

  private async editSaleFlow(
    manager: EntityManager,
    sale: SaleInvoice,
    dto: UpdateSaleDto,
    companyId: number,
    actor: UpdateSaleActor,
  ): Promise<UpdateSaleActionResult> {
    const fullVoid = await manager.findOne(CreditNote, {
      where: {
        company_id: String(companyId),
        sale_invoice_id: sale.id,
        operation_type: OperationType.FULL_VOID,
        is_deleted: false,
      },
      select: { id: true },
    });
    if (fullVoid) {
      throw new UnprocessableEntityException({
        message: 'Esta venta tiene una anulación total activa y no se puede editar',
        payload: { code: 'SALE_FULL_VOIDED' },
      });
    }

    const consolidated = await getConsolidatedInvoice(manager, companyId, Number(sale.id));
    if (!consolidated) {
      throw new NotFoundException('Venta no encontrada');
    }

    const customerChanged = this.hasCustomerChanged(dto, consolidated);
    // Cliente anterior (antes de aplicar el cambio): necesario para mover los
    // puntos del dueño previo al nuevo. `applyCustomerChange` hace UPDATE y no
    // muta `sale` en memoria, pero lo capturamos explícitamente por claridad.
    const oldCustomerId = sale.customer_id;

    // Si no llegan líneas, solo se permite cambio de cliente.
    if (!dto.items) {
      if (!customerChanged) {
        return this.noChangesResult();
      }
      await this.applyCustomerChange(manager, sale, dto, companyId);
      // Sin cambios de líneas el consolidado no varía; solo cambia el dueño.
      await recomputeSalePoints(manager, Number(sale.id), companyId, oldCustomerId);
      return {
        message: 'Cliente de la venta actualizado',
        creditNoteId: null,
        creditNoteNumber: null,
        debitNoteId: null,
        debitNoteNumber: null,
      };
    }

    // VARIANTES: se validan y normalizan ANTES del delta (null si la línea no
    // trae variante o el negocio las tiene apagadas), porque forman parte de la
    // identidad de la línea.
    const resolvedVariants = await resolveLineVariants(manager, companyId, dto.items);
    const itemsWithVariants = dto.items.map((item, index) => ({
      ...item,
      variant_id: resolvedVariants[index],
    }));
    const { removedOrReduced, addedOrIncreased } = calculatePlacePosLineDifferences(
      consolidated.lines,
      itemsWithVariants,
    );

    if (removedOrReduced.length === 0 && addedOrIncreased.length === 0) {
      if (!customerChanged) {
        return this.noChangesResult();
      }
      await this.applyCustomerChange(manager, sale, dto, companyId);
      await recomputeSalePoints(manager, Number(sale.id), companyId, oldCustomerId);
      return {
        message: 'Cliente de la venta actualizado',
        creditNoteId: null,
        creditNoteNumber: null,
        debitNoteId: null,
        debitNoteNumber: null,
      };
    }

    // Guard de margen consolidado SOLO cuando la edición incluye ND
    // (productos añadidos / aumentados). Una NC pura siempre reduce el
    // margen — paridad PlacePos.
    if (addedOrIncreased.length > 0) {
      if (dto.total === undefined || dto.cost === undefined) {
        throw new UnprocessableEntityException(
          'Los totales consolidados (total, cost) son obligatorios cuando se añaden o incrementan líneas.',
        );
      }
      await assertMarginAboveMinimum({
        manager,
        companyId,
        total: dto.total,
        cost: dto.cost,
        overrideMargin: dto.override_margin === true,
        userType: actor.type,
        messagePrefix: 'El margen consolidado de la venta',
      });
    }

    const isFullVoidEdit =
      removedOrReduced.length === consolidated.lines.length &&
      addedOrIncreased.length === 0 &&
      removedOrReduced.every((r) => r.type === 'removed');

    // VENTA A CRÉDITO: la corrección ajusta primero la DEUDA, no la caja.
    //   - ND: el cliente no paga en el momento; solo sube lo que debe. Nunca
    //     entra dinero (se ignora `debit_correction_source`).
    //   - NC: baja lo que debe. Solo se DEVUELVE dinero si lo ya abonado supera
    //     el nuevo total: `reembolso = max(0, abonado − nuevo total)`. Un crédito
    //     sin abonos nunca devuelve nada.
    // Al final el SaleCredit se resincroniza con el consolidado.
    // Venta de CONTADO: comportamiento de siempre (la NC devuelve su total y la
    // ND registra el cobro).
    const saleCredit = await manager.findOne(SaleCredit, {
      where: { company_id: String(companyId), sale_invoice_id: sale.id },
      lock: { mode: 'pessimistic_write' },
    });
    const collection = await getSaleCollectionState(
      manager,
      companyId,
      Number(sale.id),
      saleCredit,
    );
    const isCreditSale = saleCredit !== null;
    const creditDiffTotal = sumDiffTotals(removedOrReduced);
    const debitDiffTotal = sumDiffTotals(addedOrIncreased);
    const newConsolidatedTotal = toBig(consolidated.total)
      .minus(creditDiffTotal)
      .plus(debitDiffTotal);
    const creditRefund = isCreditSale
      ? computeCreditSaleRefund(collection.paid_amount, newConsolidatedTotal, creditDiffTotal)
      : preciseNumber(creditDiffTotal, 2);

    let creditNoteId: number | null = null;
    let creditNoteNumber: string | null = null;
    let debitNoteId: number | null = null;
    let debitNoteNumber: string | null = null;

    if (removedOrReduced.length > 0) {
      const credit = await this.emitCreditNote(manager, {
        companyId,
        sale,
        customerId: this.currentCustomerId(sale),
        lines: removedOrReduced,
        isFullVoidEdit,
        actor,
        source: creditRefund > 0 ? (dto.credit_correction_source ?? null) : null,
        refundAmount: creditRefund,
      });
      creditNoteId = credit.id;
      creditNoteNumber = credit.number;
    }

    if (addedOrIncreased.length > 0) {
      // FIX #2: las líneas añadidas/incrementadas son una NUEVA deducción de
      // stock; resolvemos el factor de empaque del producto VIGENTE (helper) y
      // lo fijamos en el diff. El mismo valor se pasa al motor (DEDUCT) y se
      // persiste en la credit_note_line de la ND (simetría con su futuro RETURN).
      // Modo cross-company: el DEDUCT de la ND usa `crossCompanyAccess:true`, así
      // que un producto compartido también queda con su factor congelado.
      const debitPackaging = await resolvePackagingValues(
        manager,
        companyId,
        addedOrIncreased.map((l) => l.item_id),
        true,
      );
      // FIX #3: idem para la receta — lo que la ND descuenta ahora es lo que
      // su futura devolución tendrá que reponer.
      const debitRecipes = await resolveComboRecipes(
        manager,
        companyId,
        addedOrIncreased.map((l) => l.item_id),
        true,
      );
      for (const diff of addedOrIncreased) {
        diff.packaging_value = debitPackaging.get(diff.item_id) ?? null;
        diff.combo_recipe = debitRecipes.get(diff.item_id) ?? null;
      }
      const debit = await this.emitDebitNote(manager, {
        companyId,
        sale,
        customerId: this.currentCustomerId(sale),
        lines: addedOrIncreased,
        actor,
        source: dto.debit_correction_source ?? null,
        movesMoney: !isCreditSale,
        // override_stock solo lo respeta el ajuste si el actor es owner/superadmin
        // — paridad PlacePos `editSale` (processDebitPart: allowOverride).
        overrideStock:
          dto.override_stock === true && (actor.type === 'owner' || actor.type === 'superadmin'),
      });
      debitNoteId = debit.id;
      debitNoteNumber = debit.number;
    }

    if (customerChanged) {
      await this.applyCustomerChange(manager, sale, dto, companyId);
    }

    if (saleCredit && !isFullVoidEdit) {
      await this.syncCreditToConsolidated(
        manager,
        saleCredit,
        companyId,
        Number(sale.id),
        collection.paid_amount,
      );
    }

    // PUNTOS: tras emitir NC (PARTIAL_VOID / FULL_VOID) y/o ND (ADDITION) y
    // aplicar el cambio de cliente, el recompute idempotente recalcula los
    // puntos sobre el total consolidado actual (total − Σ CREDIT + Σ DEBIT −
    // creditPrincipal) y ajusta el saldo del cliente vigente por el delta.
    // Misma TX SERIALIZABLE.
    await recomputeSalePoints(
      manager,
      Number(sale.id),
      companyId,
      customerChanged ? oldCustomerId : undefined,
    );

    let message = 'Venta editada exitosamente.';
    if (creditNoteNumber) {
      message += ` Nota crédito: ${creditNoteNumber}.`;
    }
    if (debitNoteNumber) {
      message += ` Nota débito: ${debitNoteNumber}.`;
    }
    if (customerChanged) {
      message += ' Cliente actualizado.';
    }

    this.logger.log({
      event: 'sale.updated.sale',
      companyId,
      saleId: Number(sale.id),
      creditNoteId,
      creditNoteNumber,
      debitNoteId,
      debitNoteNumber,
      customerChanged,
      removed: removedOrReduced.length,
      added: addedOrIncreased.length,
      actorId: actor.id,
    });

    return {
      message,
      creditNoteId,
      creditNoteNumber,
      debitNoteId,
      debitNoteNumber,
    };
  }

  // --------------------------------------------------------------------------
  // Helpers
  // --------------------------------------------------------------------------

  private noChangesResult(): UpdateSaleActionResult {
    return {
      message: 'No hay cambios que procesar',
      creditNoteId: null,
      creditNoteNumber: null,
      debitNoteId: null,
      debitNoteNumber: null,
    };
  }

  /**
   * Devuelve el customer_id actual del sale como number|null. Lo usamos al
   * fijar `credit_notes.customer_id` para snapshot histórico, antes de
   * aplicar un eventual cambio de cliente.
   */
  private currentCustomerId(sale: SaleInvoice): number | null {
    return sale.customer_id === null ? null : Number(sale.customer_id);
  }

  /**
   * Compara el customer del payload contra el de la venta consolidada SOLO
   * por id. `undefined` en el DTO se interpreta como "no tocar" (paridad
   * PlacePos `hasCustomerChanged`).
   */
  private hasCustomerChanged(dto: UpdateSaleDto, consolidated: ConsolidatedInvoice): boolean {
    if (dto.customer_id === undefined) {
      return false;
    }
    const current = consolidated.customerId ?? null;
    const next = dto.customer_id === null ? null : Number(dto.customer_id);
    return current !== next;
  }

  /**
   * Resuelve `customer_id`/`customer_name` para persistir. Multi-tenant +
   * filtro `is_archived = false`. Si el DTO trae `customer_name` lo respeta
   * como snapshot (paridad PlacePos: el name se guarda tal como llega del
   * cliente sin tocar el catálogo); si no, toma `customer.name`.
   */
  private async resolveCustomerForPayload(
    manager: EntityManager,
    dto: UpdateSaleDto,
    companyId: number,
  ): Promise<{ customerId: string | null; customerName: string | null }> {
    if (dto.customer_id === undefined || dto.customer_id === null) {
      return { customerId: null, customerName: dto.customer_name ?? null };
    }
    const customer = await manager.findOne(Customer, {
      where: {
        id: String(dto.customer_id),
        company_id: String(companyId),
        is_archived: false,
      },
      select: { id: true, name: true },
    });
    if (!customer) {
      throw new UnprocessableEntityException('Cliente no encontrado o archivado');
    }
    return {
      customerId: customer.id,
      customerName: dto.customer_name ?? customer.name,
    };
  }

  /**
   * Aplica UPDATE de customer_* con guards. Solo se invoca cuando ya se
   * determinó que el cliente cambia.
   */
  private async applyCustomerChange(
    manager: EntityManager,
    sale: SaleInvoice,
    dto: UpdateSaleDto,
    companyId: number,
  ): Promise<void> {
    await this.assertNoLockedCredit(manager, Number(sale.id), companyId);
    const resolved = await this.resolveCustomerForPayload(manager, dto, companyId);
    try {
      await manager.update(
        SaleInvoice,
        { id: sale.id, company_id: String(companyId) },
        {
          customer_id: resolved.customerId,
          customer_name: resolved.customerName,
        },
      );
    } catch (error) {
      translateSaleConstraintError(error);
      throw error;
    }
  }

  /**
   * Bloquea el cambio de cliente cuando la venta tiene `SaleCredit` con
   * `paid_amount > 0` — espejo PlacePos `assertNoLockedCredit`.
   */
  private async assertNoLockedCredit(
    manager: EntityManager,
    saleId: number,
    companyId: number,
  ): Promise<void> {
    const credit = await manager.findOne(SaleCredit, {
      where: { sale_invoice_id: String(saleId), company_id: String(companyId) },
      select: { id: true, paid_amount: true },
    });
    if (credit && toBig(credit.paid_amount).gt(0)) {
      throw new UnprocessableEntityException({
        message:
          'No se puede cambiar el cliente: la venta tiene abonos a crédito recibidos. ' +
          'Anula los abonos antes de reasignar el cliente.',
        payload: { code: 'SALE_CREDIT_HAS_PAYMENTS' },
      });
    }
  }

  /**
   * Crea NC (`PARTIAL_VOID` o `FULL_VOID` si la edición remueve toda la
   * venta) + CreditNoteLines, ajusta inventario `RETURN` y, si viene
   * `credit_correction_source`, registra el reembolso en caja o
   * `financial_movements`. Si es FULL_VOID, marca la venta como
   * `is_deleted = true`.
   */
  private async emitCreditNote(
    manager: EntityManager,
    params: {
      companyId: number;
      sale: SaleInvoice;
      customerId: number | null;
      lines: PlacePosLineDifference[];
      isFullVoidEdit: boolean;
      actor: UpdateSaleActor;
      source: SaleCorrectionSourceDto | null;
      /**
       * Dinero que SALE por esta NC. Contado = total de la NC; crédito =
       * solo el excedente abonado sobre el nuevo total (0 si no hay).
       */
      refundAmount: number;
    },
  ): Promise<{ id: number; number: string }> {
    const ticket = await this.incrementTicketNumberAction.execute(
      manager,
      params.companyId,
      TicketSettingType.CREDIT_NOTE,
    );
    const total = params.lines.reduce((s, l) => s.plus(toBig(l.total)), toBig(0));
    const operationType = params.isFullVoidEdit
      ? OperationType.FULL_VOID
      : OperationType.PARTIAL_VOID;

    const cn = manager.create(CreditNote, {
      company_id: String(params.companyId),
      sale_invoice_id: params.sale.id,
      customer_id: params.customerId === null ? null : String(params.customerId),
      note_number: ticket.formatted,
      note_type: NoteType.CREDIT,
      operation_type: operationType,
      subtotal: preciseNumber(total, 2),
      tax_total: 0,
      total: preciseNumber(total, 2),
      reason: 'Edición de venta — productos removidos o reducidos',
      created_by: params.actor.fullName,
      created_by_id: String(params.actor.id),
      is_deleted: false,
    });
    const saved = await manager.save(CreditNote, cn);

    const cnLines = params.lines.map((l) => ({
      company_id: String(params.companyId),
      credit_note_id: saved.id,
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
      // FIX #2: factor congelado (copiado de la línea consolidada removida/
      // reducida) — el mismo que se pasa al RETURN.
      packaging_value: l.packaging_value,
      // FIX #3: receta congelada — idéntico criterio.
      combo_recipe: l.combo_recipe,
      variant_id: l.variant_id === null ? null : String(l.variant_id),
    }));
    await manager.insert(CreditNoteLine, cnLines);

    await adjustInventory(
      manager,
      params.companyId,
      params.lines.map((l) => ({
        item_id: l.item_id,
        quantity: l.quantity,
        packaging_value: l.packaging_value,
        combo_recipe: l.combo_recipe,
        ...variantOf(l.variant_id),
      })),
      'RETURN',
      {
        reason: 'SALE_EDIT_CREDIT',
        referenceType: 'credit_note',
        referenceId: Number(saved.id),
        referenceCode: saved.note_number,
        description: `NC por edición — ${saved.note_number}`,
        actorName: params.actor.fullName,
        actorUserId: params.actor.id,
        // La venta editada pudo incluir productos COMPARTIDOS del principal:
        // la devolución (NC) debe reponer el stock en el dueño REAL.
        crossCompanyAccess: true,
      },
    );

    if (params.isFullVoidEdit) {
      await manager.update(
        SaleInvoice,
        { id: params.sale.id, company_id: String(params.companyId) },
        { is_deleted: true },
      );
    }

    const refund = preciseNumber(toBig(params.refundAmount), 2);
    if (refund > 0 && params.source) {
      await this.applyCorrectionMovement(manager, {
        direction: 'CREDIT',
        amount: refund,
        companyId: params.companyId,
        invoiceId: Number(params.sale.id),
        creditNoteId: Number(saved.id),
        noteNumber: saved.note_number,
        isFullVoid: params.isFullVoidEdit,
        actor: params.actor,
        source: params.source,
      });
    }

    return { id: Number(saved.id), number: saved.note_number };
  }

  /**
   * Crea ND `ADDITION` + ND lines, ajusta inventario `DEDUCT` y, si viene
   * `debit_correction_source`, registra el cobro adicional en caja o
   * `financial_movements`.
   */
  private async emitDebitNote(
    manager: EntityManager,
    params: {
      companyId: number;
      sale: SaleInvoice;
      customerId: number | null;
      lines: PlacePosLineDifference[];
      actor: UpdateSaleActor;
      source: SaleCorrectionSourceDto | null;
      overrideStock: boolean;
      /**
       * false en una venta A CRÉDITO: la ND solo aumenta la deuda, no entra
       * dinero (sin movimiento de caja/banco ni SalePayment).
       */
      movesMoney: boolean;
    },
  ): Promise<{ id: number; number: string }> {
    const ticket = await this.incrementTicketNumberAction.execute(
      manager,
      params.companyId,
      TicketSettingType.DEBIT_NOTE,
    );
    const total = params.lines.reduce((s, l) => s.plus(toBig(l.total)), toBig(0));

    const dn = manager.create(CreditNote, {
      company_id: String(params.companyId),
      sale_invoice_id: params.sale.id,
      customer_id: params.customerId === null ? null : String(params.customerId),
      note_number: ticket.formatted,
      note_type: NoteType.DEBIT,
      operation_type: OperationType.ADDITION,
      subtotal: preciseNumber(total, 2),
      tax_total: 0,
      total: preciseNumber(total, 2),
      reason: 'Edición de venta — productos añadidos o incrementados',
      created_by: params.actor.fullName,
      created_by_id: String(params.actor.id),
      is_deleted: false,
    });
    const saved = await manager.save(CreditNote, dn);

    const dnLines = params.lines.map((l) => ({
      company_id: String(params.companyId),
      credit_note_id: saved.id,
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
      // FIX #2: factor resuelto del producto vigente — el mismo que se pasa al
      // DEDUCT (simetría con el RETURN si luego se anula/edita esta ND).
      packaging_value: l.packaging_value,
      variant_id: l.variant_id === null ? null : String(l.variant_id),
    }));
    await manager.insert(CreditNoteLine, dnLines);

    await adjustInventory(
      manager,
      params.companyId,
      params.lines.map((l) => ({
        item_id: l.item_id,
        quantity: l.quantity,
        packaging_value: l.packaging_value,
        combo_recipe: l.combo_recipe,
        ...variantOf(l.variant_id),
      })),
      'DEDUCT',
      {
        reason: 'SALE_EDIT_DEBIT',
        referenceType: 'credit_note',
        referenceId: Number(saved.id),
        referenceCode: saved.note_number,
        description: `ND por edición — ${saved.note_number}`,
        actorName: params.actor.fullName,
        actorUserId: params.actor.id,
        // `override_stock` (autorizado solo a owner/superadmin en el caller)
        // permite que la ND deje el stock negativo — paridad PlacePos editSale.
        overrideStock: params.overrideStock,
        // La venta editada pudo incluir productos COMPARTIDOS del principal:
        // la ND (re-descuento) debe pegar en el stock del dueño REAL.
        crossCompanyAccess: true,
      },
    );

    const debitTotal = preciseNumber(total, 2);
    if (debitTotal > 0 && params.movesMoney) {
      // El cliente paga la diferencia en el momento, así que el cobro SIEMPRE
      // se registra. Antes esto era `if (... && params.source)`: si el cliente
      // no mandaba cuenta destino, el dinero entraba al cajón y el sistema no
      // guardaba ni un registro — en la base había 16 notas débito y CERO
      // movimientos de caja por ellas.
      //
      // Sin cuenta explícita el destino es la caja de quien está facturando,
      // que es donde cae la plata en el mostrador. `applyCorrectionMovement`
      // resuelve la caja desde el actor autenticado (para `cash_register` el
      // `id` es vestigial), así que el default no necesita conocer ninguna.
      const source = params.source ?? { type: 'cash_register' as const, id: 0, name: 'Caja' };
      await this.applyCorrectionMovement(manager, {
        direction: 'DEBIT',
        amount: debitTotal,
        companyId: params.companyId,
        invoiceId: Number(params.sale.id),
        creditNoteId: Number(saved.id),
        noteNumber: saved.note_number,
        isFullVoid: false,
        actor: params.actor,
        source,
      });
      await this.recordDebitNotePayment(manager, {
        companyId: params.companyId,
        invoiceId: Number(params.sale.id),
        creditNoteId: Number(saved.id),
        amount: debitTotal,
        actor: params.actor,
        source,
      });
    }

    return { id: Number(saved.id), number: saved.note_number };
  }

  /**
   * Resincroniza el `SaleCredit` con el total consolidado tras la edición. La
   * diferencia la absorbe la DEUDA:
   *
   *   total_amount = consolidado
   *   paid_amount  = min(abonado, consolidado)   (el excedente se devolvió)
   *   balance      = total_amount − paid_amount
   *   status       = PENDING | PARTIALLY_PAID | PAID
   *
   * Sin esto el cliente seguiría debiendo el total viejo. La edición que
   * remueve toda la venta (FULL_VOID) no pasa por aquí: la venta queda anulada
   * y su crédito sale de la cartera por el JOIN a `sale_invoices.is_deleted`
   * (además `total_amount > 0` es un CHECK).
   */
  private async syncCreditToConsolidated(
    manager: EntityManager,
    credit: SaleCredit,
    companyId: number,
    saleId: number,
    paidAmount: number,
  ): Promise<void> {
    const consolidated = await getConsolidatedInvoice(manager, companyId, saleId);
    const totalBig = consolidated ? toBig(consolidated.total) : toBig(0);
    if (totalBig.lte(0)) {
      return;
    }
    const paidBig = toBig(paidAmount).gt(totalBig) ? totalBig : toBig(paidAmount);
    const total = preciseNumber(totalBig, 2);
    const paid = preciseNumber(paidBig, 2);
    const balance = preciseNumber(totalBig.minus(paidBig), 2);
    const status =
      balance <= 0
        ? SaleCreditStatus.PAID
        : paid <= 0
          ? SaleCreditStatus.PENDING
          : SaleCreditStatus.PARTIALLY_PAID;
    await manager.update(
      SaleCredit,
      { id: credit.id, company_id: String(companyId) },
      { total_amount: total, paid_amount: paid, balance, status },
    );
  }

  /**
   * Registra el reembolso (CREDIT) o cobro adicional (DEBIT) en la cuenta
   * destino. Espejo PlacePos:
   *
   *   - `cash_register` → CashRegisterLog (CREDIT_NOTE_FULL_VOID,
   *     CREDIT_NOTE_PARTIAL_VOID o DEBIT_NOTE) + UPDATE balance.
   *   - `bank` / `wallet` → FinancialMovement (INCOME para DEBIT, EXPENSE
   *     para CREDIT). El ownership multi-tenant lo verifica el
   *     `RecordFinancialMovementAction`.
   */
  private async applyCorrectionMovement(
    manager: EntityManager,
    params: {
      direction: 'CREDIT' | 'DEBIT';
      amount: number;
      companyId: number;
      invoiceId: number;
      creditNoteId: number;
      noteNumber: string;
      isFullVoid: boolean;
      actor: UpdateSaleActor;
      source: SaleCorrectionSourceDto;
    },
  ): Promise<void> {
    if (params.source.type === 'cash_register') {
      const type =
        params.direction === 'CREDIT'
          ? params.isFullVoid
            ? CashRegisterLogType.CREDIT_NOTE_FULL_VOID
            : CashRegisterLogType.CREDIT_NOTE_PARTIAL_VOID
          : CashRegisterLogType.DEBIT_NOTE;
      const direction = params.direction === 'CREDIT' ? 'OUT' : 'IN';

      // La caja es PERMANENTE por `(company_id, user_id)`: se resuelve desde el
      // actor autenticado, NO desde `source.id` (vestigial para cash_register —
      // PlacePos envía `id: 0` por ser una caja única). Espejo de
      // `reverseCashPayment` en `void-sale.action.ts`.
      const register = await getOrCreateCashRegisterForUser(
        manager,
        params.companyId,
        params.actor.id,
      );

      const currentBalance = toBig(register.balance);
      const newBalance =
        params.direction === 'CREDIT'
          ? currentBalance.minus(params.amount)
          : currentBalance.plus(params.amount);
      if (params.direction === 'CREDIT' && newBalance.lt(0)) {
        throw new UnprocessableEntityException({
          message:
            'El saldo de la caja no alcanza para reversar la nota crédito. Selecciona otra cuenta o reconcilia manualmente.',
          payload: {
            code: 'INSUFFICIENT_REGISTER_BALANCE',
            required: params.amount,
            available: Number(register.balance),
          },
        });
      }
      await manager.update(
        CashRegister,
        { id: register.id, company_id: String(params.companyId) },
        { balance: Number(newBalance.toFixed(2)) },
      );

      const log = manager.create(CashRegisterLog, {
        company_id: String(params.companyId),
        cash_register_id: register.id,
        type,
        direction,
        amount: params.amount,
        affects_balance: true,
        invoice_id: String(params.invoiceId),
        credit_note_id: String(params.creditNoteId),
        description: this.buildCorrectionDescription(params),
        created_by: params.actor.fullName,
        created_by_id: String(params.actor.id),
        is_credit_related: false,
      });
      await manager.save(CashRegisterLog, log);
      return;
    }

    // bank / wallet → FinancialMovement.
    // I-6: el caso DEBIT (cobro adicional por edición) debe usar
    // `SALE_PAYMENT` — el concept `SALE` es para la creación inicial de la
    // venta, no para cobros incrementales. CREDIT (reembolso por NC)
    // mantiene `CREDIT_NOTE_REFUND`.
    const movementType = params.direction === 'CREDIT' ? MovementType.EXPENSE : MovementType.INCOME;
    const concept =
      params.direction === 'CREDIT'
        ? MovementConcept.CREDIT_NOTE_REFUND
        : MovementConcept.SALE_PAYMENT;

    // `record()` SOLO inserta el movimiento: el saldo de la cuenta lo mueve el
    // caller (igual que el abono, el reverso de pago y la anulación). Antes
    // aquí solo se registraba el movimiento y el saldo del banco/billetera
    // nunca cambiaba (en producción: 3 negocios con saldo descuadrado).
    await this.applyAccountBalanceDelta(manager, {
      companyId: params.companyId,
      accountType: params.source.type === 'wallet' ? 'wallet' : 'bank',
      accountId: params.source.id,
      amount: params.amount,
      direction: params.direction,
    });

    await this.financialMovementsService.record(manager, {
      companyId: params.companyId,
      amount: params.amount,
      movement_type: movementType,
      concept,
      description: this.buildCorrectionDescription(params),
      source_type: params.direction === 'CREDIT' ? params.source.type : null,
      source_id: params.direction === 'CREDIT' ? params.source.id : null,
      destination_type: params.direction === 'DEBIT' ? params.source.type : null,
      destination_id: params.direction === 'DEBIT' ? params.source.id : null,
      reference_code: params.noteNumber,
      created_by: params.actor.fullName,
      created_by_id: params.actor.id,
    });
  }

  /**
   * Mueve el saldo de un banco/billetera por una corrección: CREDIT (NC) resta
   * y exige fondos; DEBIT (ND) suma. Lock pesimista; 422 si la cuenta no es
   * del negocio o no alcanza (todo el edit hace rollback).
   */
  private async applyAccountBalanceDelta(
    manager: EntityManager,
    params: {
      companyId: number;
      accountType: 'bank' | 'wallet';
      accountId: number;
      amount: number;
      direction: 'CREDIT' | 'DEBIT';
    },
  ): Promise<void> {
    const where = { id: String(params.accountId), company_id: String(params.companyId) };
    const account =
      params.accountType === 'bank'
        ? await manager.findOne(Bank, { where, lock: { mode: 'pessimistic_write' } })
        : await manager.findOne(Wallet, { where, lock: { mode: 'pessimistic_write' } });
    if (!account) {
      throw new UnprocessableEntityException({
        message: 'La cuenta seleccionada no existe en este negocio.',
        payload: { code: 'ACCOUNT_NOT_FOUND' },
      });
    }
    const current = toBig(account.balance);
    const next =
      params.direction === 'CREDIT' ? current.minus(params.amount) : current.plus(params.amount);
    if (next.lt(0)) {
      throw new UnprocessableEntityException({
        message:
          'El saldo de la cuenta no alcanza para reversar la nota crédito. Selecciona otra cuenta.',
        payload: {
          code: 'INSUFFICIENT_BALANCE',
          required: params.amount,
          available: preciseNumber(current, 2),
        },
      });
    }
    const balance = preciseNumber(next, 2);
    if (params.accountType === 'bank') {
      await manager.update(Bank, where, { balance });
    } else {
      await manager.update(Wallet, where, { balance });
    }
  }

  /**
   * Registra el cobro de la nota débito como un PAGO de la venta.
   *
   * El movimiento de caja por sí solo deja el dinero en el cajón pero no en la
   * venta: la factura seguiría figurando cobrada por su total viejo (27.000
   * cuando vale 53.946), la ganancia saldría diluida y la Meta del mes —que se
   * calcula sobre lo COBRADO— se quedaría corta con plata que ya entró.
   *
   * Queda enlazado a la nota (`credit_note_id`) para que los informes puedan
   * mostrarlo como "corrección por nota débito" y no como un cobro más.
   *
   * El método sigue a la cuenta destino: a la caja entra efectivo; a un banco o
   * una billetera, transferencia.
   */
  private async recordDebitNotePayment(
    manager: EntityManager,
    params: {
      companyId: number;
      invoiceId: number;
      creditNoteId: number;
      amount: number;
      actor: UpdateSaleActor;
      source: SaleCorrectionSourceDto;
    },
  ): Promise<void> {
    const isCash = params.source.type === 'cash_register';
    const payment = manager.create(SalePayment, {
      company_id: String(params.companyId),
      sale_invoice_id: String(params.invoiceId),
      credit_note_id: String(params.creditNoteId),
      payment_method: isCash ? SalePaymentMethod.CASH : SalePaymentMethod.TRANSFER,
      amount: params.amount,
      // Sin vuelto: el cliente paga la diferencia exacta de la nota.
      change_amount: 0,
      account_type: params.source.type,
      // Para la caja el id es vestigial (siempre 0): la caja real se resuelve
      // desde el actor, igual que en el movimiento.
      account_id: String(params.source.id),
      bank_id: params.source.type === 'bank' ? String(params.source.id) : null,
      bank_name: params.source.type === 'bank' ? params.source.name : null,
      created_by: params.actor.fullName,
      created_by_id: String(params.actor.id),
    });
    await manager.save(SalePayment, payment);
  }

  private buildCorrectionDescription(params: {
    direction: 'CREDIT' | 'DEBIT';
    noteNumber: string;
    invoiceId: number;
  }): string {
    if (params.direction === 'CREDIT') {
      return `Reembolso por edición de venta — Nota crédito ${params.noteNumber} (venta #${params.invoiceId})`;
    }
    return `Cobro adicional por edición de venta — Nota débito ${params.noteNumber} (venta #${params.invoiceId})`;
  }
}

function sumDiffTotals(lines: PlacePosLineDifference[]): Big {
  return lines.reduce((acc, l) => acc.plus(toBig(l.total)), toBig(0));
}

/**
 * Reembolso de una NC sobre una venta A CRÉDITO: la NC baja primero la deuda
 * y solo devuelve lo abonado que exceda el nuevo total, sin pasar del valor de
 * la propia NC.
 *
 *   reembolso = min(total NC, max(0, abonado − nuevo total))
 */
export function computeCreditSaleRefund(
  paidAmount: number,
  newConsolidatedTotal: Big,
  creditNoteTotal: Big,
): number {
  const newTotal = newConsolidatedTotal.lt(0) ? toBig(0) : newConsolidatedTotal;
  const excess = toBig(paidAmount).minus(newTotal);
  if (excess.lte(0)) {
    return 0;
  }
  return preciseNumber(excess.gt(creditNoteTotal) ? creditNoteTotal : excess, 2);
}

/**
 * Calcula el delta entre las líneas vivas consolidadas y las del payload de
 * edición.
 *
 * --------------------------------------------------------------------------
 * Identidad de línea = (producto, precio unitario)
 * --------------------------------------------------------------------------
 *
 * Es la MISMA clave con la que `buildConsolidatedLines` arma el consolidado
 * (`lineKey`). Antes el delta comparaba solo por `item_id` con un `Map.set`:
 * cuando un producto tenía DOS líneas vivas a precios distintos (p. ej. 10 a
 * 15.700 y 10 a 16.600), la segunda pisaba a la primera, el backend "veía"
 * 10 unidades contra 20 en el carrito y emitía una ND por 10 que YA estaban
 * facturadas. Cada guardado repetía la duplicación (VTA-1054, PLASTICOS
 * RICHARD: tres ND fantasma por 2.532.300). Con la clave compartida:
 *
 *   - Cada línea viva se compara contra la línea del carrito con su mismo
 *     producto y precio; nada se pierde ni se cuenta dos veces.
 *   - Cambiar el PRECIO de una línea = NC por la línea vieja + ND por la
 *     nueva, que es exactamente lo que el usuario ve en el carrito (antes el
 *     cambio de precio de las unidades existentes se ignoraba en silencio).
 *
 * INVARIANTE: tras aplicar las notas, el consolidado (agrupado por producto y
 * precio) queda IGUAL al carrito enviado.
 *
 * El `total` de una reducción/incremento es `price * qty_diff`; el de una
 * línea eliminada es el `total` vivo exacto (sin IVA — paridad PlacePos).
 */
export function calculatePlacePosLineDifferences(
  consolidated: ConsolidatedLine[],
  payload: UpdateSaleLineDto[],
): { removedOrReduced: PlacePosLineDifference[]; addedOrIncreased: PlacePosLineDifference[] } {
  // El consolidado ya llega único por clave; si por algún motivo trajera dos
  // líneas con la misma clave se ACUMULAN (nunca se pisan).
  const currentMap = new Map<string, ConsolidatedLine>();
  for (const line of consolidated) {
    const key = lineKey(Number(line.item_id), Number(line.price), line.variant_id ?? null);
    const existing = currentMap.get(key);
    if (existing) {
      currentMap.set(key, {
        ...existing,
        quantity: preciseNumber(toBig(existing.quantity).plus(toBig(line.quantity)), 4),
        total: preciseNumber(toBig(existing.total).plus(toBig(line.total)), 2),
      });
    } else {
      currentMap.set(key, line);
    }
  }

  // Dos líneas del carrito con el mismo producto Y precio son la misma línea.
  const newMap = new Map<string, { line: UpdateSaleLineDto; quantity: Big; total: Big }>();
  for (const line of payload) {
    const key = lineKey(Number(line.item_id), Number(line.price), line.variant_id ?? null);
    const existing = newMap.get(key);
    if (existing) {
      existing.quantity = existing.quantity.plus(toBig(line.quantity));
      existing.total = existing.total.plus(toBig(line.total));
    } else {
      newMap.set(key, {
        line,
        quantity: toBig(line.quantity),
        total: toBig(line.total),
      });
    }
  }

  const removedOrReduced: PlacePosLineDifference[] = [];
  const addedOrIncreased: PlacePosLineDifference[] = [];

  for (const [key, currentLine] of currentMap) {
    const newEntry = newMap.get(key);
    if (!newEntry) {
      removedOrReduced.push({
        type: 'removed',
        item_id: Number(currentLine.item_id),
        name: currentLine.name,
        cost: Number(currentLine.cost),
        price: Number(currentLine.price),
        quantity: Number(currentLine.quantity),
        total: Number(currentLine.total),
        // FIX #2: factor con que se descontó esta línea viva (null = legacy).
        packaging_value: currentLine.packaging_value ?? null,
        // FIX #3: y la receta con que se expandió (null = legacy / no combo).
        combo_recipe: currentLine.combo_recipe ?? null,
        variant_id: currentLine.variant_id ?? null,
      });
      continue;
    }
    const currentQty = toBig(currentLine.quantity);
    if (newEntry.quantity.lt(currentQty)) {
      const diffQty = currentQty.minus(newEntry.quantity);
      removedOrReduced.push({
        type: 'reduced',
        item_id: Number(currentLine.item_id),
        name: currentLine.name,
        cost: Number(currentLine.cost),
        price: Number(currentLine.price),
        quantity: preciseNumber(diffQty, 4),
        total: preciseNumber(toBig(currentLine.price).times(diffQty), 2),
        // FIX #2: factor con que se descontó esta línea viva (null = legacy).
        packaging_value: currentLine.packaging_value ?? null,
        // FIX #3: y la receta con que se expandió (null = legacy / no combo).
        combo_recipe: currentLine.combo_recipe ?? null,
        variant_id: currentLine.variant_id ?? null,
      });
    }
  }

  for (const [key, newEntry] of newMap) {
    const itemId = Number(newEntry.line.item_id);
    const currentLine = currentMap.get(key);
    if (!currentLine) {
      addedOrIncreased.push({
        type: 'added',
        item_id: itemId,
        name: newEntry.line.name,
        cost: newEntry.line.cost,
        price: newEntry.line.price,
        quantity: preciseNumber(newEntry.quantity, 4),
        total: preciseNumber(newEntry.total, 2),
        // FIX #2 / #3: se resuelven del producto vigente en `editSaleFlow`
        // (helpers) antes de emitir la ND. Placeholder null aquí.
        packaging_value: null,
        combo_recipe: null,
        variant_id: normalizeVariantId(newEntry.line.variant_id),
      });
      continue;
    }
    const currentQty = toBig(currentLine.quantity);
    if (newEntry.quantity.gt(currentQty)) {
      const diffQty = newEntry.quantity.minus(currentQty);
      addedOrIncreased.push({
        type: 'increased',
        item_id: itemId,
        name: newEntry.line.name,
        cost: newEntry.line.cost,
        price: newEntry.line.price,
        quantity: preciseNumber(diffQty, 4),
        total: preciseNumber(toBig(newEntry.line.price).times(diffQty), 2),
        // FIX #2 / #3: se resuelven del producto vigente en `editSaleFlow`
        // (helpers) antes de emitir la ND. Placeholder null aquí.
        packaging_value: null,
        combo_recipe: null,
        variant_id: normalizeVariantId(newEntry.line.variant_id),
      });
    }
  }

  return { removedOrReduced, addedOrIncreased };
}

function normalizeVariantId(value: number | null | undefined): number | null {
  return toVariantId(value);
}

/**
 * Shape parcial listo para `manager.insert(SaleInvoiceLine, ...)`. Espeja
 * las columnas no-default obligatorias de `sale_invoice_lines`.
 */
interface SaleInvoiceLineInsertRow {
  company_id: string;
  sale_invoice_id: string;
  product_id: string;
  packaging_id: string | null;
  product_price_id: string | null;
  description: string;
  note: string | null;
  quantity: number;
  unit_price: number;
  unit_cost: number;
  subtotal: number;
  iva_percentage: number;
  iva_amount: number;
  total: number;
  profit: number;
  margin: number;
  packaging_value: number | null;
  combo_recipe: ComboRecipeSnapshot | null;
  variant_id: string | null;
}

/**
 * Mapea una línea del payload PlacePos al row listo para INSERT en
 * `sale_invoice_lines`. Los campos cloud-only (`packaging_id`,
 * `product_price_id`, IVA) quedan en su valor neutro — el modo
 * servidor/cliente no maneja esos conceptos en ventas.
 */
function mapPayloadLineToRow(
  line: UpdateSaleLineDto,
  saleInvoiceId: string,
  companyId: number,
  packagingValue: number | null,
  comboRecipe: ComboRecipeSnapshot | null,
  variantId: number | null = null,
): SaleInvoiceLineInsertRow {
  return {
    company_id: String(companyId),
    sale_invoice_id: saleInvoiceId,
    product_id: String(line.item_id),
    packaging_id: null,
    product_price_id: null,
    description: line.name,
    note: line.note ?? null,
    quantity: line.quantity,
    unit_price: line.price,
    unit_cost: line.cost,
    subtotal: line.total,
    iva_percentage: 0,
    iva_amount: 0,
    total: line.total,
    profit: line.profit,
    margin: line.margin,
    // FIX #2: snapshot del factor de empaque vigente (null si el producto no se
    // resolvió en la company — el motor cae a su fallback al cobrar).
    packaging_value: packagingValue,
    // FIX #3: snapshot de la receta vigente (null si la línea no vende un combo).
    combo_recipe: comboRecipe,
    // VARIANTES: variante validada (null = sin variante).
    variant_id: variantId === null ? null : String(variantId),
  };
}

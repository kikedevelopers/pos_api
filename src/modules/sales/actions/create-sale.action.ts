import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Big from 'big.js';
import { DataSource, In, type EntityManager } from 'typeorm';

import { toBig } from '@/common/utils/precision';
import { Customer } from '@/modules/customers/entities/customer.entity';
import { FinancialMovementsService } from '@/modules/financial-movements/financial-movements.service';
import { Product } from '@/modules/products/entities/product.entity';
import { resolveAccessibleProducts } from '@/modules/products/internal/accessible-products.helper';
import type { ComboRecipeSnapshot } from '@/modules/products/internal/adjust-inventory.helper';
import { resolveComboRecipes } from '@/modules/products/internal/resolve-combo-recipe.helper';
import { resolveLineVariants } from '@/modules/products/internal/product-variants.helper';
import { resolvePackagingValues } from '@/modules/products/internal/resolve-packaging-value.helper';
import { AssignTurnNumberAction } from '@/modules/app-settings/actions/assign-turn-number.action';
import { IncrementTicketNumberAction } from '@/modules/ticket-settings/actions/increment-ticket-number.action';
import { TicketSettingType } from '@/modules/ticket-settings/entities/ticket-setting.entity';

import type {
  CreateSaleDto,
  CreateSaleLineDto,
  CreateSalePaymentInlineDto,
} from '../dto/create-sale.dto';
import { SaleCredit, SaleCreditStatus } from '../entities/sale-credit.entity';
import { SaleInvoiceLine } from '../entities/sale-invoice-line.entity';
import { SaleInvoice, TicketType } from '../entities/sale-invoice.entity';
import { SaleStatusEventType } from '../entities/sale-status-history.entity';
import { applySalePayment, type SalePaymentActor } from '../internal/apply-sale-payment';
import { recordSaleStatus } from '../internal/record-sale-status.helper';
import { assertSellableProducts } from '../internal/sellable-products.guard';
import { translateSaleConstraintError } from '../internal/constraint-errors';
import { findSaleCredit, findSaleLines, findSalePayments } from '../internal/sale-lookups';
import {
  resolveAndOccupyOrderTable,
  type OrderTableResult,
} from '../internal/resolve-order-table.helper';
import type { SaleAggregate } from './find-sale.action';

/**
 * Snapshot del actor (User u Employee) que crea la venta.
 */
export interface SaleCreator {
  id: number;
  fullName: string;
}

/**
 * Crea una venta atómicamente. Espejo de `POST /sales` de PlacePos
 * (`sales.routes.ts → createOrder`).
 *
 * --------------------------------------------------------------------------
 * Contrato del payload
 * --------------------------------------------------------------------------
 *
 * El cliente PlacePos envía exactamente `SaleInvoicePayload`:
 *
 *   items: [{ item_id, name, cost, price, quantity, total, profit, margin,
 *             price_mode, price_position }]
 *   total, cost, profit, margin       (pre-calculados con Big.js en el cliente)
 *   customer_id?, customer_name?      (mostrador → null/omit)
 *   ticket_type?                       (siempre ORDER al crear)
 *
 * El service confía en los totales del cliente — paridad estricta con
 * `saleOperations.createOrder` del modo servidor/cliente. La extensión cloud
 * son las validaciones multi-tenant antes del INSERT.
 *
 * --------------------------------------------------------------------------
 * Pasos atómicos (UNA transacción)
 * --------------------------------------------------------------------------
 *
 *   1. (Opcional) Validar `customer_id` pertenece a la company (no archivado).
 *      Lock pessimistic_write sobre el customer si va a quedar saldo.
 *
 *   2. Validar TODOS los `item_id` de las líneas pertenecen a la company,
 *      son vendibles (SIMPLE o COMBO) y NO están archivados.
 *
 *   3. Generar `ticket_number` con `IncrementTicketNumberAction` para
 *      ticket_type ORDER (paridad PlacePos).
 *
 *   4. INSERT `SaleInvoice` con los totales del payload + multi-tenancy.
 *
 *   5. INSERT batch de `SaleInvoiceLine` mapeando los items del payload a la
 *      entidad cloud (campos pre-existentes IVA/packaging/product_price se
 *      persisten con valores neutros: el local no maneja esos conceptos).
 *
 *   6. Si el DTO trae `payments[]` (el cliente PlacePos no los envía al crear
 *      ORDER, pero el endpoint los soporta para futuro), procesar cada uno
 *      con `applySalePayment` (idempotente por uuid). Si Σ payments < total
 *      y hay customer_id, INSERT `SaleCredit` y decrementar
 *      `Customer.balance`. Si Σ payments > total → 422.
 *
 * Cualquier paso falla → rollback total.
 */
@Injectable()
export class CreateSaleAction {
  private readonly logger = new Logger(CreateSaleAction.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly incrementTicketNumberAction: IncrementTicketNumberAction,
    private readonly financialMovementsService: FinancialMovementsService,
    private readonly assignTurnNumberAction: AssignTurnNumberAction,
  ) {}

  async execute(
    dto: CreateSaleDto,
    companyId: number,
    createdBy: SaleCreator,
  ): Promise<SaleAggregate> {
    const operationId = dto.client_operation_id?.trim() || null;

    // Fast-path idempotente: si la company ya registró una venta con esta llave,
    // devolvemos esa misma venta sin crear otra (doble-click / reintento de red).
    if (operationId) {
      const existing = await this.findByClientOperationId(companyId, operationId);
      if (existing) {
        return existing;
      }
    }

    try {
      return await this.dataSource.transaction<SaleAggregate>((manager) =>
        this.runInTransaction(manager, dto, companyId, createdBy),
      );
    } catch (error) {
      // Carrera real: dos requests con la MISMA llave llegaron casi a la vez; el
      // índice único parcial dejó pasar solo una. El perdedor recupera la venta
      // ganadora en vez de propagar el error → nunca se crean dos facturas.
      if (operationId && this.isClientOperationConflict(error)) {
        const existing = await this.findByClientOperationId(companyId, operationId);
        if (existing) {
          return existing;
        }
      }
      throw error;
    }
  }

  /**
   * Mismo registro que `execute`, pero dentro de una transacción AJENA. Lo usa
   * Place (asistente IA) para que el pedido y la marca "operación confirmada"
   * hagan commit juntos: o quedan los dos, o ninguno. Es la única vía de
   * creación de ventas — no hay una segunda copia de esta lógica.
   *
   * No aplica el fast-path idempotente ni recupera la carrera por
   * `client_operation_id`: eso es del caller (`execute` lo hace; Place lo
   * garantiza con su pendiente bloqueada).
   */
  async runInTransaction(
    manager: EntityManager,
    dto: CreateSaleDto,
    companyId: number,
    createdBy: SaleCreator,
  ): Promise<SaleAggregate> {
    const operationId = dto.client_operation_id?.trim() || null;

    // 1. Customer (opcional). Si viene, validar + lock.
    let customer: Customer | null = null;
    if (typeof dto.customer_id === 'number' && dto.customer_id > 0) {
      customer = await manager.findOne(Customer, {
        where: {
          id: String(dto.customer_id),
          company_id: String(companyId),
          is_archived: false,
        },
        lock: { mode: 'pessimistic_write' },
      });
      if (!customer) {
        throw new UnprocessableEntityException('Cliente no encontrado o archivado');
      }
    }

    // 1b. Mesa (opcional, modo restaurante — botón "Enviar a"). Valida la
    // mesa y la OCUPA dentro de esta misma transacción, con lock para que
    // dos pedidos concurrentes no tomen la misma mesa.
    let orderTable: OrderTableResult | null = null;
    if (typeof dto.table_id === 'number' && dto.table_id > 0) {
      orderTable = await resolveAndOccupyOrderTable(
        manager,
        companyId,
        dto.table_id,
        typeof dto.salon_id === 'number' && dto.salon_id > 0 ? dto.salon_id : null,
      );
    }

    // 2. Productos: validar que cada item_id sea ACCESIBLE para la company
    // activa (propio O compartido por el principal — FASE 2) y sea vendible
    // (SIMPLE o COMBO) y no archivado. Cross-tenant guard crítico: un producto
    // NO accesible (de otra company sin share) NO aparece en el set → se
    // rechaza igual que antes.
    const productIdNums = Array.from(new Set(dto.items.map((l) => Number(l.item_id))));
    const accessible = await resolveAccessibleProducts(manager, companyId, productIdNums);
    if (accessible.size !== productIdNums.length) {
      throw new BadRequestException('Uno o más productos no existen');
    }
    // Validar product_type/is_archived consultando por id (sin filtro de
    // company: los ids ya pasaron el gate de accesibilidad).
    const products = await manager.find(Product, {
      where: { id: In(productIdNums.map(String)) },
    });
    assertSellableProducts(products);

    // 3. Folio ORDER per-company (atómico).
    const ticket = await this.incrementTicketNumberAction.execute(
      manager,
      companyId,
      TicketSettingType.ORDER,
    );

    // 3b. TURNO de pedido (modo restaurante). `null` si la feature está
    // apagada. Atómico y cíclico (reinicia en 1 al superar `turnos_max`);
    // participa de esta transacción → si el pedido falla, el turno no se
    // quema. Se imprime en un 2º ticket y queda fijo en el pedido.
    const turnNumber = await this.assignTurnNumberAction.execute(manager, companyId);

    // 4. INSERT SaleInvoice con los totales del payload. El cliente PlacePos
    // los pre-calcula con Big.js; el service los persiste tal cual (paridad
    // con `saleOperations.createOrder`). `subtotal = total` y `tax_total = 0`
    // porque el modo servidor/cliente no maneja IVA en ventas.
    // Contabilidad de caja: `sold_at` marca el instante en que la factura se
    // realizó/cobró (cuándo entra el dinero). Aquí SIEMPRE se crea ORDER
    // (paridad PlacePos: la conversión a SALE ocurre al cobrar vía
    // `POST /payments`, donde `ProcessPaymentAction` fija `sold_at = now()`).
    // Si este action creara una venta DIRECTA (ticket_type SALE), `sold_at`
    // nacería = `created_at`; para un ORDER queda NULL (no entra a los
    // reportes de ventas, que filtran ticket_type = 'SALE').
    const ticketType = TicketType.ORDER as TicketType;
    const saleEntity = manager.create(SaleInvoice, {
      company_id: String(companyId),
      ticket_type: ticketType,
      sold_at: ticketType === TicketType.SALE ? new Date() : null,
      ticket_number: ticket.formatted,
      sale_number: null,
      customer_id: customer ? customer.id : null,
      // Snapshot del nombre tal como llegó del cliente (paridad con
      // `saleOperations.createOrder`: persiste payload.customer_name ?? null
      // sin tocar el customer.name del BD).
      customer_name: dto.customer_name ?? null,
      table_id: orderTable?.tableId ?? null,
      salon_id: orderTable?.salonId ?? null,
      table_name: orderTable?.tableName ?? null,
      salon_name: orderTable?.salonName ?? null,
      turn_number: turnNumber,
      subtotal: dto.total,
      tax_total: 0,
      total: dto.total,
      cost: dto.cost,
      profit: dto.profit,
      margin: dto.margin,
      notes: dto.notes?.trim() || null,
      client_operation_id: operationId,
      created_by: createdBy.fullName,
      created_by_id: String(createdBy.id),
      is_deleted: false,
    });

    let savedSale: SaleInvoice;
    try {
      savedSale = await manager.save(SaleInvoice, saleEntity);
    } catch (error) {
      translateSaleConstraintError(error);
      throw error;
    }

    // HISTORIAL: primer evento de la línea de tiempo — pedido/venta creado.
    await recordSaleStatus(manager, {
      companyId,
      saleInvoiceId: Number(savedSale.id),
      eventType: SaleStatusEventType.CREATED,
      createdBy: createdBy.fullName,
    });

    // 5. Mapear y persistir las líneas. Los campos cloud-only sin equivalente
    // en el payload local quedan en su default neutro: `subtotal = total`,
    // `iva_percentage = 0`, `iva_amount = 0`, `packaging_id = null`,
    // `product_price_id = null`. La columna `description` recibe el `name`
    // (snapshot del producto).
    // FIX #2: snapshot del factor de empaque por línea. `packaging_value`
    // congela `packagings.value` vigente (resuelto dentro de la TX). Modo
    // cross-company (set accesible = propios + compartidos por el principal)
    // porque el DEDUCT al cobrar también lo usa → el catálogo compartido
    // también queda con su factor congelado. `packaging_id` se puebla desde
    // el producto para traza.
    const packagingValueByItem = await resolvePackagingValues(
      manager,
      companyId,
      productIdNums,
      true,
    );
    const packagingIdByItem = new Map<number, string | null>(
      products.map((p) => [Number(p.id), p.packaging_id !== null ? String(p.packaging_id) : null]),
    );
    // FIX #3: snapshot de la receta por línea, en el mismo momento y con el
    // mismo criterio cross-company que el empaque. Solo los COMBO entran al
    // mapa; el resto persiste `combo_recipe = null`.
    // Reusa el set accesible del paso 2 en vez de recalcularlo: el
    // predicado de accesibilidad es caro y esta es la ruta más caliente.
    const comboRecipeByItem = await resolveComboRecipes(
      manager,
      companyId,
      productIdNums,
      true,
      accessible,
    );
    // VARIANTES: variante validada de cada línea (null si no trae, o si el
    // negocio dueño del stock las tiene apagadas). Sin variantes en el payload
    // no hace ni una consulta.
    const variantByLine = await resolveLineVariants(manager, companyId, dto.items);
    const lineRows = dto.items.map((item, index) =>
      mapItemToLineRow(item, savedSale.id, companyId, {
        packagingId: packagingIdByItem.get(Number(item.item_id)) ?? null,
        packagingValue: packagingValueByItem.get(Number(item.item_id)) ?? null,
        comboRecipe: comboRecipeByItem.get(Number(item.item_id)) ?? null,
        variantId: variantByLine[index],
      }),
    );
    await manager.insert(SaleInvoiceLine, lineRows);

    // 6. Pagos inline (opcional — PlacePos no los envía al crear ORDER).
    const paymentsInput: CreateSalePaymentInlineDto[] = dto.payments ?? [];
    let paidSum: Big = toBig(0);
    const ticketReference = ticket.formatted;
    const actor: SalePaymentActor = { id: createdBy.id, fullName: createdBy.fullName };
    for (const p of paymentsInput) {
      const result = await applySalePayment(manager, this.financialMovementsService, {
        saleId: Number(savedSale.id),
        companyId,
        ticketReference,
        customerId: dto.customer_id ?? null,
        account_type: p.account_type,
        account_id: p.account_id,
        amount: p.amount,
        change_amount: p.change_amount,
        uuid: p.uuid ?? null,
        actor,
      });
      if (!result.idempotent) {
        paidSum = paidSum.plus(toBig(p.amount));
      } else {
        paidSum = paidSum.plus(toBig(result.payment.amount));
      }
    }

    const totalBig = toBig(dto.total);
    if (paidSum.gt(totalBig)) {
      throw new UnprocessableEntityException(
        `La suma de pagos excede el total de la venta (${totalBig.toFixed(2)})`,
      );
    }

    const balanceBig = totalBig.minus(paidSum);
    if (balanceBig.gt(0) && paymentsInput.length > 0) {
      // Solo creamos SaleCredit si se aplicaron pagos parciales. Si no
      // vinieron pagos (caso PlacePos al crear ORDER), la venta queda sin
      // crédito — el saldo se gestiona al cobrar vía POST /payments.
      if (!customer) {
        throw new UnprocessableEntityException(
          'No se puede dejar saldo pendiente en una venta sin cliente identificado',
        );
      }
      await this.createSaleCredit(
        manager,
        savedSale,
        customer,
        dto.total,
        Number(paidSum.toFixed(2)),
        Number(balanceBig.toFixed(2)),
        dto.due_date,
        companyId,
      );
    }

    this.logger.log({
      event: 'sale.created',
      companyId,
      saleId: Number(savedSale.id),
      ticketNumber: ticket.formatted,
      customerId: customer ? Number(customer.id) : null,
      total: dto.total,
      paid: Number(paidSum.toFixed(2)),
      balance: Number(balanceBig.toFixed(2)),
      actorId: createdBy.id,
    });

    return this.loadAggregate(manager, Number(savedSale.id), companyId);
  }

  /**
   * Carga la venta existente (aggregate) por su `client_operation_id` dentro de
   * la company. null si no existe. Transacción de solo lectura.
   */
  private async findByClientOperationId(
    companyId: number,
    operationId: string,
  ): Promise<SaleAggregate | null> {
    const existing = await this.dataSource.getRepository(SaleInvoice).findOne({
      where: { company_id: String(companyId), client_operation_id: operationId },
      select: { id: true },
    });
    if (!existing) {
      return null;
    }
    return this.dataSource.transaction((manager) =>
      this.loadAggregate(manager, Number(existing.id), companyId),
    );
  }

  /**
   * True si el error es la violación del índice único parcial de idempotencia
   * (`uq_sale_invoices_client_operation`) — i.e. una carrera con la misma llave.
   */
  private isClientOperationConflict(error: unknown): boolean {
    const e = error as {
      code?: string;
      constraint?: string;
      driverError?: { code?: string; constraint?: string };
    };
    const code = e?.driverError?.code ?? e?.code;
    const constraint = e?.driverError?.constraint ?? e?.constraint;
    return code === '23505' && constraint === 'uq_sale_invoices_client_operation';
  }

  /**
   * INSERT del SaleCredit + actualización de Customer.balance (signed).
   *
   * Convención PlacePos: `Customer.balance` SIGNED.
   *   - balance > 0 → la company le debe al cliente.
   *   - balance < 0 → el cliente debe a la company.
   *
   * Al crear una venta a crédito, RESTAMOS el balance del customer por el
   * monto pendiente (negativo más => cliente debe más).
   */
  private async createSaleCredit(
    manager: EntityManager,
    sale: SaleInvoice,
    customer: Customer,
    total: number,
    paidAmount: number,
    balance: number,
    dueDate: string | undefined,
    companyId: number,
  ): Promise<void> {
    const status = paidAmount > 0 ? SaleCreditStatus.PARTIALLY_PAID : SaleCreditStatus.PENDING;
    const credit = manager.create(SaleCredit, {
      company_id: String(companyId),
      sale_invoice_id: sale.id,
      customer_id: customer.id,
      total_amount: total,
      paid_amount: paidAmount,
      balance,
      due_date: dueDate ? new Date(dueDate) : null,
      status,
    });
    try {
      await manager.save(SaleCredit, credit);
    } catch (error) {
      translateSaleConstraintError(error);
      throw error;
    }

    // HISTORIAL: se abrió un crédito por el saldo pendiente de la venta.
    await recordSaleStatus(manager, {
      companyId,
      saleInvoiceId: Number(sale.id),
      eventType: SaleStatusEventType.CREDIT_OPENED,
      amount: total,
      createdBy: sale.created_by,
    });

    await manager.decrement(
      Customer,
      { id: customer.id, company_id: String(companyId) },
      'balance',
      balance,
    );
  }

  private async loadAggregate(
    manager: EntityManager,
    saleId: number,
    companyId: number,
  ): Promise<SaleAggregate> {
    const sale = await manager.findOne(SaleInvoice, {
      where: { id: String(saleId), company_id: String(companyId) },
    });
    if (!sale) {
      throw new NotFoundException('Venta no encontrada');
    }
    const lines = await findSaleLines(manager, saleId, companyId);
    const payments = await findSalePayments(manager, saleId, companyId);
    const credit = await findSaleCredit(manager, saleId, companyId);
    // Una venta recién creada nunca tiene NC/ND, pero el shape del aggregate
    // las exige para mantener el contrato del DTO uniforme.
    //
    // Los campos del sistema de puntos (`pointsEnabled`/`customerPoints`) solo
    // alimentan el DETALLE de venta del TicketViewer (`GET /sales/:id` →
    // `toSaleResponseDto`). La respuesta de creación (`toCreateSaleResponseDto`)
    // solo usa `invoice_id`/`ticket_number`, así que aquí van en su valor neutro
    // y NO disparamos lectura de config ni del cliente. La acción que lee el
    // detalle (`FindSaleAction`) sí los resuelve.
    return {
      sale,
      lines,
      payments,
      credit,
      creditNotes: [],
      pointsEnabled: false,
      customerPoints: null,
      // Mismo motivo que los puntos: la respuesta de creación no los serializa
      // y el detalle los resuelve leyendo la ficha del cliente. Neutros aquí
      // para no gastar una consulta que nadie va a mirar.
      customerAddress: null,
      customerPhone: null,
      customerDocNumber: null,
      // La respuesta de creación (`toCreateSaleResponseDto`) no serializa el
      // historial; el detalle (`GET /sales/:id`) lo recarga desde BD. Neutro aquí.
      statusHistory: [],
    };
  }
}

/**
 * Mapea un item del payload PlacePos a la fila lista para INSERT en
 * `sale_invoice_lines`. Los campos cloud-only sin equivalente en el shape
 * local (`packaging_id`, `product_price_id`, `iva_percentage`, `iva_amount`)
 * quedan en su valor neutro — el modo servidor/cliente no maneja esos
 * conceptos en ventas.
 */
function mapItemToLineRow(
  item: CreateSaleLineDto,
  saleInvoiceId: string,
  companyId: number,
  pkg: {
    packagingId: string | null;
    packagingValue: number | null;
    comboRecipe: ComboRecipeSnapshot | null;
    variantId: number | null;
  },
) {
  const unitCost = item.cost;
  const lineTotal = item.total;
  return {
    company_id: String(companyId),
    sale_invoice_id: saleInvoiceId,
    product_id: String(item.item_id),
    packaging_id: pkg.packagingId,
    product_price_id: null as string | null,
    description: item.name,
    note: item.note ?? null,
    quantity: item.quantity,
    unit_price: item.price,
    unit_cost: unitCost,
    subtotal: lineTotal,
    iva_percentage: 0,
    iva_amount: 0,
    total: lineTotal,
    profit: item.profit,
    margin: item.margin,
    packaging_value: pkg.packagingValue,
    combo_recipe: pkg.comboRecipe,
    variant_id: pkg.variantId === null ? null : String(pkg.variantId),
  };
}

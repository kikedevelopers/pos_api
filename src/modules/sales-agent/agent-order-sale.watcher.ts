import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type {
  DataSource,
  EntitySubscriberInterface,
  InsertEvent,
  QueryRunner,
  TransactionCommitEvent,
  TransactionRollbackEvent,
} from 'typeorm';

import { SaleStatusHistory } from '@/modules/sales/entities/sale-status-history.entity';

import { SalesAgentOrdersService } from './sales-agent-orders.service';

/** Eventos del ticket que pueden mover un pedido de columna en el tablero. */
export const BOARD_TICKET_EVENTS: ReadonlySet<string> = new Set([
  'COLLECTED',
  'CREDIT_OPENED',
  'PAID',
  'VOIDED',
  'ORDER_EDITED',
  'CUSTOMER_CHANGED',
]);

/**
 * Eventos que dan por atendida la solicitud del cliente ("cámbiame…"): el
 * ticket se editó o se cobró DESPUÉS de que la pidiera.
 */
export const REQUEST_RESOLVING_EVENTS: ReadonlySet<string> = new Set([
  'ORDER_EDITED',
  'COLLECTED',
  'CREDIT_OPENED',
  'PAID',
]);

interface PendingTickets {
  /** companyId → ids de tickets afectados. */
  refresh: Map<number, Set<number>>;
  /** companyId → ids de tickets que además resuelven la solicitud. */
  resolve: Map<number, Set<number>>;
}

const emptyPending = (): PendingTickets => ({ refresh: new Map(), resolve: new Map() });

const addTo = (map: Map<number, Set<number>>, companyId: number, ticketId: number): void => {
  const set = map.get(companyId) ?? new Set<number>();
  set.add(ticketId);
  map.set(companyId, set);
};

/**
 * Tablero de pedidos del agente EN TIEMPO REAL desde el POS: cada evento de un
 * ticket (`sale_status_history`: cobro, edición, anulación...) que esté
 * enlazado a un pedido del agente lo refresca — y, si corresponde, resuelve la
 * solicitud del cliente. Escucha las inserciones del historial (las hacen los
 * ~20 flujos de venta vía `recordSaleStatus`) y actúa SOLO tras el commit; con
 * rollback, se olvida. Nunca lanza: no puede romper una venta.
 */
@Injectable()
export class AgentOrderSaleWatcher
  implements EntitySubscriberInterface<SaleStatusHistory>, OnModuleInit
{
  private readonly logger = new Logger(AgentOrderSaleWatcher.name);
  private readonly pending = new WeakMap<QueryRunner, PendingTickets>();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly orders: SalesAgentOrdersService,
  ) {}

  onModuleInit(): void {
    if (!this.dataSource.subscribers.includes(this)) {
      this.dataSource.subscribers.push(this);
    }
  }

  listenTo(): typeof SaleStatusHistory {
    return SaleStatusHistory;
  }

  afterInsert(event: InsertEvent<SaleStatusHistory>): void {
    try {
      const row = event.entity as Partial<SaleStatusHistory> | undefined;
      const type = String(row?.event_type ?? '');
      const companyId = Number(row?.company_id);
      const ticketId = Number(row?.sale_invoice_id);
      if (!BOARD_TICKET_EVENTS.has(type) || !companyId || !ticketId) {
        return;
      }
      const runner = event.queryRunner;
      const inTransaction = Boolean(runner?.isTransactionActive);
      const bucket = inTransaction ? (this.pending.get(runner) ?? emptyPending()) : emptyPending();
      addTo(bucket.refresh, companyId, ticketId);
      if (REQUEST_RESOLVING_EVENTS.has(type)) {
        addTo(bucket.resolve, companyId, ticketId);
      }
      if (inTransaction) {
        this.pending.set(runner, bucket);
      } else {
        void this.flush(bucket);
      }
    } catch (error) {
      this.logger.warn({ err: error }, 'No pude anotar el cambio de ticket para el tablero.');
    }
  }

  afterTransactionCommit(event: TransactionCommitEvent): void {
    const bucket = this.pending.get(event.queryRunner);
    if (!bucket) {
      return;
    }
    this.pending.delete(event.queryRunner);
    void this.flush(bucket);
  }

  afterTransactionRollback(event: TransactionRollbackEvent): void {
    this.pending.delete(event.queryRunner);
  }

  /** Refresca (y resuelve) los pedidos enlazados a los tickets. */
  async flush(bucket: PendingTickets): Promise<void> {
    for (const [companyId, tickets] of bucket.refresh) {
      const resolving = bucket.resolve.get(companyId) ?? new Set<number>();
      const refreshOnly = [...tickets].filter((id) => !resolving.has(id));
      try {
        if (resolving.size > 0) {
          await this.orders.onTicketsChanged(companyId, [...resolving], true);
        }
        if (refreshOnly.length > 0) {
          await this.orders.onTicketsChanged(companyId, refreshOnly, false);
        }
      } catch (error) {
        this.logger.warn({ err: error, companyId }, 'No pude refrescar el tablero del agente.');
      }
    }
  }
}

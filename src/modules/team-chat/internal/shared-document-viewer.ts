import { Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';

import type { AuthUser } from '@/common/types/jwt-payload.type';
import { ResolveEffectivePermissionsAction } from '@/modules/roles/actions/resolve-effective-permissions.action';
import { PurchasesService } from '@/modules/purchases/purchases.service';
import { toPurchaseResponseDto } from '@/modules/purchases/dto/purchase-response.dto';
import { SalesService } from '@/modules/sales/sales.service';
import { toSaleResponseDto } from '@/modules/sales/dto/sale-response.dto';

import { notExpired } from '../team-chat.constants';
import type { StoredSharedDocument } from './shared-documents';
import { TeamDirectoryReader } from './team-directory';

export interface SharedDocumentCompany {
  name: string;
  document_number: string | null;
  address: string | null;
  email: string | null;
  phone_number: string | null;
}

export interface SharedDocumentDetail {
  kind: StoredSharedDocument['kind'];
  company: SharedDocumentCompany | null;
  /** La venta lleva notas crédito/débito: lo que se muestra ya las incluye. */
  has_notes: boolean;
  /**
   * Es de la sucursal desde la que se mira y esta persona la alcanza desde sus
   * propios listados: el cliente abre el visor completo, con sus acciones.
   */
  can_manage: boolean;
  sale?: ReturnType<typeof toSaleResponseDto>;
  purchase?: ReturnType<typeof toPurchaseResponseDto>;
}

const SECRET_KEY = /cost|profit|margin/i;

/** Quita costos y ganancias a cualquier profundidad. */
export function withoutProfit<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => withoutProfit(item)) as T;
  }
  if (value === null || typeof value !== 'object' || value instanceof Date) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      SECRET_KEY.test(key) ? 0 : withoutProfit(item),
    ]),
  ) as T;
}

/**
 * Lectura de UNA factura compartida. El permiso es haber recibido (o enviado)
 * el mensaje: vale aunque sea de otra sucursal, y no permite actuar sobre ella.
 */
@Injectable()
export class SharedDocumentViewer {
  constructor(
    private readonly dataSource: DataSource,
    private readonly directory: TeamDirectoryReader,
    private readonly sales: SalesService,
    private readonly purchases: PurchasesService,
    private readonly permissions: ResolveEffectivePermissionsAction,
  ) {}

  async open(actor: AuthUser, companyId: number, messageId: number): Promise<SharedDocumentDetail> {
    const team = await this.directory.read(companyId);
    const member = team?.members.some((m) => m.user_id === actor.user_id);
    const [row] = member
      ? await this.dataSource.query<{ shared_document: StoredSharedDocument }[]>(
          `SELECT m.shared_document FROM team_messages m
             JOIN team_conversations c ON c.id = m.conversation_id
            WHERE m.id = $1 AND c.company_id = $2 AND (c.user_low_id = $3 OR c.user_high_id = $3)
              AND m.shared_document IS NOT NULL AND m.deleted_at IS NULL
              AND ${notExpired('m.created_at')}`,
          [messageId, team!.root_company_id, actor.user_id],
        )
      : [];
    if (!row) {
      throw new NotFoundException({
        message: 'Ese documento ya no está disponible.',
        code: 'SHARED_DOCUMENT_NOT_FOUND',
      });
    }
    const shared = row.shared_document;
    const [company] = await this.dataSource.query<SharedDocumentCompany[]>(
      'SELECT name, document_number, address, email, phone_number FROM companies WHERE id = $1',
      [shared.company_id],
    );
    const base = { kind: shared.kind, company: company ?? null };
    const own = shared.company_id === companyId;
    const allowed = own ? await this.permissions.execute({ ...actor, company_id: companyId }) : [];

    if (shared.kind === 'PURCHASE') {
      const found = await this.purchases.findOne(shared.id, shared.company_id);
      return {
        ...base,
        has_notes: false,
        can_manage: allowed.includes('canAccessPurchase'),
        purchase: toPurchaseResponseDto(
          found.purchase,
          found.lines,
          found.credit,
          found.payments,
          found.carrier ?? null,
          found.carrierCredit ?? null,
        ),
      };
    }

    const found = await this.sales.findOne(shared.id, shared.company_id);
    let sale = toSaleResponseDto(
      found.sale,
      found.lines,
      found.payments,
      found.credit,
      found.creditNotes,
      found.pointsEnabled,
      found.customerPoints,
      found.statusHistory,
      found.customerAddress,
      found.customerPhone,
      found.customerDocNumber,
    );
    const hasNotes = found.creditNotes.length > 0;
    if (hasNotes) {
      const net = await this.sales.getConsolidated(shared.id, shared.company_id);
      if (net) {
        sale = {
          ...sale,
          total: net.total,
          cost: net.cost,
          profit: net.profit,
          margin: net.margin,
          lines: net.lines.map((line, index) => ({ ...line, id: index })) as never,
        };
      }
    }
    // El detalle por nota trae costos y acciones que aquí no van.
    sale = { ...sale, documents: [] };
    return {
      ...base,
      has_notes: hasNotes,
      can_manage:
        own &&
        (allowed.includes('canViewAllSales') ||
          (shared.kind === 'CREDIT' && allowed.includes('canAccessCreditsReport')) ||
          [found.sale.created_by_id, found.sale.assigned_to_user_id]
            .map(Number)
            .includes(actor.user_id)),
      sale: (await this.seesProfit(actor, companyId)) ? sale : withoutProfit(sale),
    };
  }

  private async seesProfit(actor: AuthUser, companyId: number): Promise<boolean> {
    if (actor.type === 'owner' || actor.type === 'superadmin') {
      return true;
    }
    const [employee] = await this.dataSource.query<{ can_view_profit: boolean }[]>(
      `SELECT can_view_profit FROM employees
        WHERE user_id = $1 AND company_id = $2 AND NOT is_archived`,
      [actor.user_id, companyId],
    );
    return employee?.can_view_profit === true;
  }
}

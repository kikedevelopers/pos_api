import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';

import type { AuthUser } from '@/common/types/jwt-payload.type';
import { ResolveEffectivePermissionsAction } from '@/modules/roles/actions/resolve-effective-permissions.action';

export const SHARED_DOCUMENT_KINDS = ['SALE', 'ORDER', 'CREDIT', 'PURCHASE'] as const;
export type SharedDocumentKind = (typeof SHARED_DOCUMENT_KINDS)[number];

export const SHAREABLE_PAGE_SIZE = 30;

/** Lo que se ve en la tarjeta del chat y en la lista para elegir. */
export interface SharedDocumentCard {
  kind: SharedDocumentKind;
  /** Id de la venta (venta, pedido y crédito) o de la compra. */
  id: number;
  number: string;
  /** Cliente, o proveedor en las compras. */
  party_name: string;
  total: number;
  /** Saldo por pagar; `null` cuando no aplica. */
  balance: number | null;
  date: string;
}

/** La foto guardada en el mensaje: además sabe de qué sucursal es. */
export type StoredSharedDocument = SharedDocumentCard & { company_id: number };

interface Row {
  id: string;
  number: string;
  party_name: string | null;
  total: string;
  balance: string | null;
  date: Date;
}

const fold = (expression: string): string =>
  `translate(lower(${expression}), 'áàäâãéèëêíìïîóòöôõúùüûñç', 'aaaaaeeeeiiiiooooouuuunc')`;

/** Total de la venta con sus notas: la ND suma y la NC resta. */
const SALE_TOTAL = `s.total + COALESCE((
  SELECT sum(CASE WHEN n.note_type::text = 'DEBIT' THEN n.total ELSE -n.total END)
    FROM credit_notes n
   WHERE n.sale_invoice_id = s.id AND n.company_id = s.company_id AND NOT n.is_deleted), 0)`;

@Injectable()
export class SharedDocumentsReader {
  constructor(
    private readonly dataSource: DataSource,
    private readonly permissions: ResolveEffectivePermissionsAction,
  ) {}

  /** Lo que ESTA persona puede compartir, del más reciente al más antiguo. */
  async list(
    actor: AuthUser,
    companyId: number,
    kind: SharedDocumentKind,
    options: { search?: string; before_id?: number; id?: number } = {},
  ): Promise<{ documents: SharedDocumentCard[]; has_more: boolean }> {
    const allowed = await this.permissions.execute({ ...actor, company_id: companyId });
    const params: unknown[] = [companyId];
    const add = (value: unknown): string => `$${params.push(value)}`;
    const where: string[] = [];
    let sql: string;
    let number: string;
    let party: string;
    let id: string;

    if (kind === 'PURCHASE') {
      if (!allowed.includes('canAccessPurchase')) {
        throw new ForbiddenException({
          message: 'No tienes permiso para compartir compras.',
          code: 'SHARE_FORBIDDEN',
        });
      }
      [id, number, party] = ['p.id', 'p.purchase_number', 'p.supplier_name'];
      sql = `SELECT ${id} AS id, ${number} AS number, ${party} AS party_name, p.total,
                    c.balance, p.created_at AS date
               FROM purchases p
               LEFT JOIN purchase_credits c ON c.purchase_id = p.id AND c.company_id = p.company_id`;
      where.push('p.company_id = $1', 'NOT p.is_deleted');
    } else {
      [id, number, party] = [
        's.id',
        'COALESCE(s.sale_number, s.ticket_number)',
        "COALESCE(NULLIF(s.customer_name, ''), 'CONSUMIDOR FINAL')",
      ];
      const isCredit = kind === 'CREDIT';
      sql = `SELECT ${id} AS id, ${number} AS number, ${party} AS party_name,
                    ${isCredit ? 'c.total_amount' : SALE_TOTAL} AS total,
                    ${isCredit ? 'c.balance' : 'NULL'} AS balance,
                    s.created_at AS date
               FROM sale_invoices s
               ${isCredit ? 'JOIN sale_credits c ON c.sale_invoice_id = s.id AND c.company_id = s.company_id' : ''}`;
      where.push('s.company_id = $1', 'NOT s.is_deleted');
      where.push(isCredit ? "c.status <> 'PAID'" : `s.ticket_type = '${kind}'`);
      const seesAll =
        allowed.includes('canViewAllSales') ||
        (isCredit && allowed.includes('canAccessCreditsReport'));
      if (!seesAll) {
        const me = add(actor.user_id);
        where.push(`(s.created_by_id = ${me} OR s.assigned_to_user_id = ${me})`);
      }
    }

    if (options.id !== undefined) {
      where.push(`${id} = ${add(options.id)}`);
    }
    if (options.before_id !== undefined) {
      where.push(`${id} < ${add(options.before_id)}`);
    }
    if (options.search) {
      const term = add(options.search);
      where.push(
        `(strpos(${fold(number)}, ${fold(`${term}::text`)}) > 0
          OR strpos(${fold(party)}, ${fold(`${term}::text`)}) > 0)`,
      );
    }
    const rows = await this.dataSource.query<Row[]>(
      `${sql} WHERE ${where.join(' AND ')} ORDER BY ${id} DESC LIMIT ${SHAREABLE_PAGE_SIZE + 1}`,
      params,
    );
    return {
      documents: rows.slice(0, SHAREABLE_PAGE_SIZE).map((row) => ({
        kind,
        id: Number(row.id),
        number: row.number,
        party_name: row.party_name ?? '',
        total: Number(row.total),
        balance: row.balance === null ? null : Number(row.balance),
        date: row.date.toISOString(),
      })),
      has_more: rows.length > SHAREABLE_PAGE_SIZE,
    };
  }

  /** La foto a guardar. Los datos salen de la base, nunca del cliente. */
  async snapshot(
    actor: AuthUser,
    companyId: number,
    ref: { kind: SharedDocumentKind; id: number },
  ): Promise<StoredSharedDocument> {
    const { documents } = await this.list(actor, companyId, ref.kind, { id: ref.id });
    if (!documents[0]) {
      throw new NotFoundException({
        message: 'Ese documento no existe o no puedes compartirlo.',
        code: 'SHARED_DOCUMENT_NOT_FOUND',
      });
    }
    return { ...documents[0], company_id: companyId };
  }
}

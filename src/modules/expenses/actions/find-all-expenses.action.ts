import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Between,
  type FindOptionsWhere,
  ILike,
  LessThanOrEqual,
  MoreThanOrEqual,
  Repository,
} from 'typeorm';

import { APP_TIMEZONE, dayjs } from '@/common/utils/dayjs';
import { preciseNumber } from '@/common/utils/precision';

import type { ListExpensesQueryDto } from '../dto/list-expenses-query.dto';
import { Expense } from '../entities/expense.entity';

/** Inicio del día COLOMBIANO (`YYYY-MM-DD`) como instante UTC. */
const dayStartBogota = (d: string): Date => dayjs.tz(`${d} 00:00:00.000`, APP_TIMEZONE).toDate();
/** Fin del día COLOMBIANO (`YYYY-MM-DD`) como instante UTC. */
const dayEndBogota = (d: string): Date => dayjs.tz(`${d} 23:59:59.999`, APP_TIMEZONE).toDate();

/**
 * Resultado del listado paginado. Espejo PlacePos extendido con `limit`/
 * `offset` para que el frontend pueda paginar.
 */
export interface ListExpensesResult {
  expenses: Expense[];
  total: number;
  totalAmount: number;
  activeCount: number;
  limit: number;
  offset: number;
}

/**
 * Lista los gastos de una company aplicando filtros opcionales. Espejo de
 * `GET /expenses` de PlacePos (search, date_from, date_to) + filtros de cloud
 * (category, source_type, source_id) + paginación opt-in (sin `limit` no hay
 * tope: se devuelve todo lo que cumple el filtro).
 *
 * **Multi-tenancy**: filtro `company_id` SIEMPRE aplicado. Si el caller
 * omite el filtro, la query falla — no leak cross-tenant.
 *
 * **Performance**: index parcial `(company_id, expense_date DESC) WHERE
 * is_archived = false` cubre el caso por defecto (lista del feed). Filtros
 * adicionales se sirven por los índices `(company_id, category)` y
 * `(company_id, source_type, source_id)`.
 */
@Injectable()
export class FindAllExpensesAction {
  constructor(
    @InjectRepository(Expense)
    private readonly expensesRepo: Repository<Expense>,
  ) {}

  async execute(companyId: number, query: ListExpensesQueryDto): Promise<ListExpensesResult> {
    // Paginación OPT-IN: sin `limit` se devuelven TODOS los gastos del filtro.
    // Bug (dic-2026): había un `limit` por defecto de 50 y ningún front pagina
    // (placepos y la PWA piden `/expenses` sin limit/offset), así que un rango
    // con más de 50 gastos perdía en silencio los más antiguos — p.ej. 1 nov →
    // 1 dic ocultaba los gastos del 1 al 10 de nov. El filtro manda.
    const paginate = query.limit !== undefined;
    const offset = paginate ? (query.offset ?? 0) : 0;
    const includeArchived = query.includeArchived === 'true';

    const where: FindOptionsWhere<Expense> = {
      company_id: String(companyId),
      // El listado de gastos es SOLO de gastos variables. Los pagos de gastos
      // fijos (`is_fixed = true`) materializan filas en `expenses` pero se
      // gestionan/visualizan exclusivamente en el módulo de Gastos Fijos.
      is_fixed: false,
    };

    // Filtro de archivo. Cuando includeArchived=true devolvemos todo (paridad
    // PlacePos que también incluye y diferencia con activeCount).
    if (!includeArchived) {
      where.is_archived = false;
    }

    // Rango de fechas. Filtramos por `expense_date` (la fecha contable) pero
    // interpretando los límites en hora COLOMBIA (no UTC) — regla global
    // dayjs/America/Bogota. Un gasto de la tarde-noche de ayer (Colombia) NO
    // debe caer en el "hoy" de hoy. Espejo del día colombiano de PlacePos.
    if (query.date_from && query.date_to) {
      where.expense_date = Between(dayStartBogota(query.date_from), dayEndBogota(query.date_to));
    } else if (query.date_from) {
      where.expense_date = MoreThanOrEqual(dayStartBogota(query.date_from));
    } else if (query.date_to) {
      // MED-1 auditoría: antes se ignoraba silenciosamente `date_to` cuando
      // venía sin `date_from`.
      where.expense_date = LessThanOrEqual(dayEndBogota(query.date_to));
    }

    if (query.search) {
      where.description = ILike(`%${query.search}%`);
    }

    if (query.category) {
      where.category = query.category;
    }

    if (query.source_type) {
      where.source_type = query.source_type;
    }

    if (query.source_id !== undefined) {
      where.source_id = String(query.source_id);
    }

    // Los totales (`totalAmount`, `activeCount`) son del FILTRO COMPLETO, no de
    // la página: se agregan en la BD con el mismo `where` + solo no anulados.
    // Antes se sumaban las filas de la página, y el resumen de "Total en
    // gastos" quedaba corto en cuanto el rango pasaba de 50 gastos.
    const activeWhere: FindOptionsWhere<Expense> = { ...where, is_archived: false };

    const [[rows, total], activeCount, activeSum] = await Promise.all([
      this.expensesRepo.findAndCount({
        where,
        order: { expense_date: 'DESC', id: 'DESC' },
        ...(paginate ? { take: query.limit, skip: offset } : {}),
      }),
      this.expensesRepo.count({ where: activeWhere }),
      this.expensesRepo.sum('amount', activeWhere),
    ]);

    return {
      expenses: rows,
      total,
      totalAmount: preciseNumber(activeSum ?? 0),
      activeCount,
      // Sin paginación, la "página" es el conjunto completo.
      limit: paginate ? (query.limit as number) : total,
      offset,
    };
  }
}

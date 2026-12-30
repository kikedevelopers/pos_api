import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';

import { Company } from '@/modules/companies/entities/company.entity';
import { ProductImagesService } from '@/modules/product-images/product-images.service';

import { BATCH_TREE_CTE, LOCK_BATCH_SQL, PRODUCT_PROTECTION_CTE } from './tenant-inventory.sql';

export interface ClearTenantInventoryResult {
  /** Productos borrados físicamente en este lote (sin historial de negocio). */
  deleted: number;
  /** Productos archivados en este lote por tener historial su árbol. */
  archived: number;
  /** Productos activos que aún quedan en la company. */
  remaining: number;
  /** Cursor del siguiente lote; `null` cuando ya no queda nada por procesar. */
  next_cursor: number | null;
}

export interface ClearTenantInventoryBatch {
  after_id?: number;
  limit?: number;
}

/** Árboles de producto (base + presentaciones) por lote. */
export const DEFAULT_CLEAR_BATCH_SIZE = 250;
export const MAX_CLEAR_BATCH_SIZE = 500;

/**
 * Vacía el inventario de un tenant desde el panel superadmin, UN LOTE por
 * llamada. IRREVERSIBLE en su parte destructiva.
 *
 * El panel llama en bucle pasando `next_cursor` hasta recibir `null`. Cada lote
 * es una transacción corta (no bloquea la app ni llega al timeout del proxy) y
 * lleva árboles completos, así que interrumpir a la mitad deja datos coherentes
 * y se puede volver a empezar desde cero sin riesgo.
 *
 * Estrategia (acordada con el negocio):
 *   - Producto SIN historial de negocio → se BORRA. Precios, variantes, tags y
 *     demás caen por cascada de la FK; el historial interno de costo/precio se
 *     borra explícitamente (esas FK son NO ACTION).
 *   - Producto CON historial (ventas, compras, notas o movimientos), o que
 *     pertenece a un árbol donde alguien lo tiene → se ARCHIVA. El histórico de
 *     ventas del cliente queda intacto y, como los índices únicos de
 *     nombre/SKU/código son parciales (`WHERE is_archived = false`), el nombre
 *     queda libre para volver a cargar el catálogo.
 *
 * Categorías, empaques y proveedores NO se tocan: al recargar se reutilizan.
 */
@Injectable()
export class ClearTenantInventoryAction {
  private readonly logger = new Logger(ClearTenantInventoryAction.name);

  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly productImages: ProductImagesService,
  ) {}

  async execute(
    companyId: number,
    { after_id = 0, limit = DEFAULT_CLEAR_BATCH_SIZE }: ClearTenantInventoryBatch = {},
  ): Promise<ClearTenantInventoryResult> {
    const { result, imagesToDelete } = await this.dataSource.transaction(async (manager) => {
      const company = await manager
        .getRepository(Company)
        .findOne({ where: { id: String(companyId) } });
      if (!company) {
        throw new NotFoundException(`Company ${companyId} no existe.`);
      }

      // Si alguien está usando esas filas, mejor fallar rápido que encolar a la app.
      await manager.query(`SET LOCAL lock_timeout = '5s'`);
      const members = await manager.query<{ id: string; root_id: string }[]>(LOCK_BATCH_SQL, [
        companyId,
        after_id,
        limit,
      ]);

      const { deletableIds, protectedIds } = await this.classify(
        manager,
        companyId,
        members.map((m) => m.id),
      );

      // Las rutas de los que se van a BORRAR hay que leerlas ANTES: después del
      // DELETE ya no queda quién apunte a esos archivos.
      const imagesToDelete = await this.loadImages(manager, deletableIds);

      const archived = await this.archive(manager, protectedIds);
      // Los protegidos solo se archivan, así que su imagen entra en la misma
      // cuenta regresiva que cualquier archivado normal (la borra el cron).
      await this.productImages.markArchivedForPurge(manager, companyId, protectedIds.map(Number));
      const deleted = await this.deleteProducts(manager, deletableIds);

      const [{ remaining }] = await manager.query<{ remaining: string }[]>(
        `SELECT count(*) AS remaining FROM products WHERE company_id = $1 AND is_archived = false`,
        [companyId],
      );

      const roots = [...new Set(members.map((m) => Number(m.root_id)))];
      const next_cursor = roots.length === limit ? Math.max(...roots) : null;

      this.logger.log(
        `Lote de inventario (company ${companyId}): ${deleted} borrados, ${archived} archivados.`,
      );
      return {
        result: { deleted, archived, remaining: Number(remaining), next_cursor },
        imagesToDelete,
      };
    });

    // Fuera de la transacción: si el lote se revirtiera, los archivos ya no
    // estarían. Un fallo del bucket no puede deshacer lo que ya se borró en BD.
    await this.productImages.removeImages(imagesToDelete, companyId);

    return result;
  }

  /** Rutas de imagen de los productos que se van a borrar (las que existan). */
  private async loadImages(manager: EntityManager, ids: string[]): Promise<string[]> {
    if (ids.length === 0) {
      return [];
    }
    const rows = await manager.query<{ image: string }[]>(
      `SELECT image FROM products WHERE id = ANY($1::bigint[]) AND image IS NOT NULL`,
      [ids],
    );
    return rows.map((r) => r.image);
  }

  /** Separa los productos del lote en borrables y protegidos. */
  private async classify(
    manager: EntityManager,
    companyId: number,
    ids: string[],
  ): Promise<{ deletableIds: string[]; protectedIds: string[] }> {
    if (ids.length === 0) {
      return { deletableIds: [], protectedIds: [] };
    }
    const rows = await manager.query<{ id: string; protected: boolean; is_archived: boolean }[]>(
      `
      ${BATCH_TREE_CTE},
      ${PRODUCT_PROTECTION_CTE}
      SELECT p.id, pr.protected, p.is_archived
      FROM prod p
      JOIN protection pr ON pr.id = p.id
      `,
      [companyId, ids],
    );

    return {
      deletableIds: rows.filter((r) => !r.protected).map((r) => r.id),
      // Los ya archivados no se vuelven a tocar (nada que cambiar).
      protectedIds: rows.filter((r) => r.protected && !r.is_archived).map((r) => r.id),
    };
  }

  /** Archiva los protegidos: salen del POS y del inventario, sin perder historia. */
  private async archive(manager: EntityManager, ids: string[]): Promise<number> {
    if (ids.length === 0) {
      return 0;
    }
    const result = await manager.query<unknown[]>(
      `UPDATE products
          SET is_archived = true,
              show_in_pos = false,
              updated_by = 'superadmin',
              updated_at = now()
        WHERE id = ANY($1::bigint[])`,
      [ids],
    );
    // `query` de un UPDATE devuelve [rows, affected]; TypeORM expone el conteo aparte.
    return Array.isArray(result) && typeof result[1] === 'number' ? result[1] : ids.length;
  }

  /**
   * Borra los productos sin historial. Primero lo que les apunta con FK NO
   * ACTION y luego todos en UNA sentencia: Postgres valida `parent_id` al final
   * de ella, y el lote trae el árbol completo.
   */
  private async deleteProducts(manager: EntityManager, ids: string[]): Promise<number> {
    if (ids.length === 0) {
      return 0;
    }

    await manager.query(`DELETE FROM product_cost_history WHERE product_id = ANY($1::bigint[])`, [
      ids,
    ]);
    await manager.query(`DELETE FROM product_price_history WHERE product_id = ANY($1::bigint[])`, [
      ids,
    ]);
    // Solo quedan combos que también se borran: si el combo tuviera historial,
    // sus componentes estarían protegidos.
    await manager.query(
      `DELETE FROM combo_components WHERE component_product_id = ANY($1::bigint[])`,
      [ids],
    );

    // `query` de un DELETE ... RETURNING devuelve [filas, total], no las filas:
    // se cuenta con un SELECT sobre la CTE.
    const [{ count }] = await manager.query<{ count: string }[]>(
      `WITH removed AS (DELETE FROM products WHERE id = ANY($1::bigint[]) RETURNING 1)
       SELECT count(*) AS count FROM removed`,
      [ids],
    );
    return Number(count);
  }
}

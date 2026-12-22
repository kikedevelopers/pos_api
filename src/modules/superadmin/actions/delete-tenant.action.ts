import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { Company } from '@/modules/companies/entities/company.entity';
import { ProductImagesService } from '@/modules/product-images/product-images.service';
import { TelegramBotManager } from '@/modules/sales-agent/channels/telegram/telegram-bot.manager';

import { TenantPurgeService } from '../tenant-purge/tenant-purge.service';

export interface DeleteTenantResult {
  deleted_company_ids: number[];
  deleted_rows: number;
}

/**
 * Borra una company COMPLETA desde el panel superadmin, como si nunca hubiera
 * existido. IRREVERSIBLE.
 *
 * PURGA EXPLÍCITA. Ya no se confía en `ON DELETE CASCADE`: varias FKs a
 * `companies` son RESTRICT (roles, anticipos, documentos electrónicos...) y
 * hacían fallar el borrado entero. `TenantPurgeService` lee el catálogo y borra
 * TODA tabla con FK a `companies` en orden de dependencias, y al final verifica
 * que no quede ni una fila. Las tablas nuevas entran solas.
 *
 * CONFIRMACIÓN FIRMADA. El body (firmado Ed25519 por el panel) debe traer el
 * nombre EXACTO de la company. Una firma capturada de otra operación no sirve
 * (el path y el body van firmados) y un id equivocado no borra otro negocio.
 *
 * ATÓMICO. Todo en una transacción con la(s) fila(s) de `companies`
 * bloqueadas (`FOR UPDATE`): una venta concurrente del tenant espera y luego
 * falla por FK, en vez de dejar una fila huérfana. Si algo falla, rollback total.
 *
 * SUCURSALES. Borrar el NEGOCIO PRINCIPAL arrastra sus sucursales (companies
 * propias ligadas solo por `company_members` del owner): sin esto quedarían
 * vivas, sin dueño ni forma de alcanzarlas. Borrar una sucursal no toca al
 * principal.
 *
 * FUERA DE LA BD (después del commit, sin bloquear el resultado):
 *  - Imágenes del inventario/portada en el bucket (carpeta por company).
 *  - Bot de Telegram del negocio, que corre en memoria: se detiene.
 */
@Injectable()
export class DeleteTenantAction {
  private readonly logger = new Logger(DeleteTenantAction.name);

  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly productImages: ProductImagesService,
    private readonly purger: TenantPurgeService,
    private readonly telegramBots: TelegramBotManager,
  ) {}

  async execute(companyId: number, confirmationName: string): Promise<DeleteTenantResult> {
    const { ids, deleted_rows } = await this.dataSource.transaction(async (manager) => {
      // Corta esperas eternas por locks de sesiones vivas del tenant.
      await manager.query(`SET LOCAL lock_timeout = '15s'`);

      const company = await manager
        .getRepository(Company)
        .createQueryBuilder('c')
        .setLock('pessimistic_write')
        .where('c.id = :id', { id: String(companyId) })
        .getOne();
      if (!company) {
        throw new NotFoundException(`Company ${companyId} no existe.`);
      }
      if (
        typeof confirmationName !== 'string' ||
        confirmationName.trim() !== company.name.trim()
      ) {
        throw new BadRequestException(
          'La confirmación no coincide con el nombre del negocio. No se borró nada.',
        );
      }

      // Sucursales del owner de esta company (solo si es el negocio principal).
      const companyIds = [String(companyId)];
      if (!company.is_branch) {
        const rows = await manager.query<Array<{ id: string }>>(
          `SELECT c.id::text AS id
           FROM company_members cm
           JOIN companies c ON c.id = cm.company_id
           JOIN users u ON u.id = cm.user_id
           WHERE u.company_id = $1 AND c.is_branch = true
           ORDER BY c.id
           FOR UPDATE OF c`,
          [companyId],
        );
        for (const r of rows) if (!companyIds.includes(r.id)) companyIds.push(r.id);
      }

      const result = await this.purger.purge(manager, companyIds);
      this.logger.warn({
        event: 'superadmin.tenant.purged',
        companyIds,
        deletedRows: result.deleted_rows,
        deletedByTable: result.deleted_by_table,
      });
      return { ids: companyIds, deleted_rows: result.deleted_rows };
    });

    // Fuera de la transacción: recursos externos que ya no tienen quien los
    // referencie. Un fallo aquí no deshace el borrado (ya está confirmado).
    for (const id of ids) {
      await this.productImages.removeAllForCompany(Number(id));
      await this.productImages.removeChatMedia(Number(id));
      try {
        await this.telegramBots.refresh(Number(id));
      } catch (e) {
        this.logger.warn(`No se pudo detener el bot de la company ${id}: ${(e as Error).message}`);
      }
    }

    return { deleted_company_ids: ids.map(Number), deleted_rows };
  }
}

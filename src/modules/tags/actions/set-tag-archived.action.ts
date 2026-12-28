import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { Tag, type TagItem } from '../entities/tag.entity';
import { findTagInCompany, rethrowTagError, toTagItem } from '../internal/tag-lookups';

/**
 * Archiva o restaura. Las asociaciones no se tocan: al restaurar, la etiqueta
 * vuelve a aparecer en los clientes que la tenían.
 */
@Injectable()
export class SetTagArchivedAction {
  constructor(private readonly dataSource: DataSource) {}

  async execute(id: number, isArchived: boolean, companyId: number): Promise<TagItem> {
    const manager = this.dataSource.manager;
    const tag = await findTagInCompany(manager, id, companyId);

    try {
      await manager.update(Tag, { id: tag.id }, { is_archived: isArchived });
    } catch (error) {
      rethrowTagError(error);
    }
    return toTagItem({ ...tag, is_archived: isArchived });
  }
}

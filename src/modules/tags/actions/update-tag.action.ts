import { Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { Tag, type TagItem } from '../entities/tag.entity';
import { findTagInCompany, rethrowTagError, toTagItem } from '../internal/tag-lookups';

/** Renombra una etiqueta activa. */
@Injectable()
export class UpdateTagAction {
  constructor(private readonly dataSource: DataSource) {}

  async execute(id: number, name: string, companyId: number): Promise<TagItem> {
    const manager = this.dataSource.manager;
    const tag = await findTagInCompany(manager, id, companyId);
    if (tag.is_archived) {
      throw new NotFoundException('Etiqueta no encontrada');
    }

    try {
      await manager.update(Tag, { id: tag.id }, { name });
    } catch (error) {
      rethrowTagError(error);
    }
    return toTagItem({ ...tag, name });
  }
}

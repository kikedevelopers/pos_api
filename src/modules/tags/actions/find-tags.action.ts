import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { Tag, type TagItem, type TagScope } from '../entities/tag.entity';
import { toTagItem } from '../internal/tag-lookups';

/** Etiquetas de la company para un ámbito, en orden alfabético. */
@Injectable()
export class FindTagsAction {
  constructor(private readonly dataSource: DataSource) {}

  async execute(scope: TagScope, companyId: number, includeArchived = false): Promise<TagItem[]> {
    const tags = await this.dataSource.manager.find(Tag, {
      where: {
        company_id: String(companyId),
        scope,
        ...(!includeArchived && { is_archived: false }),
      },
      order: { name: 'ASC' },
    });
    return tags.map(toTagItem);
  }
}

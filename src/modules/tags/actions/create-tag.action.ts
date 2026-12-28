import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import type { CreateTagDto } from '../dto/create-tag.dto';
import { Tag, type TagItem } from '../entities/tag.entity';
import { rethrowTagError, toTagItem } from '../internal/tag-lookups';

export interface TagCreator {
  id: number;
  fullName: string;
}

/** Crea una etiqueta. El nombre no se repite (sin distinguir mayúsculas). */
@Injectable()
export class CreateTagAction {
  constructor(private readonly dataSource: DataSource) {}

  async execute(dto: CreateTagDto, companyId: number, createdBy: TagCreator): Promise<TagItem> {
    const manager = this.dataSource.manager;
    const tag = manager.create(Tag, {
      company_id: String(companyId),
      scope: dto.scope,
      name: dto.name,
      is_archived: false,
      created_by: createdBy.fullName,
      created_by_id: String(createdBy.id),
    });

    try {
      return toTagItem(await manager.save(Tag, tag));
    } catch (error) {
      rethrowTagError(error);
    }
  }
}

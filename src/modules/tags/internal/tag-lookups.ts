import { ConflictException, NotFoundException } from '@nestjs/common';
import { In, QueryFailedError, type EntityManager } from 'typeorm';

import { ENABLED_TAG_SCOPES } from '../dto/create-tag.dto';
import { Tag, type TagItem } from '../entities/tag.entity';

const UNIQUE_NAME_INDEX = 'idx_tags_company_scope_name_unique';

/** 404 si no existe, es de otra company o de un ámbito sin habilitar. */
export async function findTagInCompany(
  manager: EntityManager,
  id: number,
  companyId: number,
): Promise<Tag> {
  const tag = await manager.findOne(Tag, {
    where: { id: String(id), company_id: String(companyId), scope: In([...ENABLED_TAG_SCOPES]) },
  });
  if (!tag) {
    throw new NotFoundException('Etiqueta no encontrada');
  }
  return tag;
}

export const toTagItem = (tag: Tag): TagItem => ({
  id: Number(tag.id),
  name: tag.name,
  is_archived: tag.is_archived,
});

/** 409 ante un nombre repetido entre activas; cualquier otro error sube igual. */
export function rethrowTagError(error: unknown): never {
  if (
    error instanceof QueryFailedError &&
    (error.driverError as { constraint?: string }).constraint === UNIQUE_NAME_INDEX
  ) {
    throw new ConflictException('Ya existe una etiqueta con ese nombre');
  }
  throw error;
}

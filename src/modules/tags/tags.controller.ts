import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { CurrentCompany } from '@/common/decorators/current-company.decorator';
import { CurrentUser } from '@/common/decorators/current-user.decorator';
import { RequirePermission } from '@/common/decorators/require-permission.decorator';
import { Roles } from '@/common/decorators/roles.decorator';
import type { AuthUser } from '@/common/types/jwt-payload.type';

import { CreateTagAction } from './actions/create-tag.action';
import { FindTagsAction } from './actions/find-tags.action';
import { SetTagArchivedAction } from './actions/set-tag-archived.action';
import { UpdateTagAction } from './actions/update-tag.action';
import { CreateTagDto } from './dto/create-tag.dto';
import { ListTagsQueryDto } from './dto/list-tags-query.dto';
import { UpdateTagDto } from './dto/update-tag.dto';
import type { TagItem } from './entities/tag.entity';

/**
 * Crear no pide permiso: el empleado lo hace desde el formulario de cliente.
 * Renombrar, archivar y restaurar sí, igual que en las categorías.
 */
@ApiTags('tags')
@ApiBearerAuth('bearer')
@Controller('tags')
@Roles('owner', 'manager', 'employee')
export class TagsController {
  constructor(
    private readonly findTags: FindTagsAction,
    private readonly createTag: CreateTagAction,
    private readonly updateTag: UpdateTagAction,
    private readonly setTagArchived: SetTagArchivedAction,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Listar etiquetas de un ámbito' })
  findAll(
    @Query() query: ListTagsQueryDto,
    @CurrentCompany() companyId: number,
  ): Promise<TagItem[]> {
    return this.findTags.execute(query.scope, companyId, query.include_archived === 'true');
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Crear etiqueta' })
  create(
    @Body() dto: CreateTagDto,
    @CurrentCompany() companyId: number,
    @CurrentUser() currentUser: AuthUser,
  ): Promise<TagItem> {
    return this.createTag.execute(dto, companyId, {
      id: currentUser.user_id,
      fullName: `${currentUser.name} ${currentUser.lastname}`.trim(),
    });
  }

  @Put(':id/archive')
  @Roles('owner', 'manager')
  @RequirePermission('canAccessCustomers')
  @ApiOperation({ summary: 'Archivar etiqueta' })
  archive(
    @Param('id', ParseIntPipe) id: number,
    @CurrentCompany() companyId: number,
  ): Promise<TagItem> {
    return this.setTagArchived.execute(id, true, companyId);
  }

  @Put(':id/restore')
  @Roles('owner', 'manager')
  @RequirePermission('canAccessCustomers')
  @ApiOperation({ summary: 'Restaurar etiqueta' })
  restore(
    @Param('id', ParseIntPipe) id: number,
    @CurrentCompany() companyId: number,
  ): Promise<TagItem> {
    return this.setTagArchived.execute(id, false, companyId);
  }

  @Put(':id')
  @Roles('owner', 'manager')
  @RequirePermission('canAccessCustomers')
  @ApiOperation({ summary: 'Renombrar etiqueta' })
  rename(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateTagDto,
    @CurrentCompany() companyId: number,
  ): Promise<TagItem> {
    return this.updateTag.execute(id, dto.name, companyId);
  }
}

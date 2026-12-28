import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { CreateTagAction } from './actions/create-tag.action';
import { FindTagsAction } from './actions/find-tags.action';
import { SetTagArchivedAction } from './actions/set-tag-archived.action';
import { UpdateTagAction } from './actions/update-tag.action';
import { CustomerTag } from './entities/customer-tag.entity';
import { ProductTag } from './entities/product-tag.entity';
import { Tag } from './entities/tag.entity';
import { TagsController } from './tags.controller';

@Module({
  imports: [TypeOrmModule.forFeature([Tag, CustomerTag, ProductTag])],
  controllers: [TagsController],
  providers: [FindTagsAction, CreateTagAction, UpdateTagAction, SetTagArchivedAction],
})
export class TagsModule {}

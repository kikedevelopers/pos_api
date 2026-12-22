import { Module } from '@nestjs/common';

import { FeaturePresentationsController } from './feature-presentations.controller';
import { FeaturePresentationsService } from './feature-presentations.service';

@Module({
  controllers: [FeaturePresentationsController],
  providers: [FeaturePresentationsService],
})
export class FeaturePresentationsModule {}

import { Module } from '@nestjs/common';

import { ProductImagesModule } from '@/modules/product-images/product-images.module';
import { PurchasesModule } from '@/modules/purchases/purchases.module';
import { PushNotificationsModule } from '@/modules/push-notifications/push-notifications.module';
import { RealtimeModule } from '@/modules/realtime/realtime.module';
import { RolesModule } from '@/modules/roles/roles.module';
import { SalesModule } from '@/modules/sales/sales.module';

import { ChatFileUrlSigner } from './internal/chat-file-url';
import { SharedDocumentViewer } from './internal/shared-document-viewer';
import { SharedDocumentsReader } from './internal/shared-documents';
import { TeamDirectoryReader } from './internal/team-directory';
import { TeamChatFilesController } from './team-chat-files.controller';
import { TeamChatController } from './team-chat.controller';
import { TeamChatPurge } from './team-chat.purge';
import { TeamChatService } from './team-chat.service';

@Module({
  imports: [
    ProductImagesModule,
    PushNotificationsModule,
    RealtimeModule,
    RolesModule,
    SalesModule,
    PurchasesModule,
  ],
  controllers: [TeamChatController, TeamChatFilesController],
  providers: [
    TeamChatService,
    SharedDocumentsReader,
    SharedDocumentViewer,
    TeamDirectoryReader,
    ChatFileUrlSigner,
    TeamChatPurge,
  ],
})
export class TeamChatModule {}

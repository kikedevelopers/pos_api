import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
  Put,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';

import { CurrentCompany } from '@/common/decorators/current-company.decorator';
import { CurrentUser } from '@/common/decorators/current-user.decorator';
import type { AuthUser } from '@/common/types/jwt-payload.type';

import {
  ListShareableQueryDto,
  ListTeamMessagesQueryDto,
  MarkTeamChatReadDto,
  SearchTeamMessagesQueryDto,
  SendTeamMessageDto,
  UpdateTeamChatSettingsDto,
} from './dto/team-chat.dto';
import type { UploadedChatFile } from './internal/chat-file';
import { SharedDocumentViewer, type SharedDocumentDetail } from './internal/shared-document-viewer';
import { SharedDocumentsReader, type SharedDocumentCard } from './internal/shared-documents';
import { TEAM_CHAT_MAX_FILE_BYTES } from './team-chat.constants';
import {
  TeamChatService,
  type TeamContactView,
  type TeamFilesPage,
  type TeamSearchResult,
  type TeamMessagesPage,
  type TeamMessageView,
  type TeamThreadView,
  type TeamChatSettings,
} from './team-chat.service';

/**
 * `/team-chat` — chat del equipo. Lo usa cualquier usuario con sesión; la
 * pertenencia a la organización se valida en el servicio en cada petición.
 */
@ApiTags('team-chat')
@ApiBearerAuth('bearer')
@Controller('team-chat')
export class TeamChatController {
  constructor(
    private readonly chat: TeamChatService,
    private readonly documents: SharedDocumentsReader,
    private readonly viewer: SharedDocumentViewer,
  ) {}

  @Get('shareable')
  @ApiOperation({ summary: 'Ventas, pedidos, créditos o compras que puedo compartir.' })
  shareable(
    @Query() query: ListShareableQueryDto,
    @CurrentCompany() companyId: number,
    @CurrentUser() user: AuthUser,
  ): Promise<{ documents: SharedDocumentCard[]; has_more: boolean }> {
    return this.documents.list(user, companyId, query.kind, {
      search: query.q,
      before_id: query.before_id,
    });
  }

  @Get('messages/:message_id/document')
  @ApiOperation({ summary: 'Detalle de solo lectura de una factura compartida conmigo.' })
  document(
    @Param('message_id', ParseIntPipe) messageId: number,
    @CurrentCompany() companyId: number,
    @CurrentUser() user: AuthUser,
  ): Promise<SharedDocumentDetail> {
    return this.viewer.open(user, companyId, messageId);
  }

  @Get('settings')
  settings(
    @CurrentCompany() companyId: number,
    @CurrentUser() user: AuthUser,
  ): Promise<TeamChatSettings> {
    return this.chat.settings(user, companyId);
  }

  @Put('settings')
  @ApiOperation({ summary: 'Visibilidad entre sucursales (solo el dueño).' })
  updateSettings(
    @Body() body: UpdateTeamChatSettingsDto,
    @CurrentCompany() companyId: number,
    @CurrentUser() user: AuthUser,
  ): Promise<TeamChatSettings> {
    return this.chat.updateSettings(user, companyId, body.cross_branch_enabled);
  }

  @Get('contacts')
  @ApiOperation({ summary: 'Personas del equipo, con último mensaje y no leídos.' })
  contacts(
    @CurrentCompany() companyId: number,
    @CurrentUser() user: AuthUser,
  ): Promise<TeamContactView[]> {
    return this.chat.contacts(companyId, user.user_id);
  }

  @Get('unread-count')
  async unreadCount(
    @CurrentCompany() companyId: number,
    @CurrentUser() user: AuthUser,
  ): Promise<{ count: number }> {
    return { count: await this.chat.unreadCount(companyId, user.user_id) };
  }

  @Get('contacts/:user_id/messages')
  messages(
    @Param('user_id', ParseIntPipe) peerId: number,
    @Query() query: ListTeamMessagesQueryDto,
    @CurrentCompany() companyId: number,
    @CurrentUser() user: AuthUser,
  ): Promise<TeamMessagesPage> {
    return this.chat.messages(companyId, user.user_id, peerId, query.before_id);
  }

  @Get('contacts/:user_id/threads/:root_id')
  @ApiOperation({ summary: 'Un mensaje y las respuestas de su hilo.' })
  thread(
    @Param('user_id', ParseIntPipe) peerId: number,
    @Param('root_id', ParseIntPipe) rootId: number,
    @CurrentCompany() companyId: number,
    @CurrentUser() user: AuthUser,
  ): Promise<TeamThreadView> {
    return this.chat.thread(companyId, user.user_id, peerId, rootId);
  }

  @Post('contacts/:user_id/threads/:root_id/read')
  @HttpCode(HttpStatus.NO_CONTENT)
  markThreadRead(
    @Param('user_id', ParseIntPipe) peerId: number,
    @Param('root_id', ParseIntPipe) rootId: number,
    @Body() body: MarkTeamChatReadDto,
    @CurrentCompany() companyId: number,
    @CurrentUser() user: AuthUser,
  ): Promise<void> {
    return this.chat.markThreadRead(companyId, user.user_id, peerId, rootId, body.up_to_id);
  }

  @Get('contacts/:user_id/files')
  @ApiOperation({ summary: 'Fotos y archivos compartidos en el chat.' })
  files(
    @Param('user_id', ParseIntPipe) peerId: number,
    @Query() query: ListTeamMessagesQueryDto,
    @CurrentCompany() companyId: number,
    @CurrentUser() user: AuthUser,
  ): Promise<TeamFilesPage> {
    return this.chat.sharedFiles(companyId, user.user_id, peerId, query.before_id);
  }

  @Get('contacts/:user_id/search')
  @ApiOperation({ summary: 'Busca en los mensajes y nombres de archivo del chat.' })
  search(
    @Param('user_id', ParseIntPipe) peerId: number,
    @Query() query: SearchTeamMessagesQueryDto,
    @CurrentCompany() companyId: number,
    @CurrentUser() user: AuthUser,
  ): Promise<TeamSearchResult> {
    return this.chat.search(companyId, user.user_id, peerId, query.q);
  }

  @Get('notice')
  async notice(@CurrentUser() user: AuthUser): Promise<{ accepted: boolean }> {
    return { accepted: await this.chat.noticeAccepted(user.user_id) };
  }

  @Post('notice')
  @HttpCode(HttpStatus.NO_CONTENT)
  acceptNotice(@CurrentUser() user: AuthUser): Promise<void> {
    return this.chat.acceptNotice(user.user_id);
  }

  @Delete('contacts/:user_id/messages/:message_id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @Param('user_id', ParseIntPipe) peerId: number,
    @Param('message_id', ParseIntPipe) messageId: number,
    @CurrentCompany() companyId: number,
    @CurrentUser() user: AuthUser,
  ): Promise<void> {
    return this.chat.remove(companyId, user.user_id, peerId, messageId);
  }

  @Post('contacts/:user_id/messages')
  @ApiConsumes('application/json', 'multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: TEAM_CHAT_MAX_FILE_BYTES, files: 1 } }),
  )
  send(
    @Param('user_id', ParseIntPipe) peerId: number,
    @Body() body: SendTeamMessageDto,
    @CurrentCompany() companyId: number,
    @CurrentUser() user: AuthUser,
    @UploadedFile() file?: UploadedChatFile,
  ): Promise<TeamMessageView> {
    return this.chat.send(companyId, user.user_id, peerId, body, file, user);
  }

  @Post('contacts/:user_id/read')
  @HttpCode(HttpStatus.NO_CONTENT)
  markRead(
    @Param('user_id', ParseIntPipe) peerId: number,
    @Body() body: MarkTeamChatReadDto,
    @CurrentCompany() companyId: number,
    @CurrentUser() user: AuthUser,
  ): Promise<void> {
    return this.chat.markRead(companyId, user.user_id, peerId, body.up_to_id);
  }
}

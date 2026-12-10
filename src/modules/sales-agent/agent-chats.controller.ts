import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';

import { CurrentCompany } from '@/common/decorators/current-company.decorator';
import { CurrentUser } from '@/common/decorators/current-user.decorator';
import { AdminLevelGuard } from '@/common/guards/admin-level.guard';
import type { AuthUser } from '@/common/types/jwt-payload.type';
import { SalesAgentEnabledGuard } from '@/modules/sales-agent-access/sales-agent-enabled.guard';

import {
  AgentChatsService,
  type AgentChatDetail,
  type AgentChatMessagesPage,
  type AgentChatMessageView,
  type AgentChatsList,
} from './agent-chats.service';
import {
  ListAgentChatMessagesQueryDto,
  ListAgentChatsQueryDto,
  SendAgentChatMessageDto,
} from './dto/agent-chats.dto';

/**
 * `/sales-agent/chats` — Agente → Chats: conversaciones del agente en vivo,
 * tomar el control, responder y devolverlo. Feature CLOUD.
 *
 * Mismo gating que la bandeja de pedidos: NIVEL ADMIN y agente habilitado para
 * el negocio. Trae datos personales y la conversación del cliente.
 */
@ApiTags('sales-agent-chats')
@ApiBearerAuth('bearer')
@Controller('sales-agent/chats')
@UseGuards(AdminLevelGuard, SalesAgentEnabledGuard)
export class AgentChatsController {
  constructor(private readonly chats: AgentChatsService) {}

  @Get()
  @ApiOperation({ summary: 'Chats del agente (más reciente primero) + resumen.' })
  list(
    @Query() query: ListAgentChatsQueryDto,
    @CurrentCompany() companyId: number,
  ): Promise<AgentChatsList> {
    return this.chats.list(companyId, query);
  }

  @Get('attention-count')
  @ApiOperation({ summary: 'Chats en manos de una persona que esperan respuesta (menú).' })
  async attentionCount(@CurrentCompany() companyId: number): Promise<{ count: number }> {
    return { count: await this.chats.attentionCount(companyId) };
  }

  @Get(':id')
  @ApiOperation({ summary: 'Detalle del chat: cliente, control y pedidos.' })
  @ApiResponse({ status: HttpStatus.NOT_FOUND })
  findOne(
    @Param('id', ParseIntPipe) id: number,
    @CurrentCompany() companyId: number,
  ): Promise<AgentChatDetail> {
    return this.chats.findOne(companyId, id);
  }

  @Get(':id/messages')
  @ApiOperation({ summary: 'Mensajes del chat, paginados hacia atrás.' })
  @ApiResponse({ status: HttpStatus.NOT_FOUND })
  messages(
    @Param('id', ParseIntPipe) id: number,
    @Query() query: ListAgentChatMessagesQueryDto,
    @CurrentCompany() companyId: number,
  ): Promise<AgentChatMessagesPage> {
    return this.chats.messages(companyId, id, query);
  }

  @Post(':id/takeover')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Tomar el control: el agente calla hasta que se devuelva.' })
  takeover(
    @Param('id', ParseIntPipe) id: number,
    @CurrentCompany() companyId: number,
    @CurrentUser() user: AuthUser,
  ): Promise<AgentChatDetail> {
    return this.chats.takeover(companyId, id, actingUser(user));
  }

  @Post(':id/release')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Devolver el chat al agente.' })
  release(
    @Param('id', ParseIntPipe) id: number,
    @CurrentCompany() companyId: number,
    @CurrentUser() user: AuthUser,
  ): Promise<AgentChatDetail> {
    return this.chats.release(companyId, id, actingUser(user));
  }

  @Post(':id/messages')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Responder como persona (requiere tener el control).' })
  @ApiResponse({ status: HttpStatus.CONFLICT, description: 'Sin control o canal no disponible.' })
  @ApiResponse({ status: HttpStatus.BAD_GATEWAY, description: 'El canal no entregó el mensaje.' })
  send(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SendAgentChatMessageDto,
    @CurrentCompany() companyId: number,
    @CurrentUser() user: AuthUser,
  ): Promise<AgentChatMessageView> {
    return this.chats.send(companyId, id, actingUser(user), dto);
  }
}

const actingUser = (user: AuthUser): { userId: number; name: string | null } => ({
  userId: user.user_id,
  name: [user.name, user.lastname].filter(Boolean).join(' ').trim() || null,
});

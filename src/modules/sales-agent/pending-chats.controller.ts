import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { CurrentCompany } from '@/common/decorators/current-company.decorator';
import { AdminLevelGuard } from '@/common/guards/admin-level.guard';
import { SalesAgentEnabledGuard } from '@/modules/sales-agent-access/sales-agent-enabled.guard';

import { PendingChatsService, type PendingChatView } from './pending-chats.service';

/** `/sales-agent/pending` — Agente → Pendientes. Mismo gating que los chats. */
@ApiTags('sales-agent-pending')
@ApiBearerAuth('bearer')
@Controller('sales-agent/pending')
@UseGuards(AdminLevelGuard, SalesAgentEnabledGuard)
export class PendingChatsController {
  constructor(private readonly pending: PendingChatsService) {}

  @Get()
  @ApiOperation({ summary: 'Chats sin atender y saludos programados.' })
  list(@CurrentCompany() companyId: number): Promise<PendingChatView[]> {
    return this.pending.list(companyId);
  }

  @Get('count')
  @ApiOperation({ summary: 'Pendientes que esperan a una persona (menú).' })
  async count(@CurrentCompany() companyId: number): Promise<{ count: number }> {
    return { count: await this.pending.manualCount(companyId) };
  }

  @Post(':id/resolve')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Marcar como atendido (o cancelar el saludo programado).' })
  resolve(
    @Param('id', ParseIntPipe) id: number,
    @CurrentCompany() companyId: number,
  ): Promise<void> {
    return this.pending.resolve(companyId, id);
  }
}

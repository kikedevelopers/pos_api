import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { CurrentCompany } from '@/common/decorators/current-company.decorator';
import { CurrentUser } from '@/common/decorators/current-user.decorator';
import { Public } from '@/common/decorators/public.decorator';
import { SkipActiveCompanyCheck } from '@/common/decorators/skip-active-company-check.decorator';
import { AdminLevelGuard } from '@/common/guards/admin-level.guard';
import type { AuthUser } from '@/common/types/jwt-payload.type';
import { SkipSubscriptionCheck } from '@/modules/subscriptions/skip-subscription-check.decorator';

import {
  CompleteConnectionDto,
  ConnectSessionDto,
  SendTicketDto,
} from './dto/whatsapp-connection.dto';
import {
  WhatsappConnectionService,
  type WhatsappConnectionStatus,
} from './whatsapp-connection.service';
import { WhatsappOutboundService } from './whatsapp-outbound.service';

/**
 * `/whatsapp` — conexión directa del negocio con Meta. NO depende del agente de
 * ventas: enviar comprobantes sirve a cualquier negocio. Conectar y
 * desconectar es de nivel admin; consultar el estado y enviar un comprobante,
 * de cualquier usuario del negocio (como antes con el QR).
 */
@ApiTags('whatsapp')
@ApiBearerAuth('bearer')
@Controller('whatsapp')
export class WhatsappConnectionController {
  constructor(
    private readonly connection: WhatsappConnectionService,
    private readonly outbound: WhatsappOutboundService,
  ) {}

  @Get('connection')
  @ApiOperation({ summary: 'Estado de la conexión de WhatsApp del negocio.' })
  status(@CurrentCompany() companyId: number): Promise<WhatsappConnectionStatus> {
    return this.connection.status(companyId);
  }

  @Post('connection/session')
  @UseGuards(AdminLevelGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Enlace temporal para conectar WhatsApp en el navegador.' })
  createSession(
    @CurrentCompany() companyId: number,
    @CurrentUser() user: AuthUser,
  ): { url: string; expires_at: string } {
    return this.connection.createSession(companyId, user.user_id);
  }

  @Delete('connection')
  @UseGuards(AdminLevelGuard)
  @ApiOperation({ summary: 'Desconectar WhatsApp.' })
  disconnect(@CurrentCompany() companyId: number): Promise<WhatsappConnectionStatus> {
    return this.connection.disconnect(companyId);
  }

  @Post('messages/ticket')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Enviar el comprobante (imagen) a un cliente.' })
  async sendTicket(
    @Body() dto: SendTicketDto,
    @CurrentCompany() companyId: number,
  ): Promise<{ sent: true }> {
    await this.outbound.sendTicket(companyId, dto.phone, dto.image_base64);
    return { sent: true };
  }
}

/**
 * `/whatsapp/connect` — lo llama la página pública de conexión. Sin sesión de
 * usuario: la autoriza el pase firmado y temporal que generó la app.
 */
@ApiTags('whatsapp')
@Controller('whatsapp/connect')
@Public()
@SkipSubscriptionCheck()
@SkipActiveCompanyCheck()
@Throttle({ default: { limit: 20, ttl: 60_000 } })
export class WhatsappConnectPageController {
  constructor(private readonly connection: WhatsappConnectionService) {}

  @Post('info')
  @HttpCode(HttpStatus.OK)
  info(@Body() dto: ConnectSessionDto): ReturnType<WhatsappConnectionService['sessionInfo']> {
    return this.connection.sessionInfo(dto.session);
  }

  /** La página solo necesita saber qué número quedó conectado. */
  @Post('complete')
  @HttpCode(HttpStatus.OK)
  async complete(
    @Body() dto: CompleteConnectionDto,
  ): Promise<{ connected: boolean; phone: string | null; name: string | null }> {
    const status = await this.connection.complete(dto);
    return { connected: status.connected, phone: status.phone, name: status.name };
  }
}

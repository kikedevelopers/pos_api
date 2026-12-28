import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { WhatsappConfig } from '@/config/whatsapp.config';

import { WhatsappClient } from './whatsapp.client';
import { WhatsappConnectionService, type WhatsappCredentials } from './whatsapp-connection.service';
import { toWhatsappNumber } from './whatsapp-phone';
import { isBsuid } from './whatsapp-recipient';
import {
  OWNER_NOTICE_TEMPLATE,
  TEMPLATE_LANGUAGE,
  TICKET_CAPTION,
  TICKET_TEMPLATE,
  toTemplateParameter,
} from './whatsapp-templates';
import { WhatsappWindowService } from './whatsapp-window.service';

/** Tope de la imagen de un comprobante (WhatsApp admite 5 MB). */
export const TICKET_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Envíos que antes salían por la sesión QR del escritorio y ahora salen por la
 * Cloud API: comprobante al cliente, saludo de seguimiento, respuesta de una
 * persona y aviso al dueño. Respeta la ventana de 24 h de Meta.
 */
@Injectable()
export class WhatsappOutboundService {
  constructor(
    private readonly connection: WhatsappConnectionService,
    private readonly windows: WhatsappWindowService,
    private readonly configService: ConfigService,
  ) {}

  /** Comprobante (PNG) al cliente. Fuera de las 24 h sale como plantilla. */
  async sendTicket(companyId: number, rawPhone: string, imageBase64: string): Promise<void> {
    const to = this.requireNumber(rawPhone);
    const data = Buffer.from(imageBase64 ?? '', 'base64');
    if (data.length === 0 || data.length > TICKET_MAX_BYTES) {
      throw new BadRequestException({
        code: 'WHATSAPP_INVALID_TICKET',
        message: 'No se pudo preparar la imagen del comprobante.',
      });
    }
    const { phoneNumberId, token } = await this.requireCredentials(companyId);
    const client = this.createClient();
    const mediaId = await client.uploadMedia({
      phoneNumberId,
      token,
      data,
      mimeType: 'image/png',
      filename: 'comprobante.png',
    });
    if (!mediaId) {
      throw sendFailed();
    }
    if (await this.windows.isOpen(companyId, to)) {
      const sent = await client.sendImage({
        phoneNumberId,
        to,
        token,
        mediaId,
        caption: TICKET_CAPTION,
      });
      if (!sent) {
        throw sendFailed();
      }
      return;
    }
    const sent = await client.sendTemplate({
      phoneNumberId,
      to,
      token,
      name: TICKET_TEMPLATE,
      language: TEMPLATE_LANGUAGE,
      components: [{ type: 'header', parameters: [{ type: 'image', image: { id: mediaId } }] }],
    });
    if (!sent) {
      throw new ConflictException({
        code: 'WHATSAPP_TEMPLATE_UNAVAILABLE',
        message:
          'El cliente no te ha escrito en las últimas 24 horas y Meta aún no aprueba tu plantilla (o falta un método de pago en tu cuenta de WhatsApp).',
      });
    }
  }

  /**
   * Texto libre escrito por el negocio. Solo dentro de las 24 h; fuera de ellas
   * lanza `WHATSAPP_WINDOW_CLOSED` y la app ofrece abrirlo en el teléfono.
   */
  async sendText(companyId: number, rawPhone: string, text: string): Promise<string> {
    const to = this.requireNumber(rawPhone);
    const { phoneNumberId, token } = await this.requireCredentials(companyId);
    if (!(await this.windows.isOpen(companyId, to))) {
      throw windowClosed();
    }
    if (!(await this.createClient().sendText({ phoneNumberId, to, token, text }))) {
      throw sendFailed();
    }
    return to;
  }

  /** Aviso al dueño (pedido cerrado, cancelación). Best-effort: devuelve si salió. */
  async notifyOwner(
    companyId: number,
    credentials: Pick<WhatsappCredentials, 'phoneNumberId' | 'token'>,
    rawPhone: string,
    text: string,
  ): Promise<boolean> {
    const to = toWhatsappNumber(rawPhone);
    if (!to) {
      return false;
    }
    const { phoneNumberId, token } = credentials;
    const client = this.createClient();
    if (await this.windows.isOpen(companyId, to)) {
      return client.sendText({ phoneNumberId, to, token, text });
    }
    return client.sendTemplate({
      phoneNumberId,
      to,
      token,
      name: OWNER_NOTICE_TEMPLATE,
      language: TEMPLATE_LANGUAGE,
      components: [
        { type: 'body', parameters: [{ type: 'text', text: toTemplateParameter(text) }] },
      ],
    });
  }

  /** Fábrica del cliente (se sustituye en las pruebas). */
  protected createClient(): WhatsappClient {
    return new WhatsappClient(this.configService.get<WhatsappConfig>('whatsapp')?.graphApiVersion);
  }

  private requireNumber(rawPhone: string): string {
    // Chat sin número (cliente con nombre de usuario): se responde a su BSUID.
    if (isBsuid(rawPhone)) {
      return rawPhone;
    }
    const number = toWhatsappNumber(rawPhone);
    if (!number) {
      throw new BadRequestException({
        code: 'WHATSAPP_INVALID_NUMBER',
        message: 'El cliente no tiene un número de teléfono válido.',
      });
    }
    return number;
  }

  private async requireCredentials(companyId: number): Promise<WhatsappCredentials> {
    const credentials = await this.connection.credentials(companyId);
    if (!credentials) {
      throw new ConflictException({
        code: 'WHATSAPP_NOT_CONNECTED',
        message: 'WhatsApp no está conectado. Conéctalo en Configuraciones → WhatsApp.',
      });
    }
    return credentials;
  }
}

export const windowClosed = (): ConflictException =>
  new ConflictException({
    code: 'WHATSAPP_WINDOW_CLOSED',
    message:
      'El cliente no te ha escrito en las últimas 24 horas: WhatsApp no permite enviarle texto libre desde aquí. Escríbele desde tu teléfono.',
  });

const sendFailed = (): BadGatewayException =>
  new BadGatewayException({
    code: 'WHATSAPP_SEND_FAILED',
    message: 'No se pudo entregar el mensaje. Inténtalo de nuevo.',
  });

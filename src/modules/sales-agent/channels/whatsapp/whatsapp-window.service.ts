import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { rowsOf } from '../../agent-chat-log.service';

/** Ventana de Meta para escribir libremente tras el último mensaje del contacto. */
export const CUSTOMER_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Margen para no enviar justo cuando la ventana se está cerrando. */
const SAFETY_MARGIN_MS = 5 * 60 * 1000;

/**
 * Recuerda cuándo escribió cada contacto por última vez a cada negocio, para
 * saber si se le puede responder con texto libre o hace falta una plantilla.
 */
@Injectable()
export class WhatsappWindowService {
  private readonly logger = new Logger(WhatsappWindowService.name);

  constructor(private readonly dataSource: DataSource) {}

  /** Anota mensajes entrantes (el negocio sale del número que los recibió). Nunca lanza. */
  async noteInbound(messages: Array<{ phoneNumberId: string; from: string }>): Promise<void> {
    for (const message of messages) {
      try {
        await this.dataSource.query(
          `INSERT INTO whatsapp_contact_windows (company_id, phone, last_inbound_at)
           SELECT company_id, $2, now() FROM sales_bot_configs
            WHERE channel = 'whatsapp' AND whatsapp_phone_number_id = $1
           ON CONFLICT (company_id, phone) DO UPDATE SET last_inbound_at = now()`,
          [message.phoneNumberId, message.from],
        );
      } catch (error) {
        this.logger.warn({ err: error }, 'No se pudo anotar la ventana de WhatsApp.');
      }
    }
  }

  async lastInboundAt(companyId: number, phone: string): Promise<Date | null> {
    const rows = rowsOf<{ last_inbound_at: Date }>(
      await this.dataSource.query(
        `SELECT last_inbound_at FROM whatsapp_contact_windows
          WHERE company_id = $1 AND phone = $2`,
        [String(companyId), phone],
      ),
    );
    return rows[0] ? new Date(rows[0].last_inbound_at) : null;
  }

  async isOpen(companyId: number, phone: string): Promise<boolean> {
    const last = await this.lastInboundAt(companyId, phone);
    return last !== null && Date.now() - last.getTime() < CUSTOMER_WINDOW_MS - SAFETY_MARGIN_MS;
  }
}

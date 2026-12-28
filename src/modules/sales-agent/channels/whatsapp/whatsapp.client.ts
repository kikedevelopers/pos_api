import { Logger } from '@nestjs/common';

import { chunkText } from '../telegram/telegram.client';
import { recordSendFailure } from './whatsapp-send-health';
import { recipientFields } from './whatsapp-recipient';

/**
 * Cliente mínimo de la WhatsApp Cloud API (Graph API) sobre `fetch`. Solo lo
 * que usa el vendedor: enviar texto y marcar como leído. El token y el
 * `phone_number_id` se pasan por llamada (vienen de la config del negocio o de
 * la app). El token nunca se registra en logs.
 */
/** Pie máximo de una imagen en WhatsApp. */
export const WHATSAPP_CAPTION_MAX_LENGTH = 1024;

export class WhatsappClient {
  private readonly logger = new Logger(WhatsappClient.name);
  private readonly base: string;

  constructor(private readonly apiVersion: string = 'v25.0') {
    this.base = `https://graph.facebook.com/${this.apiVersion}`;
  }

  /** Envía un mensaje de texto. Trocea si excede el límite de WhatsApp (4096). */
  async sendText(params: {
    phoneNumberId: string;
    to: string;
    text: string;
    token: string;
  }): Promise<boolean> {
    let allOk = true;
    for (const chunk of chunkText(params.text, 4000)) {
      const ok = await this.call(params.phoneNumberId, params.token, {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        ...recipientFields(params.to),
        type: 'text',
        text: { preview_url: false, body: chunk },
      });
      if (!ok) allOk = false;
    }
    return allOk;
  }

  /**
   * Sube una imagen a WhatsApp (`/{phone_number_id}/media`) y devuelve su id
   * para enviarla, o `null` si falla.
   */
  async uploadMedia(params: {
    phoneNumberId: string;
    token: string;
    data: Buffer;
    mimeType: string;
    filename: string;
  }): Promise<string | null> {
    try {
      const form = new FormData();
      form.append('messaging_product', 'whatsapp');
      form.append('type', params.mimeType);
      form.append(
        'file',
        new Blob([new Uint8Array(params.data)], { type: params.mimeType }),
        params.filename,
      );
      const response = await fetch(`${this.base}/${params.phoneNumberId}/media`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${params.token}` },
        body: form,
      });
      if (!response.ok) {
        const detail = await safeErrorBody(response);
        this.logger.warn(
          { status: response.status, detail, phoneNumberId: params.phoneNumberId },
          'WhatsApp respondió con error al subir una imagen',
        );
        return null;
      }
      const data = (await response.json()) as { id?: string };
      return typeof data?.id === 'string' && data.id ? data.id : null;
    } catch (error) {
      this.logger.error(
        { err: error, phoneNumberId: params.phoneNumberId },
        'Fallo de red subiendo una imagen a WhatsApp',
      );
      return null;
    }
  }

  /** Envía una imagen ya subida (`mediaId`) con un pie opcional. */
  async sendImage(params: {
    phoneNumberId: string;
    to: string;
    token: string;
    mediaId: string;
    caption?: string | null;
  }): Promise<boolean> {
    const caption = params.caption?.trim();
    return this.call(params.phoneNumberId, params.token, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      ...recipientFields(params.to),
      type: 'image',
      image: {
        id: params.mediaId,
        ...(caption ? { caption: caption.slice(0, WHATSAPP_CAPTION_MAX_LENGTH) } : {}),
      },
    });
  }

  /** Envía una plantilla aprobada (única forma fuera de la ventana de 24 h). */
  async sendTemplate(params: {
    phoneNumberId: string;
    to: string;
    token: string;
    name: string;
    language: string;
    components?: Array<Record<string, unknown>>;
  }): Promise<boolean> {
    return this.call(params.phoneNumberId, params.token, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      ...recipientFields(params.to),
      type: 'template',
      template: {
        name: params.name,
        language: { code: params.language },
        ...(params.components ? { components: params.components } : {}),
      },
    });
  }

  /**
   * Descarga un archivo que envió el cliente (nota de voz). Dos pasos: pedir la
   * URL temporal y bajarla con el mismo token. `null` si falla o pesa de más.
   */
  async downloadMedia(params: {
    mediaId: string;
    token: string;
    maxBytes: number;
  }): Promise<Buffer | null> {
    try {
      const headers = { Authorization: `Bearer ${params.token}` };
      const meta = await fetch(`${this.base}/${encodeURIComponent(params.mediaId)}`, { headers });
      if (!meta.ok) {
        return null;
      }
      const info = (await meta.json()) as { url?: string; file_size?: number };
      if (!info.url || (info.file_size ?? 0) > params.maxBytes) {
        return null;
      }
      const file = await fetch(info.url, { headers });
      if (!file.ok) {
        return null;
      }
      const data = Buffer.from(await file.arrayBuffer());
      return data.length > 0 && data.length <= params.maxBytes ? data : null;
    } catch (error) {
      this.logger.warn({ err: error }, 'No se pudo descargar un archivo de WhatsApp');
      return null;
    }
  }

  /** Marca un mensaje entrante como leído (los dos chulos azules). Best-effort. */
  async markRead(params: {
    phoneNumberId: string;
    token: string;
    messageId: string;
  }): Promise<void> {
    await this.call(params.phoneNumberId, params.token, {
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: params.messageId,
    });
  }

  private async call(
    phoneNumberId: string,
    token: string,
    body: Record<string, unknown>,
  ): Promise<boolean> {
    try {
      const response = await fetch(`${this.base}/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const detail = await safeErrorBody(response);
        this.logger.warn(
          { status: response.status, detail, phoneNumberId },
          'WhatsApp respondió con error al enviar',
        );
        recordSendFailure(phoneNumberId, errorCodeOf(detail));
        return false;
      }
      return true;
    } catch (error) {
      this.logger.error({ err: error, phoneNumberId }, 'Fallo de red hablando con WhatsApp');
      return false;
    }
  }
}

/** Código numérico del error de Graph, si lo trae. */
const errorCodeOf = (detail: unknown): number | undefined => {
  const code = (detail as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'number' ? code : undefined;
};

/** Lee el cuerpo de error de Graph sin reventar si no es JSON. */
const safeErrorBody = async (response: Response): Promise<unknown> => {
  try {
    const data = (await response.json()) as { error?: unknown };
    return data?.error ?? data;
  } catch {
    return undefined;
  }
};

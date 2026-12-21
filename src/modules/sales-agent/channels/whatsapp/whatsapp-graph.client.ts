/**
 * Llamadas de ALTA a la Graph API (registro insertado): canjear el código,
 * leer los números de la cuenta, suscribir la app a sus webhooks, registrar el
 * número y crear las plantillas. El envío de mensajes vive en `WhatsappClient`.
 *
 * Ningún error incluye tokens ni el secreto de la app.
 */
export class WhatsappGraphError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
  ) {
    super(message);
    this.name = 'WhatsappGraphError';
  }
}

export interface WhatsappPhoneNumber {
  id: string;
  display_phone_number: string;
  verified_name: string | null;
}

export interface WhatsappAccessToken {
  access_token: string;
  /** Segundos hasta vencer; `null` = no vence. */
  expires_in: number | null;
}

export interface WhatsappNameState {
  /** `name_status` de Meta (APPROVED, PENDING_REVIEW, DECLINED...). */
  name_status: string | null;
  /** Estado del cambio de nombre en curso. */
  new_name_status: string | null;
}

/** Lo que se pide sincronizar de un número que sigue en la app del teléfono. */
export type WhatsappSmbSyncType = 'smb_app_state_sync' | 'history';

const REQUEST_TIMEOUT_MS = 20_000;

export class WhatsappGraphClient {
  private readonly base: string;

  constructor(apiVersion: string = 'v25.0') {
    this.base = `https://graph.facebook.com/${apiVersion}`;
  }

  /** Cambia el código de un solo uso del registro insertado por el token del negocio. */
  async exchangeCode(params: {
    appId: string;
    appSecret: string;
    code: string;
  }): Promise<WhatsappAccessToken> {
    const query = new URLSearchParams({
      client_id: params.appId,
      client_secret: params.appSecret,
      code: params.code,
    });
    const data = await this.request<{ access_token?: string; expires_in?: number }>(
      `/oauth/access_token?${query.toString()}`,
      { method: 'GET' },
    );
    if (!data.access_token) {
      throw new WhatsappGraphError('Meta no entregó el token de acceso.', 502);
    }
    return {
      access_token: data.access_token,
      expires_in: data.expires_in && data.expires_in > 0 ? data.expires_in : null,
    };
  }

  /** Números de la cuenta de WhatsApp Business que el negocio compartió. */
  async listPhoneNumbers(wabaId: string, token: string): Promise<WhatsappPhoneNumber[]> {
    const data = await this.request<{
      data?: Array<{ id?: string; display_phone_number?: string; verified_name?: string }>;
    }>(
      `/${encodeURIComponent(wabaId)}/phone_numbers?fields=id,display_phone_number,verified_name`,
      { method: 'GET', token },
    );
    return (data.data ?? [])
      .filter((phone): phone is { id: string } & typeof phone => Boolean(phone.id))
      .map((phone) => ({
        id: phone.id,
        display_phone_number: phone.display_phone_number ?? '',
        verified_name: phone.verified_name ?? null,
      }));
  }

  /** Hace que los mensajes de esa cuenta lleguen a nuestro webhook. */
  async subscribeApp(wabaId: string, token: string): Promise<void> {
    await this.request(`/${encodeURIComponent(wabaId)}/subscribed_apps`, {
      method: 'POST',
      token,
    });
  }

  async unsubscribeApp(wabaId: string, token: string): Promise<void> {
    await this.request(`/${encodeURIComponent(wabaId)}/subscribed_apps`, {
      method: 'DELETE',
      token,
    });
  }

  /** Activa el número en la Cloud API (no aplica si sigue en la app del teléfono). */
  async registerPhone(phoneNumberId: string, token: string, pin: string): Promise<void> {
    await this.request(`/${encodeURIComponent(phoneNumberId)}/register`, {
      method: 'POST',
      token,
      json: { messaging_product: 'whatsapp', pin },
    });
  }

  /** Estado de aprobación del nombre del número. */
  async getNameState(phoneNumberId: string, token: string): Promise<WhatsappNameState> {
    const data = await this.request<{ name_status?: string; new_name_status?: string }>(
      `/${encodeURIComponent(phoneNumberId)}?fields=name_status,new_name_status`,
      { method: 'GET', token },
    );
    return {
      name_status: data.name_status ?? null,
      new_name_status: data.new_name_status ?? null,
    };
  }

  /** Fija el PIN de verificación en dos pasos del número. */
  async setTwoStepPin(phoneNumberId: string, token: string, pin: string): Promise<void> {
    await this.request(`/${encodeURIComponent(phoneNumberId)}`, {
      method: 'POST',
      token,
      json: { pin },
    });
  }

  /**
   * Pide los contactos o el historial de un número con coexistencia. Meta exige
   * pedir ambos en las 24 h siguientes a la conexión, y solo acepta cada uno una vez.
   */
  async requestSmbSync(
    phoneNumberId: string,
    token: string,
    syncType: WhatsappSmbSyncType,
  ): Promise<void> {
    await this.request(`/${encodeURIComponent(phoneNumberId)}/smb_app_data`, {
      method: 'POST',
      token,
      json: { messaging_product: 'whatsapp', sync_type: syncType },
    });
  }

  async createTemplate(
    wabaId: string,
    token: string,
    template: Record<string, unknown>,
  ): Promise<void> {
    await this.request(`/${encodeURIComponent(wabaId)}/message_templates`, {
      method: 'POST',
      token,
      json: template,
    });
  }

  /** Sube el archivo de ejemplo de una plantilla con imagen y devuelve su `handle`. */
  async uploadTemplateSample(params: {
    appId: string;
    token: string;
    data: Buffer;
    mimeType: string;
  }): Promise<string> {
    const query = new URLSearchParams({
      file_length: String(params.data.length),
      file_type: params.mimeType,
    });
    const session = await this.request<{ id?: string }>(`/${params.appId}/uploads?${query}`, {
      method: 'POST',
      token: params.token,
    });
    if (!session.id) {
      throw new WhatsappGraphError('Meta no abrió la subida del archivo de ejemplo.', 502);
    }
    const uploaded = await this.request<{ h?: string }>(`/${session.id}`, {
      method: 'POST',
      headers: { Authorization: `OAuth ${params.token}`, file_offset: '0' },
      body: new Blob([new Uint8Array(params.data)]),
    });
    if (!uploaded.h) {
      throw new WhatsappGraphError('Meta no recibió el archivo de ejemplo.', 502);
    }
    return uploaded.h;
  }

  private async request<T = unknown>(
    path: string,
    options: {
      method: 'GET' | 'POST' | 'DELETE';
      token?: string;
      json?: unknown;
      headers?: Record<string, string>;
      body?: Blob;
    },
  ): Promise<T> {
    const headers: Record<string, string> = { ...options.headers };
    if (options.token && !headers.Authorization) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    if (options.json !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    let response: Response;
    try {
      response = await fetch(`${this.base}${path}`, {
        method: options.method,
        headers,
        body: options.json !== undefined ? JSON.stringify(options.json) : options.body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new WhatsappGraphError('No se pudo contactar a Meta.', 502);
    }
    const data = (await response.json().catch(() => ({}))) as {
      error?: { message?: string; code?: number; error_user_msg?: string };
    };
    if (!response.ok || data.error) {
      throw new WhatsappGraphError(
        data.error?.error_user_msg ?? data.error?.message ?? `Meta respondió ${response.status}.`,
        response.status,
        data.error?.code,
      );
    }
    return data as T;
  }
}

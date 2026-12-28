/**
 * Parser PURO del payload del webhook de WhatsApp (Cloud API). Extrae lo que
 * nos importa: mensajes de TEXTO y NOTAS DE VOZ entrantes, con el
 * `phone_number_id` del número del negocio (clave de ruteo) y el nombre del
 * remitente si viene; y los "ecos" de lo que una persona escribe desde la app
 * WhatsApp Business del teléfono (coexistencia).
 *
 * Ignora todo lo demás (estados de entrega `statuses`, imágenes,
 * reacciones, etc.) devolviéndolo fuera de la lista. Nunca lanza: ante un
 * payload raro, devuelve lista vacía.
 */

export interface WhatsappIncomingMessage {
  /** Id del número del negocio que recibió el mensaje (ruteo al tenant). */
  phoneNumberId: string;
  /** Número visible del negocio (p. ej. "+57 300 1234567"), si viene. */
  displayPhoneNumber?: string;
  /**
   * wa_id del cliente (su número, formato internacional sin +) o, si tiene
   * nombre de usuario y Meta no lo envía, su BSUID.
   */
  from: string;
  /** Vacío si es una nota de voz. */
  text: string;
  senderName?: string;
  messageId: string;
  /** Nota de voz: se descarga y transcribe antes de responder. */
  audio?: { mediaId: string; mimeType: string };
}

/** Lo que una persona del negocio escribió desde su teléfono. */
export interface WhatsappEcho {
  phoneNumberId: string;
  /** wa_id del cliente al que le escribió, o su BSUID si no viene el número. */
  to: string;
  /** BSUID cuando además llegó el número: el chat puede estar bajo cualquiera. */
  toUserId?: string;
  /** Vacío si envió una foto, un audio, un sticker... */
  text: string;
  messageId: string;
  /** Epoch ms. */
  sentAt: number;
}

interface RawTextMessage {
  from?: string;
  from_user_id?: string;
  id?: string;
  type?: string;
  text?: { body?: string };
  audio?: { id?: string; mime_type?: string };
}

interface RawEcho {
  to?: string;
  to_user_id?: string;
  id?: string;
  timestamp?: string;
  text?: { body?: string };
}

interface RawValue {
  metadata?: { phone_number_id?: string; display_phone_number?: string };
  contacts?: Array<{
    profile?: { name?: string; username?: string };
    wa_id?: string;
    user_id?: string;
  }>;
  messages?: RawTextMessage[];
  message_echoes?: RawEcho[];
}

interface RawChange {
  field?: string;
  value?: RawValue;
}

interface RawEntry {
  changes?: RawChange[];
}

interface RawWebhookBody {
  object?: string;
  entry?: RawEntry[];
}

export function parseWhatsappWebhook(body: unknown): WhatsappIncomingMessage[] {
  const typed = body as RawWebhookBody | null | undefined;
  if (!typed || !Array.isArray(typed.entry)) return [];

  const out: WhatsappIncomingMessage[] = [];

  for (const entry of typed.entry) {
    if (!Array.isArray(entry?.changes)) continue;
    for (const change of entry.changes) {
      // `history` también trae `messages`: son viejos y no se contestan.
      if (change?.field && change.field !== 'messages') {
        continue;
      }
      const value = change?.value;
      const phoneNumberId = value?.metadata?.phone_number_id;
      if (!phoneNumberId || !Array.isArray(value?.messages)) continue;
      const displayPhoneNumber = value?.metadata?.display_phone_number?.trim() || undefined;

      // El nombre viene en contacts[], correlacionado por wa_id o por BSUID.
      const nameById = new Map<string, string>();
      for (const contact of value?.contacts ?? []) {
        const username = contact?.profile?.username?.replace(/^@/, '');
        const name = contact?.profile?.name || (username ? `@${username}` : '');
        if (!name) continue;
        for (const id of [contact.wa_id, contact.user_id]) {
          if (id) nameById.set(id, name);
        }
      }

      for (const message of value.messages) {
        // El número manda (conserva el historial); sin él, el BSUID.
        const from = message?.from || message?.from_user_id;
        const messageId = message?.id;
        if (!from || !messageId) continue;
        const text = message.type === 'text' ? (message.text?.body?.trim() ?? '') : '';
        const mediaId = message.type === 'audio' ? message.audio?.id : undefined;
        if (!text && !mediaId) continue;
        out.push({
          phoneNumberId,
          ...(displayPhoneNumber ? { displayPhoneNumber } : {}),
          from,
          text,
          senderName: nameById.get(from),
          messageId,
          ...(mediaId
            ? { audio: { mediaId, mimeType: message.audio?.mime_type ?? 'audio/ogg' } }
            : {}),
        });
      }
    }
  }

  return out;
}

export function parseWhatsappEchoes(body: unknown, now: number = Date.now()): WhatsappEcho[] {
  const typed = body as RawWebhookBody | null | undefined;
  if (!typed || !Array.isArray(typed.entry)) return [];

  const out: WhatsappEcho[] = [];
  for (const entry of typed.entry) {
    if (!Array.isArray(entry?.changes)) continue;
    for (const change of entry.changes) {
      const phoneNumberId = change?.value?.metadata?.phone_number_id;
      const echoes = change?.value?.message_echoes;
      if (change?.field !== 'smb_message_echoes' || !phoneNumberId || !Array.isArray(echoes)) {
        continue;
      }
      for (const echo of echoes) {
        const to = echo?.to || echo?.to_user_id;
        if (!to || !echo.id) continue;
        const seconds = Number(echo.timestamp);
        out.push({
          phoneNumberId,
          to,
          ...(echo.to && echo.to_user_id ? { toUserId: echo.to_user_id } : {}),
          text: echo.text?.body?.trim() ?? '',
          messageId: echo.id,
          sentAt: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : now,
        });
      }
    }
  }
  return out;
}

/** Resolución de Meta sobre el nombre de un número (campo `phone_number_name_update`). */
export interface WhatsappNameDecision {
  /** Cuenta de WhatsApp Business (id de la entrada del webhook). */
  wabaId: string;
  decision: 'APPROVED' | 'REJECTED' | 'OTHER';
}

export function parseWhatsappNameDecisions(body: unknown): WhatsappNameDecision[] {
  const typed = body as
    | { entry?: Array<{ id?: string; changes?: RawChange[] }> }
    | null
    | undefined;
  if (!typed || !Array.isArray(typed.entry)) {
    return [];
  }
  const out: WhatsappNameDecision[] = [];
  for (const entry of typed.entry) {
    const wabaId = typeof entry?.id === 'string' ? entry.id.trim() : '';
    if (!wabaId || !Array.isArray(entry.changes)) {
      continue;
    }
    for (const change of entry.changes) {
      if (change?.field !== 'phone_number_name_update') {
        continue;
      }
      const raw = (change.value as { decision?: unknown } | undefined)?.decision;
      const decision = typeof raw === 'string' ? raw.toUpperCase() : '';
      out.push({
        wabaId,
        decision: decision === 'APPROVED' || decision === 'REJECTED' ? decision : 'OTHER',
      });
    }
  }
  return out;
}

import {
  BadGatewayException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

import type { WhatsappConfig } from '@/config/whatsapp.config';

import { ProductPhotoReader } from './product-photo-reader.service';
import { AgentChatLogService, rowsOf } from './agent-chat-log.service';
import { TelegramClient } from './channels/telegram/telegram.client';
import { WhatsappClient } from './channels/whatsapp/whatsapp.client';
import { WhatsappConnectionService } from './channels/whatsapp/whatsapp-connection.service';
import { WhatsappOutboundService } from './channels/whatsapp/whatsapp-outbound.service';
import { resolveWhatsappToken } from './channels/whatsapp/whatsapp-token';
import { SALES_BOT_CHANNELS } from './entities/sales-bot-config.entity';
import type { MessageAuthor, MessageKind } from './entities/sales-bot-message.entity';
import type { TakeoverMode } from './entities/sales-bot-takeover.entity';
import {
  CHAT_CHANNELS,
  channelsOfPlatform,
  platformOfChannel,
  takeoverChannelOf,
  type ChatPlatform,
} from './internal/chat-platform';
import { SellerSessionStore } from './internal/session-store';
import { SalesBotConfigService } from './sales-bot-config.service';
import { SalesBotTakeoverService, type TakeoverState } from './sales-bot-takeover.service';

export const AGENT_CHATS_DEFAULT_LIMIT = 30;
export const AGENT_CHATS_MAX_LIMIT = 100;
export const AGENT_CHAT_MESSAGES_DEFAULT_LIMIT = 50;
export const AGENT_CHAT_MESSAGES_MAX_LIMIT = 200;
/** Tope de lo que una persona puede escribir desde la app (un mensaje). */
export const AGENT_CHAT_SEND_MAX_LENGTH = 4000;

export type ChatControlFilter = 'all' | 'agent' | 'human';

export interface ListAgentChatsInput {
  search?: string;
  platform?: ChatPlatform;
  control?: ChatControlFilter;
  cursor?: string;
  limit?: number;
}

export interface AgentChatControl {
  /** `null` = atiende el agente. */
  mode: TakeoverMode | null;
  paused_until: string | null;
  taken_by_user_id: number | null;
  taken_by_name: string | null;
}

export interface AgentChatSummaryRow {
  id: number;
  platform: ChatPlatform;
  channel: string;
  chat_id: string;
  display_name: string | null;
  phone: string | null;
  channel_account: string | null;
  last_message: { preview: string; author: MessageAuthor; at: string } | null;
  control: AgentChatControl;
  /** Lo atiende una persona y el último mensaje es del cliente. */
  needs_reply: boolean;
}

export interface AgentChatsSummary {
  total: number;
  human: number;
  needs_reply: number;
}

export interface AgentChatsList {
  items: AgentChatSummaryRow[];
  next_cursor: string | null;
  summary: AgentChatsSummary;
}

export interface AgentChatOrderChip {
  id: number;
  reference: string;
  status: string;
  total: number;
  created_at: string;
}

export interface AgentChatDetail extends AgentChatSummaryRow {
  /** Responder desde la app sale por el escritorio (WhatsApp por QR). */
  send_via: 'server' | 'desktop';
  orders: AgentChatOrderChip[];
}

export interface AgentChatMessageView {
  id: number;
  author: MessageAuthor;
  author_user_id: number | null;
  author_name: string | null;
  kind: MessageKind;
  text: string;
  created_at: string;
  /** Foto (solo `kind: 'image'`): URL firmada relativa del proxy de imágenes. */
  media_url?: string | null;
  /** Producto de la foto (solo `kind: 'image'`). */
  product_id?: number | null;
}

export interface AgentChatMessagesPage {
  /** En orden cronológico (el más viejo primero). */
  items: AgentChatMessageView[];
  /** Pasar como `before` para traer los anteriores; `null` = no hay más. */
  next_before: number | null;
}

export interface SendAgentChatMessageInput {
  text: string;
  /** El escritorio ya lo envió (WhatsApp por QR): solo se registra. */
  delivered_externally?: boolean;
  external_message_id?: string;
}

interface ActingUser {
  userId: number;
  name: string | null;
}

interface ConversationRow {
  id: string;
  channel: string;
  chat_id: string;
  customer_display_name: string | null;
  customer_phone: string | null;
  channel_account: string | null;
  telegram_business_connection_id: string | null;
  last_message_at: Date | null;
  last_message_cursor: string | null;
  last_message_preview: string | null;
  last_message_author: MessageAuthor | null;
  control_mode: TakeoverMode | null;
  paused_until: Date | null;
  taken_by_user_id: string | null;
  taken_by_name: string | null;
}

/** Emisor de una plataforma: envía el texto de una persona al cliente. */
type ChatSender = (conversation: ConversationRow, companyId: number, text: string) => Promise<void>;

/**
 * Toma de control vigente del chat, unida a la conversación. El canal de la
 * toma se deriva igual que `takeoverChannelOf` (QR guarda la toma como
 * `whatsapp`). Solo cuenta si está activa (manual, o automática sin vencer).
 */
const TAKEOVER_JOIN = `
  LEFT JOIN sales_bot_takeovers t
    ON t.company_id = c.company_id
   AND t.channel = CASE WHEN c.channel = '${CHAT_CHANNELS.WHATSAPP_WEB}'
                        THEN '${CHAT_CHANNELS.WHATSAPP_CLOUD}' ELSE c.channel END
   AND t.chat_id = c.chat_id
   AND (t.mode = 'manual' OR t.paused_until > now())`;

const CONVERSATION_COLUMNS = `
  c.id, c.channel, c.chat_id, c.customer_display_name, c.customer_phone,
  c.channel_account, c.telegram_business_connection_id,
  c.last_message_at, c.last_message_at::text AS last_message_cursor,
  c.last_message_preview, c.last_message_author,
  t.mode AS control_mode, t.paused_until, t.taken_by_user_id, t.taken_by_name`;

/**
 * Agente → Chats: las conversaciones que atiende el agente, en vivo, y la toma
 * de control por una persona del negocio.
 *
 * Solo aparecen los chats con mensajes registrados (`last_message_at`): el
 * historial empezó a guardarse con este módulo.
 */
@Injectable()
export class AgentChatsService {
  private readonly logger = new Logger(AgentChatsService.name);

  /** Un emisor por canal interno. Para sumar una plataforma, se añade aquí. */
  private readonly senders: Record<string, ChatSender> = {
    [CHAT_CHANNELS.TELEGRAM]: (conversation, companyId, text) =>
      this.sendTelegram(conversation, companyId, text),
    [CHAT_CHANNELS.WHATSAPP_CLOUD]: (conversation, companyId, text) =>
      this.sendWhatsappCloud(conversation, companyId, text),
  };

  constructor(
    private readonly dataSource: DataSource,
    private readonly configService: ConfigService,
    private readonly chatLog: AgentChatLogService,
    private readonly takeovers: SalesBotTakeoverService,
    private readonly sessions: SellerSessionStore,
    private readonly botConfig: SalesBotConfigService,
    private readonly photos: ProductPhotoReader,
    private readonly connection: WhatsappConnectionService,
    private readonly outbound: WhatsappOutboundService,
  ) {}

  /** Envía un texto a un chat por su canal (saludo automático del agente). */
  async deliverText(
    companyId: number,
    conversation: {
      channel: string;
      chat_id: string;
      telegram_business_connection_id: string | null;
    },
    text: string,
  ): Promise<void> {
    const sender = this.senders[conversation.channel];
    if (!sender) {
      throw new ConflictException({ code: 'AGENT_CHAT_CHANNEL_UNAVAILABLE' });
    }
    await sender(conversation as ConversationRow, companyId, text);
  }

  async list(companyId: number, input: ListAgentChatsInput): Promise<AgentChatsList> {
    const limit = clampLimit(input.limit, AGENT_CHATS_DEFAULT_LIMIT, AGENT_CHATS_MAX_LIMIT);
    const params: unknown[] = [String(companyId)];
    const where: string[] = ['c.company_id = $1', 'c.last_message_at IS NOT NULL'];

    if (input.platform) {
      params.push(channelsOfPlatform(input.platform));
      where.push(`c.channel = ANY($${params.length}::text[])`);
    }
    if (input.control === 'human') {
      where.push('t.id IS NOT NULL');
    } else if (input.control === 'agent') {
      where.push('t.id IS NULL');
    }
    const search = input.search?.trim() ?? '';
    if (search) {
      params.push(`%${escapeLike(search)}%`);
      const nameParam = params.length;
      const digits = search.replace(/\D/g, '');
      if (digits.length >= 3) {
        params.push(`%${digits}%`);
        where.push(
          `(c.customer_display_name ILIKE $${nameParam}
            OR c.customer_phone LIKE $${params.length}
            OR c.chat_id LIKE $${params.length})`,
        );
      } else {
        where.push(`c.customer_display_name ILIKE $${nameParam}`);
      }
    }
    const cursor = parseCursor(input.cursor);
    if (cursor) {
      params.push(cursor.at, cursor.id);
      where.push(
        `(c.last_message_at, c.id) < ($${params.length - 1}::timestamptz, $${params.length}::bigint)`,
      );
    }
    params.push(limit + 1);

    const rows = rowsOf<ConversationRow>(
      await this.dataSource.query(
        `SELECT ${CONVERSATION_COLUMNS}
           FROM sales_bot_conversations c
           ${TAKEOVER_JOIN}
          WHERE ${where.join(' AND ')}
          ORDER BY c.last_message_at DESC, c.id DESC
          LIMIT $${params.length}`,
        params,
      ),
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toSummaryRow).filter(isPresent),
      next_cursor:
        rows.length > limit && last?.last_message_cursor
          ? `${last.last_message_cursor}~${last.id}`
          : null,
      summary: await this.summary(companyId),
    };
  }

  /** Chats que esperan respuesta de una persona (contador del menú). */
  async attentionCount(companyId: number): Promise<number> {
    return (await this.summary(companyId)).needs_reply;
  }

  async findOne(companyId: number, id: number): Promise<AgentChatDetail> {
    const conversation = await this.loadConversation(companyId, id);
    const row = toSummaryRow(conversation);
    if (!row) {
      throw notFound();
    }
    return {
      ...row,
      send_via: await this.sendViaOf(companyId, conversation, row.phone),
      orders: await this.ordersOf(companyId, conversation),
    };
  }

  async messages(
    companyId: number,
    id: number,
    input: { before?: number; limit?: number },
  ): Promise<AgentChatMessagesPage> {
    await this.loadConversation(companyId, id);
    const limit = clampLimit(
      input.limit,
      AGENT_CHAT_MESSAGES_DEFAULT_LIMIT,
      AGENT_CHAT_MESSAGES_MAX_LIMIT,
    );
    const params: unknown[] = [String(companyId), String(id)];
    let beforeClause = '';
    if (input.before && input.before > 0) {
      params.push(String(input.before));
      beforeClause = `AND m.id < $${params.length}`;
    }
    params.push(limit + 1);
    const rows = rowsOf<{
      id: string;
      author: MessageAuthor;
      author_user_id: string | null;
      author_name: string | null;
      kind: MessageKind;
      text: string;
      created_at: Date;
      media_path: string | null;
      product_id: string | null;
    }>(
      await this.dataSource.query(
        `SELECT m.id, m.author, m.author_user_id, m.author_name, m.kind, m.text, m.created_at,
                m.media_path, m.product_id
           FROM sales_bot_messages m
          WHERE m.company_id = $1 AND m.conversation_id = $2 ${beforeClause}
          ORDER BY m.id DESC
          LIMIT $${params.length}`,
        params,
      ),
    );
    const page = rows.slice(0, limit);
    const oldest = page[page.length - 1];
    // Las fotos se firman al leer (la URL vence; en la base va la ruta).
    const mediaUrls = new Map<string, string | null>();
    for (const row of page) {
      if (row.kind === 'image' && row.media_path && !mediaUrls.has(row.media_path)) {
        mediaUrls.set(row.media_path, await this.photos.signedUrl(row.media_path, companyId));
      }
    }
    return {
      items: page.reverse().map((row) => ({
        id: Number(row.id),
        author: row.author,
        author_user_id: row.author_user_id ? Number(row.author_user_id) : null,
        author_name: row.author_name,
        kind: row.kind,
        text: row.text,
        created_at: new Date(row.created_at).toISOString(),
        ...(row.kind === 'image'
          ? {
              media_url: row.media_path ? (mediaUrls.get(row.media_path) ?? null) : null,
              product_id: row.product_id ? Number(row.product_id) : null,
            }
          : {}),
      })),
      next_before: rows.length > limit && oldest ? Number(oldest.id) : null,
    };
  }

  /** Una persona toma el chat: el agente calla hasta que lo devuelva. */
  async takeover(companyId: number, id: number, user: ActingUser): Promise<AgentChatDetail> {
    const conversation = await this.loadConversation(companyId, id);
    const channel = takeoverChannelOf(conversation.channel);
    const before = await this.takeovers.getState(companyId, channel, conversation.chat_id);
    await this.takeovers.takeManual(companyId, channel, conversation.chat_id, user);
    const changed = before.mode !== 'manual' || before.taken_by_user_id !== user.userId;
    if (changed) {
      await this.notice(
        companyId,
        conversation,
        `${user.name || 'Una persona'} tomó el control del chat`,
      );
    }
    this.chatLog.notify(companyId, id, 'control');
    return this.findOne(companyId, id);
  }

  /** Devuelve el chat al agente: vuelve a responder desde el próximo mensaje. */
  async release(companyId: number, id: number, user: ActingUser): Promise<AgentChatDetail> {
    const conversation = await this.loadConversation(companyId, id);
    const channel = takeoverChannelOf(conversation.channel);
    const before = await this.takeovers.getState(companyId, channel, conversation.chat_id);
    await this.takeovers.release(companyId, channel, conversation.chat_id);
    if (before.mode !== null) {
      await this.notice(
        companyId,
        conversation,
        `${user.name || 'Una persona'} devolvió el chat al agente`,
      );
    }
    this.chatLog.notify(companyId, id, 'control');
    return this.findOne(companyId, id);
  }

  /**
   * Una persona responde desde la app. Exige que el chat esté en manos de una
   * persona (si no, el agente y la persona se pisarían). Telegram y WhatsApp
   * Cloud salen desde el servidor; WhatsApp por QR lo envía el escritorio y aquí
   * solo se registra. Si el envío falla, no se registra nada.
   */
  async send(
    companyId: number,
    id: number,
    user: ActingUser,
    input: SendAgentChatMessageInput,
  ): Promise<AgentChatMessageView> {
    const conversation = await this.loadConversation(companyId, id);
    const text = input.text?.trim() ?? '';
    if (!text || text.length > AGENT_CHAT_SEND_MAX_LENGTH) {
      throw new ConflictException({
        code: 'AGENT_CHAT_INVALID_MESSAGE',
        message: 'El mensaje está vacío o es demasiado largo.',
      });
    }
    const state = await this.controlOf(companyId, conversation);
    if (state.mode === null) {
      throw new ConflictException({
        code: 'AGENT_CHAT_NOT_IN_HUMAN_CONTROL',
        message: 'Toma el control del chat antes de responder: ahora lo atiende el agente.',
      });
    }

    if (conversation.channel === CHAT_CHANNELS.WHATSAPP_WEB) {
      if (!input.delivered_externally) {
        // Chat abierto por QR en un negocio que ya conectó directo con Meta.
        const phone = toSummaryRow(conversation)?.phone;
        if (phone && (await this.connection.isConnected(companyId))) {
          await this.outbound.sendText(companyId, phone, text);
        } else {
          throw new ConflictException({
            code: 'AGENT_CHAT_SEND_VIA_DESKTOP',
            message: 'Este chat de WhatsApp se responde desde la app de escritorio conectada.',
          });
        }
      }
    } else {
      const sender = this.senders[conversation.channel];
      if (!sender) {
        throw new ConflictException({
          code: 'AGENT_CHAT_CHANNEL_UNAVAILABLE',
          message: 'Todavía no se puede responder desde la app en esta plataforma.',
        });
      }
      await sender(conversation, companyId, text);
    }

    const recorded = await this.chatLog.recordOrThrow({
      companyId,
      channel: conversation.channel,
      chatId: conversation.chat_id,
      author: 'human',
      authorUserId: user.userId,
      authorName: user.name,
      text,
      externalMessageId: input.external_message_id,
    });
    // En la memoria del agente: al devolverle el chat, sabe qué se le dijo.
    if (recorded?.message_id) {
      await this.sessions.append(
        SellerSessionStore.key(companyId, conversation.channel, conversation.chat_id),
        { role: 'assistant', content: text },
      );
    }
    return {
      id: recorded?.message_id ?? 0,
      author: 'human',
      author_user_id: user.userId,
      author_name: user.name,
      kind: 'text',
      text,
      created_at: new Date().toISOString(),
    };
  }

  private async sendTelegram(
    conversation: ConversationRow,
    companyId: number,
    text: string,
  ): Promise<void> {
    const config = await this.botConfig.getTelegramEntity(companyId);
    const token = config?.telegram_token?.trim();
    const isBusiness = conversation.chat_id.startsWith('b:');
    const businessConnectionId = conversation.telegram_business_connection_id ?? undefined;
    if (!token || (isBusiness && !businessConnectionId)) {
      throw channelUnavailable();
    }
    const chatId = isBusiness ? conversation.chat_id.slice(2) : conversation.chat_id;
    const sent = await this.createTelegramClient(token).sendMessage(
      chatId,
      text,
      businessConnectionId,
    );
    if (!sent) {
      throw sendFailed();
    }
  }

  private async sendWhatsappCloud(
    conversation: ConversationRow,
    companyId: number,
    text: string,
  ): Promise<void> {
    const config = await this.botConfig.getEntity(companyId, SALES_BOT_CHANNELS.WHATSAPP);
    if (config?.whatsapp_connected_at) {
      await this.outbound.sendText(companyId, conversation.chat_id, text);
      return;
    }
    const env = this.configService.get<WhatsappConfig>('whatsapp');
    const token = resolveWhatsappToken(config, env);
    const phoneNumberId = config?.whatsapp_phone_number_id?.trim();
    if (!token || !phoneNumberId) {
      throw channelUnavailable();
    }
    const sent = await this.createWhatsappClient(env?.graphApiVersion).sendText({
      phoneNumberId,
      to: conversation.chat_id,
      text,
      token,
    });
    if (!sent) {
      throw sendFailed();
    }
  }

  /** Por dónde sale lo que una persona responde en este chat. */
  private async sendViaOf(
    companyId: number,
    conversation: ConversationRow,
    phone: string | null,
  ): Promise<'server' | 'desktop'> {
    if (conversation.channel !== CHAT_CHANNELS.WHATSAPP_WEB) {
      return 'server';
    }
    return phone && (await this.connection.isConnected(companyId)) ? 'server' : 'desktop';
  }

  /** Fábricas de clientes (se sustituyen en las pruebas). */
  protected createTelegramClient(token: string): TelegramClient {
    return new TelegramClient(token);
  }

  protected createWhatsappClient(apiVersion?: string): WhatsappClient {
    return new WhatsappClient(apiVersion);
  }

  private async notice(
    companyId: number,
    conversation: ConversationRow,
    text: string,
  ): Promise<void> {
    await this.chatLog.record({
      companyId,
      channel: conversation.channel,
      chatId: conversation.chat_id,
      author: 'system',
      kind: 'notice',
      text,
    });
  }

  private controlOf(companyId: number, conversation: ConversationRow): Promise<TakeoverState> {
    return this.takeovers.getState(
      companyId,
      takeoverChannelOf(conversation.channel),
      conversation.chat_id,
    );
  }

  private async summary(companyId: number): Promise<AgentChatsSummary> {
    const rows = rowsOf<{ total: string; human: string; needs_reply: string }>(
      await this.dataSource.query(
        `SELECT count(*) AS total,
                count(t.id) AS human,
                count(*) FILTER (
                  WHERE t.id IS NOT NULL AND c.last_message_author = 'customer'
                ) AS needs_reply
           FROM sales_bot_conversations c
           ${TAKEOVER_JOIN}
          WHERE c.company_id = $1 AND c.last_message_at IS NOT NULL`,
        [String(companyId)],
      ),
    );
    const row = rows[0];
    return {
      total: Number(row?.total ?? 0),
      human: Number(row?.human ?? 0),
      needs_reply: Number(row?.needs_reply ?? 0),
    };
  }

  private async loadConversation(companyId: number, id: number): Promise<ConversationRow> {
    if (!Number.isInteger(id) || id <= 0) {
      throw notFound();
    }
    const rows = rowsOf<ConversationRow>(
      await this.dataSource.query(
        `SELECT ${CONVERSATION_COLUMNS}
           FROM sales_bot_conversations c
           ${TAKEOVER_JOIN}
          WHERE c.company_id = $1 AND c.id = $2`,
        [String(companyId), String(id)],
      ),
    );
    const conversation = rows[0];
    if (!conversation) {
      throw notFound();
    }
    return conversation;
  }

  /** Pedidos que el agente cerró en este chat (los más recientes). */
  private async ordersOf(
    companyId: number,
    conversation: ConversationRow,
  ): Promise<AgentChatOrderChip[]> {
    // El pedido guarda el chat sin el prefijo `b:` de Telegram Business.
    const chatId = conversation.chat_id.replace(/^b:/, '');
    try {
      const rows = rowsOf<{
        id: string;
        reference: string;
        status: string;
        total: string;
        created_at: Date;
      }>(
        await this.dataSource.query(
          `SELECT id, reference, status, total, created_at
             FROM sales_agent_orders
            WHERE company_id = $1 AND channel = $2 AND chat_id = $3
            ORDER BY created_at DESC
            LIMIT 10`,
          [String(companyId), takeoverChannelOf(conversation.channel), chatId],
        ),
      );
      return rows.map((row) => ({
        id: Number(row.id),
        reference: row.reference,
        status: row.status,
        total: Number(row.total),
        created_at: new Date(row.created_at).toISOString(),
      }));
    } catch (error) {
      // Los pedidos son un extra del detalle: sin ellos, el chat igual se ve.
      this.logger.warn({ err: error, companyId }, 'No se pudieron cargar los pedidos del chat.');
      return [];
    }
  }
}

const toSummaryRow = (row: ConversationRow): AgentChatSummaryRow | null => {
  const platform = platformOfChannel(row.channel);
  if (!platform) {
    return null;
  }
  const control: AgentChatControl = row.control_mode
    ? {
        mode: row.control_mode,
        paused_until: row.paused_until ? new Date(row.paused_until).toISOString() : null,
        taken_by_user_id: row.taken_by_user_id ? Number(row.taken_by_user_id) : null,
        taken_by_name: row.taken_by_name,
      }
    : { mode: null, paused_until: null, taken_by_user_id: null, taken_by_name: null };
  return {
    id: Number(row.id),
    platform,
    channel: row.channel,
    chat_id: row.chat_id,
    display_name: row.customer_display_name,
    phone: row.customer_phone ?? phoneFromChatId(row.chat_id, row.channel),
    channel_account: row.channel_account,
    last_message:
      row.last_message_at && row.last_message_author
        ? {
            preview: row.last_message_preview ?? '',
            author: row.last_message_author,
            at: new Date(row.last_message_at).toISOString(),
          }
        : null,
    control,
    needs_reply: control.mode !== null && row.last_message_author === 'customer',
  };
};

/** Teléfono deducible del id del chat de WhatsApp (no de un `@lid`). */
export const phoneFromChatId = (chatId: string, channel: string): string | null => {
  if (channel === CHAT_CHANNELS.WHATSAPP_CLOUD) {
    return /^\d{7,20}$/.test(chatId) ? chatId : null;
  }
  if (channel === CHAT_CHANNELS.WHATSAPP_WEB) {
    const match = /^(\d{7,20})(?::\d+)?@s\.whatsapp\.net$/.exec(chatId);
    return match ? match[1] : null;
  }
  return null;
};

/** `timestamptz::text` de Postgres, p. ej. `2026-12-07 08:10:13.123456-05`. */
const POSTGRES_TIMESTAMPTZ =
  /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)$/;

/** Cursor `"<last_message_at como texto de Postgres>~<id>"`. */
export const parseCursor = (cursor?: string): { at: string; id: string } | null => {
  if (!cursor) {
    return null;
  }
  const separator = cursor.lastIndexOf('~');
  if (separator <= 0) {
    return null;
  }
  const at = cursor.slice(0, separator);
  const id = cursor.slice(separator + 1);
  if (!/^\d+$/.test(id) || !POSTGRES_TIMESTAMPTZ.test(at)) {
    return null;
  }
  return { at, id };
};

const clampLimit = (value: number | undefined, fallback: number, max: number): number => {
  if (!value || !Number.isFinite(value) || value < 1) {
    return fallback;
  }
  return Math.min(Math.floor(value), max);
};

const escapeLike = (value: string): string => value.replace(/[\\%_]/g, (char) => `\\${char}`);

const isPresent = <T>(value: T | null): value is T => value !== null;

const notFound = (): NotFoundException =>
  new NotFoundException({ code: 'AGENT_CHAT_NOT_FOUND', message: 'Ese chat no existe.' });

const channelUnavailable = (): ConflictException =>
  new ConflictException({
    code: 'AGENT_CHAT_CHANNEL_UNAVAILABLE',
    message: 'El canal de este chat no está configurado para responder desde la app.',
  });

const sendFailed = (): BadGatewayException =>
  new BadGatewayException({
    code: 'AGENT_CHAT_SEND_FAILED',
    message: 'No se pudo entregar el mensaje. Inténtalo de nuevo.',
  });

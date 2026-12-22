import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleInit,
} from '@nestjs/common';
import { DataSource } from 'typeorm';

import { ProductImageStorageService } from '@/modules/product-images/product-image-storage.service';
import { PushNotificationsService } from '@/modules/push-notifications/push-notifications.service';
import type { AuthUser } from '@/common/types/jwt-payload.type';
import { PresenceTracker } from '@/modules/realtime/presence.tracker';
import { RealtimeGateway } from '@/modules/realtime/realtime.gateway';

import { ChatFileUrlSigner } from './internal/chat-file-url';
import { chatObjectName, validateChatFile, type UploadedChatFile } from './internal/chat-file';
import { notExpired, TEAM_THREAD_MAX_REPLIES } from './team-chat.constants';
import {
  SharedDocumentsReader,
  type SharedDocumentCard,
  type SharedDocumentKind,
  type StoredSharedDocument,
} from './internal/shared-documents';
import {
  TeamDirectoryReader,
  type TeamDirectory,
  type TeamMember,
  CROSS_BRANCH_SETTING,
  visibleTeam,
} from './internal/team-directory';

export const TEAM_CHAT_CHANGED_EVENT = 'team-chat:changed';
export const TEAM_MESSAGES_PAGE_SIZE = 50;
const PREVIEW_LENGTH = 140;
export const TEAM_FILES_PAGE_SIZE = 60;
export const TEAM_SEARCH_LIMIT = 50;
export const DELETED_MESSAGE_TEXT = 'Mensaje eliminado por el usuario';

export interface TeamMessageView {
  id: number;
  body: string;
  sender_user_id: number;
  client_message_id: string;
  created_at: string;
  /** Borrado por quien lo escribió: llega sin texto ni adjunto. */
  deleted: boolean;
  attachment: { name: string; mime: string; size: number; url: string } | null;
  /** Factura compartida: lo justo para pintar la tarjeta. */
  document: SharedDocumentCard | null;
  /** Si es una respuesta, el mensaje que abrió el hilo. */
  thread_root_id: number | null;
  /** En el mensaje original: cómo va su hilo. `null` si nadie ha respondido. */
  thread: TeamThreadSummary | null;
}

export interface TeamThreadSummary {
  reply_count: number;
  unread_count: number;
  last_reply_at: string;
}

export interface TeamThreadView {
  root: TeamMessageView;
  replies: TeamMessageView[];
  /** Hasta dónde leyó la otra persona ESTE hilo. */
  peer_last_read_id: number;
  peer_last_delivered_id: number;
}

export interface TeamContactView extends TeamMember {
  last_message: { preview: string; created_at: string; from_me: boolean } | null;
  unread_count: number;
  is_online: boolean;
  /** Desde cuándo está en línea (si lo está) o desde cuándo no (si se sabe). */
  presence_since: string | null;
}

export interface TeamMessagesPage {
  messages: TeamMessageView[];
  has_more: boolean;
  /** Hasta dónde leyó la otra persona (para "Visto"). */
  peer_last_read_id: number;
  /** Hasta dónde le llegó a su app (doble check). */
  peer_last_delivered_id: number;
  /** Mensajes cuyo hilo tiene respuestas sin leer, del más reciente al más antiguo. */
  unread_thread_ids: number[];
}

export interface TeamFilesPage {
  /** Mensajes con adjunto, del más reciente al más antiguo. */
  files: TeamMessageView[];
  has_more: boolean;
}

export interface TeamSearchResult {
  /** Coincidencias, de la más reciente a la más antigua. */
  messages: TeamMessageView[];
  has_more: boolean;
}

/** Minúsculas y sin tildes, para comparar "cafe" con "Café". */
const fold = (expression: string): string =>
  `translate(lower(${expression}), 'áàäâãéèëêíìïîóòöôõúùüûñç', 'aaaaaeeeeiiiiooooouuuunc')`;

interface MessageRow {
  id: string;
  conversation_id: string;
  sender_user_id: string;
  body: string;
  client_message_id: string;
  created_at: Date;
  deleted_at: Date | null;
  attachment_path: string | null;
  attachment_name: string | null;
  attachment_mime: string | null;
  attachment_size: number | null;
  shared_document: StoredSharedDocument | null;
  thread_root_id: string | null;
}

interface SummaryRow {
  conversation_id: string;
  peer_user_id: string;
  body: string;
  deleted_at: Date | null;
  attachment_name: string | null;
  attachment_mime: string | null;
  shared_document: StoredSharedDocument | null;
  thread_root_id: string | null;
  incoming_id: string | null;
  delivered_id: string;
  sender_user_id: string;
  created_at: Date;
  unread_count: string;
}

interface PresenceRow {
  id: string;
  online_since: Date | null;
  last_seen_at: Date | null;
}

/**
 * En línea: desde que entró. Fuera: desde que salió; si el servidor cayó sin
 * anotarlo, lo último que se sabe es cuándo había entrado.
 */
const presenceSince = (online: boolean, row?: PresenceRow): string | null => {
  if (online) {
    return row?.online_since?.toISOString() ?? null;
  }
  const known = [row?.last_seen_at, row?.online_since].filter((date): date is Date => !!date);
  if (known.length === 0) {
    return null;
  }
  return new Date(Math.max(...known.map((date) => date.getTime()))).toISOString();
};

const MESSAGE_COLUMNS = `id, conversation_id, sender_user_id, body, client_message_id, created_at,
  deleted_at, attachment_path, attachment_name, attachment_mime, attachment_size, shared_document,
  thread_root_id`;

/** Una respuesta solo vive mientras viva el mensaje que abrió su hilo. */
const threadAlive = (alias: string): string =>
  `(${alias}.thread_root_id IS NULL OR EXISTS (SELECT 1 FROM team_messages root
     WHERE root.id = ${alias}.thread_root_id AND ${notExpired('root.created_at')}))`;

const DOCUMENT_LABEL = {
  SALE: 'Venta',
  ORDER: 'Pedido',
  CREDIT: 'Crédito',
  PURCHASE: 'Compra',
} as const;

/** La tarjeta, sin el dato interno de la sucursal. */
const cardOf = (stored: StoredSharedDocument | null): SharedDocumentCard | null => {
  if (!stored) {
    return null;
  }
  const { company_id: _company, ...card } = stored;
  return card;
};

export interface TeamChatSettings {
  cross_branch_enabled: boolean;
  can_edit: boolean;
}

const isOwner = (actor: AuthUser): boolean => actor.type === 'owner' || actor.type === 'superadmin';

/** Lo que se lee en la lista de chats. */
const previewOf = (row: SummaryRow): string => {
  const text = contentPreview(row);
  return row.thread_root_id ? `En hilo: ${text}`.slice(0, PREVIEW_LENGTH) : text;
};

const contentPreview = (
  row: Pick<
    SummaryRow,
    'body' | 'deleted_at' | 'attachment_name' | 'attachment_mime' | 'shared_document'
  >,
): string => {
  if (row.deleted_at) {
    return DELETED_MESSAGE_TEXT;
  }
  if (row.shared_document) {
    const { kind, number, party_name } = row.shared_document;
    return `${DOCUMENT_LABEL[kind]} ${number} · ${party_name}`.slice(0, PREVIEW_LENGTH);
  }
  if (!row.attachment_name) {
    return row.body.slice(0, PREVIEW_LENGTH);
  }
  const kind = row.attachment_mime?.startsWith('image/') ? 'Foto' : 'Archivo';
  return `${kind}: ${row.body || row.attachment_name}`.slice(0, PREVIEW_LENGTH);
};

@Injectable()
export class TeamChatService implements OnModuleInit {
  private readonly logger = new Logger(TeamChatService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly directory: TeamDirectoryReader,
    private readonly realtime: RealtimeGateway,
    private readonly presence: PresenceTracker,
    private readonly storage: ProductImageStorageService,
    private readonly files: ChatFileUrlSigner,
    private readonly documents: SharedDocumentsReader,
    private readonly push: PushNotificationsService,
  ) {}

  private view(row: MessageRow): TeamMessageView {
    const deleted = row.deleted_at !== null;
    return {
      id: Number(row.id),
      body: deleted ? '' : row.body,
      sender_user_id: Number(row.sender_user_id),
      client_message_id: row.client_message_id,
      created_at: row.created_at.toISOString(),
      deleted,
      document: deleted ? null : cardOf(row.shared_document),
      thread_root_id: row.thread_root_id === null ? null : Number(row.thread_root_id),
      thread: null,
      attachment:
        deleted || !row.attachment_path
          ? null
          : {
              name: row.attachment_name ?? 'archivo',
              mime: row.attachment_mime ?? 'application/octet-stream',
              size: Number(row.attachment_size ?? 0),
              url: this.files.buildPath(Number(row.id)),
            },
    };
  }

  /** ¿Ya vio el aviso de que los mensajes viven 90 días? */
  async noticeAccepted(userId: number): Promise<boolean> {
    const [row] = await this.dataSource.query<{ team_chat_notice_at: Date | null }[]>(
      'SELECT team_chat_notice_at FROM users WHERE id = $1',
      [userId],
    );
    return Boolean(row?.team_chat_notice_at);
  }

  async acceptNotice(userId: number): Promise<void> {
    await this.dataSource.query(
      'UPDATE users SET team_chat_notice_at = COALESCE(team_chat_notice_at, now()) WHERE id = $1',
      [userId],
    );
  }

  onModuleInit(): void {
    this.presence.onChange(({ user_id, company_id }) => {
      void this.announcePresence(user_id, company_id);
    });
  }

  /** Alguien entró o salió: su equipo refresca la lista. */
  private async announcePresence(userId: number, companyId: number): Promise<void> {
    try {
      const team = await this.directory.read(companyId);
      const visible = team && visibleTeam(team, userId);
      if (!visible) {
        return;
      }
      this.notify(
        visible.members.map((member) => member.user_id).filter((id) => id !== userId),
        { from_user_id: userId, reason: 'presence' },
      );
    } catch (error) {
      this.logger.warn({ err: error }, 'No se pudo avisar la presencia.');
    }
  }

  /** Los demás miembros, con el chat más reciente primero y el resto por nombre. */
  async contacts(companyId: number, userId: number): Promise<TeamContactView[]> {
    const team = await this.teamFor(companyId, userId);
    const allRows = await this.dataSource.query<SummaryRow[]>(
      `SELECT c.id AS conversation_id,
              CASE WHEN c.user_low_id = $2 THEN c.user_high_id ELSE c.user_low_id END AS peer_user_id,
              m.body, m.sender_user_id, m.created_at, m.deleted_at,
              m.attachment_name, m.attachment_mime, m.shared_document, m.thread_root_id,
              COALESCE(r.last_delivered_message_id, 0) AS delivered_id,
              (SELECT max(i.id) FROM team_messages i
                WHERE i.conversation_id = c.id AND i.sender_user_id <> $2) AS incoming_id,
              (SELECT count(*) FROM team_messages u
                WHERE u.conversation_id = c.id AND u.sender_user_id <> $2
                  AND u.deleted_at IS NULL AND ${notExpired('u.created_at')}
                  AND u.id > COALESCE(CASE WHEN u.thread_root_id IS NULL
                        THEN r.last_read_message_id
                        ELSE (SELECT t.last_read_message_id FROM team_thread_reads t
                               WHERE t.root_message_id = u.thread_root_id AND t.user_id = $2)
                      END, 0)
                  AND ${threadAlive('u')}) AS unread_count
         FROM team_conversations c
         JOIN team_messages m ON m.id = c.last_message_id
         LEFT JOIN team_conversation_reads r ON r.conversation_id = c.id AND r.user_id = $2
        WHERE c.company_id = $1 AND (c.user_low_id = $2 OR c.user_high_id = $2)
          AND ${notExpired('m.created_at')}`,
      [team.root_company_id, userId],
    );
    // Conversaciones con quien ya no se ve: ni se listan ni cuentan.
    const visible = new Set(team.members.map((member) => member.user_id));
    const rows = allRows.filter((row) => visible.has(Number(row.peer_user_id)));
    // La app de esta persona ya los tiene: a quien escribió le sale el doble check.
    await this.markDelivered(team.root_company_id, userId, rows);
    const byPeer = new Map(rows.map((row) => [Number(row.peer_user_id), row]));
    const times = await this.dataSource.query<PresenceRow[]>(
      'SELECT id, online_since, last_seen_at FROM users WHERE id = ANY($1::bigint[])',
      [team.members.map((member) => member.user_id)],
    );
    const timesById = new Map(times.map((row) => [Number(row.id), row]));

    return team.members
      .filter((member) => member.user_id !== userId)
      .map((member): TeamContactView => {
        const row = byPeer.get(member.user_id);
        const online = this.presence.isOnline(member.user_id);
        const time = timesById.get(member.user_id);
        return {
          ...member,
          is_online: online,
          presence_since: presenceSince(online, time),
          unread_count: row ? Number(row.unread_count) : 0,
          last_message: row
            ? {
                preview: previewOf(row),
                created_at: row.created_at.toISOString(),
                from_me: Number(row.sender_user_id) === userId,
              }
            : null,
        };
      })
      .sort((a, b) => {
        const at = a.last_message?.created_at ?? '';
        const bt = b.last_message?.created_at ?? '';
        return at === bt ? a.name.localeCompare(b.name, 'es') : bt.localeCompare(at);
      });
  }

  async unreadCount(companyId: number, userId: number): Promise<number> {
    const contacts = await this.contacts(companyId, userId);
    return contacts.reduce((total, contact) => total + contact.unread_count, 0);
  }

  async messages(
    companyId: number,
    userId: number,
    peerId: number,
    beforeId?: number,
  ): Promise<TeamMessagesPage> {
    const team = await this.teamFor(companyId, userId, peerId);
    const conversationId = await this.findConversation(team.root_company_id, userId, peerId);
    if (conversationId === null) {
      return {
        messages: [],
        has_more: false,
        peer_last_read_id: 0,
        peer_last_delivered_id: 0,
        unread_thread_ids: [],
      };
    }
    const rows = await this.dataSource.query<MessageRow[]>(
      `SELECT ${MESSAGE_COLUMNS} FROM team_messages
        WHERE conversation_id = $1 AND ($2::bigint IS NULL OR id < $2)
          AND thread_root_id IS NULL
          AND ${notExpired('created_at')}
        ORDER BY id DESC
        LIMIT ${TEAM_MESSAGES_PAGE_SIZE + 1}`,
      [conversationId, beforeId ?? null],
    );
    const reads = await this.dataSource.query<
      { last_read_message_id: string; last_delivered_message_id: string }[]
    >(
      `SELECT last_read_message_id, last_delivered_message_id FROM team_conversation_reads
        WHERE conversation_id = $1 AND user_id = $2`,
      [conversationId, peerId],
    );
    return {
      messages: await this.withThreads(rows.slice(0, TEAM_MESSAGES_PAGE_SIZE).reverse(), userId),
      has_more: rows.length > TEAM_MESSAGES_PAGE_SIZE,
      peer_last_read_id: Number(reads[0]?.last_read_message_id ?? 0),
      peer_last_delivered_id: Number(reads[0]?.last_delivered_message_id ?? 0),
      unread_thread_ids: await this.unreadThreads(conversationId, userId),
    };
  }

  /** Aunque el mensaje original ya no esté cargado, su hilo se puede abrir. */
  private async unreadThreads(conversationId: string, userId: number): Promise<number[]> {
    const rows = await this.dataSource.query<{ thread_root_id: string }[]>(
      `SELECT m.thread_root_id FROM team_messages m
         LEFT JOIN team_thread_reads t
           ON t.root_message_id = m.thread_root_id AND t.user_id = $2
        WHERE m.conversation_id = $1 AND m.thread_root_id IS NOT NULL
          AND m.sender_user_id <> $2 AND m.deleted_at IS NULL
          AND m.id > COALESCE(t.last_read_message_id, 0)
          AND ${notExpired('m.created_at')} AND ${threadAlive('m')}
        GROUP BY m.thread_root_id
        ORDER BY max(m.id) DESC`,
      [conversationId, userId],
    );
    return rows.map((row) => Number(row.thread_root_id));
  }

  /** Las fotos y archivos que siguen disponibles en ESTE chat. */
  async sharedFiles(
    companyId: number,
    userId: number,
    peerId: number,
    beforeId?: number,
  ): Promise<TeamFilesPage> {
    const team = await this.teamFor(companyId, userId, peerId);
    const conversationId = await this.findConversation(team.root_company_id, userId, peerId);
    if (conversationId === null) {
      return { files: [], has_more: false };
    }
    const rows = await this.dataSource.query<MessageRow[]>(
      `SELECT ${MESSAGE_COLUMNS} FROM team_messages
        WHERE conversation_id = $1 AND ($2::bigint IS NULL OR id < $2)
          AND attachment_path IS NOT NULL AND deleted_at IS NULL
          AND ${notExpired('created_at')} AND ${threadAlive('team_messages')}
        ORDER BY id DESC
        LIMIT ${TEAM_FILES_PAGE_SIZE + 1}`,
      [conversationId, beforeId ?? null],
    );
    return {
      files: rows.slice(0, TEAM_FILES_PAGE_SIZE).map((row) => this.view(row)),
      has_more: rows.length > TEAM_FILES_PAGE_SIZE,
    };
  }

  /**
   * Busca en el texto y en el nombre del adjunto. `strpos` y no `LIKE`: así "%"
   * o "_" se buscan tal cual.
   */
  async search(
    companyId: number,
    userId: number,
    peerId: number,
    term: string,
  ): Promise<TeamSearchResult> {
    const team = await this.teamFor(companyId, userId, peerId);
    const conversationId = await this.findConversation(team.root_company_id, userId, peerId);
    if (conversationId === null) {
      return { messages: [], has_more: false };
    }
    const rows = await this.dataSource.query<MessageRow[]>(
      `SELECT ${MESSAGE_COLUMNS} FROM team_messages
        WHERE conversation_id = $1 AND deleted_at IS NULL
          AND ${notExpired('created_at')} AND ${threadAlive('team_messages')}
          AND (strpos(${fold('body')}, ${fold('$2::text')}) > 0
            OR strpos(${fold("coalesce(attachment_name, '')")}, ${fold('$2::text')}) > 0
            OR strpos(${fold("coalesce(shared_document->>'number', '') || ' ' || coalesce(shared_document->>'party_name', '')")}, ${fold('$2::text')}) > 0)
        ORDER BY id DESC
        LIMIT ${TEAM_SEARCH_LIMIT + 1}`,
      [conversationId, term],
    );
    return {
      messages: rows.slice(0, TEAM_SEARCH_LIMIT).map((row) => this.view(row)),
      has_more: rows.length > TEAM_SEARCH_LIMIT,
    };
  }

  async send(
    companyId: number,
    userId: number,
    peerId: number,
    input: {
      body?: string;
      client_message_id: string;
      document?: { kind: SharedDocumentKind; id: number };
      thread_root_id?: number;
    },
    upload?: UploadedChatFile,
    actor?: AuthUser,
  ): Promise<TeamMessageView> {
    const team = await this.teamFor(companyId, userId, peerId);
    const body = input.body ?? '';
    if (input.document && (upload || !actor)) {
      throw new BadRequestException({
        message: 'Envía la factura sin archivos adjuntos.',
        payload: { code: 'INVALID_SHARE' },
      });
    }
    // La foto se arma en el servidor y valida que quien envía pueda verla.
    const shared = input.document
      ? await this.documents.snapshot(actor!, companyId, input.document)
      : null;
    if (!body && !upload && !shared) {
      throw new BadRequestException({
        message: 'Escribe un mensaje o adjunta un archivo.',
        payload: { code: 'EMPTY_MESSAGE' },
      });
    }
    const rootId = input.thread_root_id ?? null;
    if (rootId !== null) {
      await this.assertCanReply(team.root_company_id, userId, peerId, rootId, input);
    }
    // El archivo sube ANTES de la transacción; si algo falla después, se borra.
    const attachment = upload
      ? await this.storeFile(team.root_company_id, userId, input, upload)
      : null;
    // Un reintento de algo ya guardado no vuelve a sonar en el teléfono.
    let is_new = false;
    const [low, high] = userId < peerId ? [userId, peerId] : [peerId, userId];

    const save = this.dataSource.transaction(async (manager) => {
      // El DO UPDATE sin cambios hace que RETURNING devuelva la fila existente.
      const [conversation] = await manager.query<{ id: string }[]>(
        `INSERT INTO team_conversations (company_id, user_low_id, user_high_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (company_id, user_low_id, user_high_id)
         DO UPDATE SET company_id = EXCLUDED.company_id
         RETURNING id`,
        [team.root_company_id, low, high],
      );
      const inserted = await manager.query<MessageRow[]>(
        `INSERT INTO team_messages (company_id, conversation_id, sender_user_id, body,
           client_message_id, attachment_path, attachment_name, attachment_mime, attachment_size,
           shared_document, thread_root_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (sender_user_id, client_message_id) DO NOTHING
         RETURNING ${MESSAGE_COLUMNS}`,
        [
          team.root_company_id,
          conversation.id,
          userId,
          body,
          input.client_message_id,
          attachment?.path ?? null,
          attachment?.name ?? null,
          attachment?.mime ?? null,
          attachment?.size ?? null,
          shared ? JSON.stringify(shared) : null,
          rootId,
        ],
      );
      if (!inserted[0]) {
        const [existing] = await manager.query<MessageRow[]>(
          `SELECT ${MESSAGE_COLUMNS} FROM team_messages
            WHERE sender_user_id = $1 AND client_message_id = $2`,
          [userId, input.client_message_id],
        );
        if (String(existing.conversation_id) !== String(conversation.id)) {
          throw new ConflictException({
            message: 'Ese mensaje ya se envió en otro chat.',
            code: 'CLIENT_MESSAGE_ID_REUSED',
          });
        }
        return existing;
      }
      is_new = true;
      await manager.query(
        `UPDATE team_conversations
            SET last_message_id = GREATEST(COALESCE(last_message_id, 0), $2)
          WHERE id = $1`,
        [conversation.id, inserted[0].id],
      );
      // Quien escribe ya leyó lo anterior (del hilo, si es una respuesta).
      if (rootId === null) {
        await this.upsertRead(
          manager,
          team.root_company_id,
          conversation.id,
          userId,
          inserted[0].id,
        );
      } else {
        await this.upsertThreadRead(manager, team.root_company_id, rootId, userId, inserted[0].id);
      }
      return inserted[0];
    });

    let message: MessageRow;
    try {
      message = await save;
    } catch (error) {
      if (attachment) {
        await this.storage.remove(attachment.path);
      }
      throw error;
    }
    // Reintento que ya estaba guardado: la copia recién subida sobra.
    if (attachment && message.attachment_path !== attachment.path) {
      await this.storage.remove(attachment.path);
    }

    this.notify([userId, peerId], {
      from_user_id: userId,
      to_user_id: peerId,
      reason: 'message',
      message_id: Number(message.id),
      thread_root_id: rootId,
    });
    if (is_new) {
      // Sin esperar: el mensaje ya está guardado y el aviso no lo puede tumbar.
      void this.push.notifyTeamMessage({
        recipient_user_id: peerId,
        sender_user_id: userId,
        sender_name: team.members.find((member) => member.user_id === userId)?.name ?? 'Chats',
        preview: `${rootId === null ? '' : 'En hilo: '}${contentPreview(message)}`,
        thread_root_id: rootId,
      });
    }
    return this.view(message);
  }

  /** El mensaje original y todas sus respuestas. */
  async thread(
    companyId: number,
    userId: number,
    peerId: number,
    rootId: number,
  ): Promise<TeamThreadView> {
    const team = await this.teamFor(companyId, userId, peerId);
    const { conversationId, root } = await this.findRoot(
      team.root_company_id,
      userId,
      peerId,
      rootId,
    );
    const replies = await this.dataSource.query<MessageRow[]>(
      `SELECT ${MESSAGE_COLUMNS} FROM team_messages
        WHERE conversation_id = $1 AND thread_root_id = $2 AND ${notExpired('created_at')}
        ORDER BY id`,
      [conversationId, rootId],
    );
    const [rootView] = await this.withThreads([root], userId);
    const [read] = await this.dataSource.query<{ last_read_message_id: string }[]>(
      `SELECT last_read_message_id FROM team_thread_reads
        WHERE root_message_id = $1 AND user_id = $2`,
      [rootId, peerId],
    );
    const [delivered] = await this.dataSource.query<{ last_delivered_message_id: string }[]>(
      `SELECT last_delivered_message_id FROM team_conversation_reads
        WHERE conversation_id = $1 AND user_id = $2`,
      [conversationId, peerId],
    );
    return {
      root: rootView,
      replies: replies.map((row) => this.view(row)),
      peer_last_read_id: Number(read?.last_read_message_id ?? 0),
      peer_last_delivered_id: Number(delivered?.last_delivered_message_id ?? 0),
    };
  }

  async markThreadRead(
    companyId: number,
    userId: number,
    peerId: number,
    rootId: number,
    upToId: number,
  ): Promise<void> {
    const team = await this.teamFor(companyId, userId, peerId);
    const { conversationId } = await this.findRoot(team.root_company_id, userId, peerId, rootId);
    // Nunca más allá de lo que existe en ESTE hilo.
    const [row] = await this.dataSource.query<{ id: string | null }[]>(
      `SELECT max(id) AS id FROM team_messages
        WHERE conversation_id = $1 AND thread_root_id = $2 AND id <= $3`,
      [conversationId, rootId, upToId],
    );
    if (!row?.id) {
      return;
    }
    await this.upsertThreadRead(this.dataSource, team.root_company_id, rootId, userId, row.id);
    this.notify([userId, peerId], { from_user_id: userId, to_user_id: peerId, reason: 'read' });
  }

  /** El mensaje que abre un hilo de ESTE chat; las respuestas no abren otro. */
  private async findRoot(
    rootCompanyId: number,
    userId: number,
    peerId: number,
    rootId: number,
  ): Promise<{ conversationId: string; root: MessageRow }> {
    const conversationId = await this.findConversation(rootCompanyId, userId, peerId);
    const [root] = conversationId
      ? await this.dataSource.query<MessageRow[]>(
          `SELECT ${MESSAGE_COLUMNS} FROM team_messages
            WHERE id = $1 AND conversation_id = $2 AND thread_root_id IS NULL
              AND ${notExpired('created_at')}`,
          [rootId, conversationId],
        )
      : [];
    if (!conversationId || !root) {
      throw new NotFoundException({
        message: 'Ese mensaje ya no está disponible.',
        payload: { code: 'TEAM_THREAD_NOT_FOUND' },
      });
    }
    return { conversationId, root };
  }

  private async assertCanReply(
    rootCompanyId: number,
    userId: number,
    peerId: number,
    rootId: number,
    input: { client_message_id: string },
  ): Promise<void> {
    const { root } = await this.findRoot(rootCompanyId, userId, peerId, rootId);
    const [counts] = await this.dataSource.query<{ total: string; live: string; sent: string }[]>(
      `SELECT count(*) AS total,
              count(*) FILTER (WHERE deleted_at IS NULL) AS live,
              count(*) FILTER (WHERE sender_user_id = $2 AND client_message_id = $3) AS sent
         FROM team_messages WHERE thread_root_id = $1`,
      [rootId, userId, input.client_message_id],
    );
    // Reintento de algo ya guardado: que siga devolviendo lo mismo.
    if (Number(counts.sent) > 0) {
      return;
    }
    if (root.deleted_at && Number(counts.live) === 0) {
      throw new BadRequestException({
        message: 'No se puede abrir un hilo en un mensaje eliminado.',
        payload: { code: 'TEAM_THREAD_DELETED_ROOT' },
      });
    }
    if (Number(counts.total) >= TEAM_THREAD_MAX_REPLIES) {
      throw new BadRequestException({
        message: 'Este hilo llegó a su límite de respuestas.',
        payload: { code: 'TEAM_THREAD_FULL' },
      });
    }
  }

  /** Vistas de los mensajes originales con el resumen de su hilo. */
  private async withThreads(rows: MessageRow[], userId: number): Promise<TeamMessageView[]> {
    const views = rows.map((row) => this.view(row));
    if (views.length === 0) {
      return views;
    }
    const summaries = await this.dataSource.query<
      { thread_root_id: string; reply_count: string; unread_count: string; last_reply_at: Date }[]
    >(
      `SELECT m.thread_root_id,
              count(*) AS reply_count,
              count(*) FILTER (WHERE m.sender_user_id <> $2
                AND m.id > COALESCE(t.last_read_message_id, 0)) AS unread_count,
              max(m.created_at) AS last_reply_at
         FROM team_messages m
         LEFT JOIN team_thread_reads t
           ON t.root_message_id = m.thread_root_id AND t.user_id = $2
        WHERE m.thread_root_id = ANY($1::bigint[]) AND m.deleted_at IS NULL
          AND ${notExpired('m.created_at')}
        GROUP BY m.thread_root_id`,
      [views.map((view) => view.id), userId],
    );
    const byRoot = new Map(summaries.map((row) => [Number(row.thread_root_id), row]));
    return views.map((view) => {
      const summary = byRoot.get(view.id);
      return summary
        ? {
            ...view,
            thread: {
              reply_count: Number(summary.reply_count),
              unread_count: Number(summary.unread_count),
              last_reply_at: summary.last_reply_at.toISOString(),
            },
          }
        : view;
    });
  }

  private async upsertThreadRead(
    runner: { query: DataSource['query'] },
    rootCompanyId: number,
    rootId: number,
    userId: number,
    messageId: string,
  ): Promise<void> {
    await runner.query(
      `INSERT INTO team_thread_reads (company_id, root_message_id, user_id, last_read_message_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (root_message_id, user_id)
       DO UPDATE SET last_read_message_id =
         GREATEST(team_thread_reads.last_read_message_id, EXCLUDED.last_read_message_id)`,
      [rootCompanyId, rootId, userId, messageId],
    );
  }

  /**
   * Borrado lógico: la fila se conserva y el chat ya no la muestra. Si el adjunto
   * es una IMAGEN, además sale del bucket; los PDF y Excel se conservan.
   */
  async remove(
    companyId: number,
    userId: number,
    peerId: number,
    messageId: number,
  ): Promise<void> {
    const team = await this.teamFor(companyId, userId, peerId);
    const conversationId = await this.findConversation(team.root_company_id, userId, peerId);
    const rows = conversationId
      ? await this.dataSource.query<
          { attachment_path: string | null; attachment_mime: string | null }[]
        >(
          `SELECT attachment_path, attachment_mime FROM team_messages
            WHERE id = $1 AND conversation_id = $2 AND sender_user_id = $3`,
          [messageId, conversationId, userId],
        )
      : [];
    if (rows.length === 0) {
      throw new NotFoundException({
        message: 'Solo puedes eliminar tus propios mensajes.',
        payload: { code: 'TEAM_MESSAGE_NOT_FOUND' },
      });
    }
    await this.dataSource.query(
      'UPDATE team_messages SET deleted_at = COALESCE(deleted_at, now()) WHERE id = $1',
      [messageId],
    );
    const [{ attachment_path, attachment_mime }] = rows;
    if (attachment_path && attachment_mime?.startsWith('image/')) {
      // Nunca lanza: si el bucket falla, la limpieza de 90 días lo vuelve a intentar.
      await this.storage.remove(attachment_path);
    }
    // Con el id: la app lo tacha aunque sea antiguo y no vuelva a pedirlo.
    this.notify([userId, peerId], {
      from_user_id: userId,
      to_user_id: peerId,
      reason: 'deleted',
      message_id: messageId,
    });
  }

  private async storeFile(
    rootId: number,
    userId: number,
    input: { client_message_id: string },
    upload: UploadedChatFile,
  ): Promise<{ path: string; name: string; mime: string; size: number }> {
    const file = validateChatFile(upload);
    const path = chatObjectName(rootId, file.extension);
    await this.storage.upload({
      objectName: path,
      buffer: file.buffer,
      contentType: file.mime,
      metadata: { sender_user_id: String(userId), client_message_id: input.client_message_id },
    });
    return { path, name: file.name, mime: file.mime, size: file.size };
  }

  private async markDelivered(rootId: number, userId: number, rows: SummaryRow[]): Promise<void> {
    for (const row of rows) {
      if (!row.incoming_id || Number(row.incoming_id) <= Number(row.delivered_id)) {
        continue;
      }
      await this.dataSource.query(
        `INSERT INTO team_conversation_reads
           (company_id, conversation_id, user_id, last_delivered_message_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (conversation_id, user_id)
         DO UPDATE SET last_delivered_message_id = GREATEST(
           team_conversation_reads.last_delivered_message_id, EXCLUDED.last_delivered_message_id)`,
        [rootId, row.conversation_id, userId, row.incoming_id],
      );
      this.notify([Number(row.peer_user_id)], { from_user_id: userId, reason: 'receipt' });
    }
  }

  async markRead(companyId: number, userId: number, peerId: number, upToId: number): Promise<void> {
    const team = await this.teamFor(companyId, userId, peerId);
    const conversationId = await this.findConversation(team.root_company_id, userId, peerId);
    if (conversationId === null) {
      return;
    }
    // Nunca más allá de lo que existe en ESTE chat.
    const [row] = await this.dataSource.query<{ id: string | null }[]>(
      'SELECT max(id) AS id FROM team_messages WHERE conversation_id = $1 AND id <= $2',
      [conversationId, upToId],
    );
    if (!row?.id) {
      return;
    }
    await this.upsertRead(this.dataSource, team.root_company_id, conversationId, userId, row.id);
    this.notify([userId, peerId], { from_user_id: userId, to_user_id: peerId, reason: 'read' });
  }

  /** La organización, validando que quien pide (y el destinatario) pertenezcan. */
  async settings(actor: AuthUser, companyId: number): Promise<TeamChatSettings> {
    const team = await this.teamFor(companyId, actor.user_id);
    return { cross_branch_enabled: team.cross_branch, can_edit: isOwner(actor) };
  }

  /** Solo el dueño decide si los empleados ven a otras sucursales. */
  async updateSettings(
    actor: AuthUser,
    companyId: number,
    enabled: boolean,
  ): Promise<TeamChatSettings> {
    if (!isOwner(actor)) {
      throw new ForbiddenException({
        message: 'Solo el dueño puede cambiar esta opción.',
        payload: { code: 'OWNER_ONLY' },
      });
    }
    const team = await this.teamFor(companyId, actor.user_id);
    await this.dataSource.query(
      `INSERT INTO app_settings (company_id, key, value) VALUES ($1, $2, $3)
       ON CONFLICT (company_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [team.root_company_id, CROSS_BRANCH_SETTING, String(enabled)],
    );
    this.notify(
      team.members.map((member) => member.user_id),
      { from_user_id: actor.user_id, reason: 'settings' },
    );
    return { cross_branch_enabled: enabled, can_edit: true };
  }

  private async teamFor(
    companyId: number,
    userId: number,
    peerId?: number,
  ): Promise<TeamDirectory> {
    const everyone = await this.directory.read(companyId);
    // Solo quien esta persona puede ver: a los demás no se les escribe ni lee.
    const team = everyone && visibleTeam(everyone, userId);
    if (!team) {
      throw new ForbiddenException({
        message: 'No tienes acceso al chat del equipo.',
        code: 'TEAM_CHAT_FORBIDDEN',
      });
    }
    if (
      peerId !== undefined &&
      (peerId === userId || !team.members.some((member) => member.user_id === peerId))
    ) {
      throw new NotFoundException({
        message: 'Esa persona ya no está en el equipo.',
        code: 'TEAM_MEMBER_NOT_FOUND',
      });
    }
    return team;
  }

  private async findConversation(
    rootId: number,
    userId: number,
    peerId: number,
  ): Promise<string | null> {
    const rows = await this.dataSource.query<{ id: string }[]>(
      `SELECT id FROM team_conversations
        WHERE company_id = $1 AND user_low_id = $2 AND user_high_id = $3`,
      [rootId, Math.min(userId, peerId), Math.max(userId, peerId)],
    );
    return rows[0]?.id ?? null;
  }

  private async upsertRead(
    runner: { query: DataSource['query'] },
    rootId: number,
    conversationId: string,
    userId: number,
    messageId: string,
  ): Promise<void> {
    await runner.query(
      `INSERT INTO team_conversation_reads
         (company_id, conversation_id, user_id, last_read_message_id, last_delivered_message_id)
       VALUES ($1, $2, $3, $4, $4)
       ON CONFLICT (conversation_id, user_id)
       DO UPDATE SET
         last_read_message_id =
           GREATEST(team_conversation_reads.last_read_message_id, EXCLUDED.last_read_message_id),
         last_delivered_message_id = GREATEST(
           team_conversation_reads.last_delivered_message_id, EXCLUDED.last_delivered_message_id)`,
      [rootId, conversationId, userId, messageId],
    );
  }

  private notify(userIds: number[], payload: Record<string, unknown>): void {
    try {
      this.realtime.emitToUsers(userIds, TEAM_CHAT_CHANGED_EVENT, payload);
    } catch (error) {
      this.logger.warn({ err: error }, 'No se pudo avisar el cambio del chat.');
    }
  }
}

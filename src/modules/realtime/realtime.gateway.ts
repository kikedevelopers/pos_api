import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';

import type { JwtPayload } from '@/common/types/jwt-payload.type';

import { PresenceTracker } from './presence.tracker';

/**
 * Gateway de tiempo real (Socket.IO).
 *
 * Propósito: notificar a los clientes (POS / PWA / Electron) que la lista de
 * tickets cambió, para que invaliden su caché y refresquen. NO transporta el
 * detalle de la venta — solo una señal con metadatos mínimos.
 *
 * Reutiliza el MISMO servidor HTTP/puerto que la API (no abre puerto aparte):
 * el `IoAdapter` por defecto se adjunta al servidor de Nest. El path por
 * defecto `/socket.io/` queda activo (el edge nginx lo enruta con upgrade WS).
 *
 * Multi-tenant: el `companyId` SIEMPRE proviene del JWT verificado en el
 * handshake — jamás del cliente vía query/body. Los rooms están namespaced por
 * company, de modo que un emit nunca cruza tenants.
 *
 * CORS: `origin: true` (reflejar el origin) + `credentials: false`. El auth va
 * por token explícito en el handshake (`auth.token` o header Authorization),
 * NO por cookies, así que no necesitamos credenciales. El cliente Electron
 * envía Origin no-estándar y reflejarlo es correcto aquí.
 */
@WebSocketGateway({ cors: { origin: true, credentials: false } })
export class RealtimeGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  private readonly server!: Server;

  private readonly jwtSecret: string;

  constructor(
    private readonly jwtService: JwtService,
    configService: ConfigService,
    private readonly presence: PresenceTracker,
  ) {
    // Mismo secret que la auth HTTP (`JwtStrategy` / `JwtIssuerService`).
    this.jwtSecret = configService.getOrThrow<string>('JWT_SECRET');
  }

  /**
   * Handshake: valida el JWT con el MISMO secret que la auth HTTP. Si el token
   * falta, es inválido, expiró o no tiene `company_id` (salvo superadmin), se
   * desconecta el socket. Tras validar, une el socket a sus rooms.
   */
  handleConnection(client: Socket): void {
    const token = this.extractToken(client);
    if (token === null) {
      client.disconnect();
      return;
    }

    let payload: JwtPayload;
    try {
      payload = this.jwtService.verify<JwtPayload>(token, { secret: this.jwtSecret });
    } catch {
      client.disconnect();
      return;
    }

    const userId = payload.user_id;
    const companyId = payload.company_id;
    const type = payload.type;

    // Validación de forma mínima: el resto del contrato lo garantiza el emisor
    // del token (mismo `JwtIssuerService` que la API). Sin `company_id` válido
    // (salvo superadmin) no hay tenant al cual unir el socket → desconectar.
    if (typeof userId !== 'number' || !Number.isInteger(userId) || userId <= 0) {
      client.disconnect();
      return;
    }
    if (type !== 'superadmin' && (typeof companyId !== 'number' || companyId <= 0)) {
      client.disconnect();
      return;
    }

    // superadmin sin company_id no se une a ningún room de tenant (no recibe
    // notificaciones de ticket; las consume vía endpoints cross-tenant si hace
    // falta). Conexión permitida, pero sin rooms de company.
    if (typeof companyId !== 'number' || companyId <= 0) {
      return;
    }

    // Presencia: solo quien usa la app (el portal de la cuenta no cuenta).
    if (payload.scope !== 'portal') {
      (client.data as SocketData).presence_user_id = userId;
      void this.presence.connected(userId, companyId);
    }

    // SIEMPRE: room propio del usuario dentro de su company.
    void client.join(this.userRoom(companyId, userId));

    // SIEMPRE: room del usuario SIN importar el negocio activo. Lo usan avisos
    // que cruzan sucursales (un pedido del agente en la sucursal X le llega al
    // dueño aunque esté parado en el principal o en la sucursal Y).
    void client.join(this.globalUserRoom(userId));

    // SIEMPRE: room company-wide — TODO socket del tenant (empleados incluidos).
    // Lo usan las señales que interesan a toda la company sin distinción de rol,
    // p. ej. `tables:changed` (un mesero debe enterarse de que otra mesa se
    // ocupó aunque no sea owner/manager).
    void client.join(this.companyRoom(companyId));

    // No-employee (owner/manager/superadmin con company): ve TODOS los tickets
    // de la company → room agregado.
    if (type !== 'employee') {
      void client.join(this.allRoom(companyId));
    }
  }

  handleDisconnect(client: Socket): void {
    const userId = (client.data as SocketData | undefined)?.presence_user_id;
    if (userId !== undefined) {
      this.presence.disconnected(userId);
    }
  }

  /**
   * Emite `ticket:changed` a los interesados de una company:
   *   - room agregado `company:<id>:all` (owner/manager).
   *   - room del seller `company:<id>:user:<sellerId>` (el employee creador).
   *
   * Best-effort: el llamador debe envolver en try/catch para que un fallo de
   * socket NUNCA rompa la operación de negocio (creación de venta, etc.).
   *
   * @param companyId company del JWT del actor (nunca del cliente).
   * @param sellerId  user_id del creador/actor de la venta.
   * @param payload   señal mínima para invalidar la lista en el cliente.
   */
  emitTicketChanged(companyId: number, sellerId: number, payload: TicketChangedPayload = {}): void {
    const body: TicketChangedPayload = { companyId, sellerId, ...payload };
    this.server
      .to(this.allRoom(companyId))
      .to(this.userRoom(companyId, sellerId))
      .emit(TICKET_CHANGED_EVENT, body);
  }

  /**
   * Emite `dashboard:changed` SOLO a la sala agregada `company:<id>:all`
   * (owner/manager). Los informes del dashboard no los ven los employees, así
   * que no se emite a rooms de usuario.
   *
   * Señal de invalidación pura: el cliente la usa para invalidar/refrescar los
   * informes del dashboard si está montado (con debounce). No transporta datos
   * del informe.
   *
   * Best-effort: el llamador debe envolver en try/catch para que un fallo de
   * socket NUNCA rompa la operación de negocio.
   *
   * @param companyId company del JWT del actor (nunca del cliente).
   * @param payload   metadatos opcionales; siempre se incluye `companyId`.
   */
  emitDashboardChanged(companyId: number, payload: DashboardChangedPayload = {}): void {
    const body: DashboardChangedPayload = { companyId, ...payload };
    this.server.to(this.allRoom(companyId)).emit(DASHBOARD_CHANGED_EVENT, body);
  }

  /**
   * Emite `tables:changed` a la sala agregada `company:<id>:all` de la company.
   * Señal de que el estado de salones/mesas cambió (una mesa se ocupó al enviar
   * un pedido, se liberó al cobrar/anular, o cambió el CRUD de salones/mesas),
   * para que los clientes del módulo "Salones y Mesas" y el selector "Enviar a"
   * refresquen y nadie envíe un pedido a una mesa que ya está ocupada.
   *
   * Best-effort: el llamador envuelve en try/catch; un fallo de socket nunca
   * rompe la operación de negocio.
   */
  emitTablesChanged(companyId: number, payload: TablesChangedPayload = {}): void {
    const body: TablesChangedPayload = { companyId, ...payload };
    // Room company-wide: alcanza a owner/manager Y empleados (meseros/cajeros),
    // para que nadie envíe un pedido a una mesa que acaba de ocuparse.
    this.server.to(this.companyRoom(companyId)).emit(TABLES_CHANGED_EVENT, body);
  }

  /**
   * Emite `comandas:changed` a la room company-wide `company:<id>` (alcanza a
   * owner/manager Y empleados: meseros/cocina). La lista de Comandas (pedidos
   * ORDER activos) cambia cuando entra un pedido nuevo, se cobra (sale de la
   * lista) o se anula. A diferencia de `ticket:changed` (que va a `:all` +
   * vendedor), este es company-wide para que la cocina/meseros empleados vean
   * los pedidos nuevos al instante aunque no sean el vendedor.
   *
   * Best-effort: el llamador envuelve en try/catch; un fallo de socket nunca
   * rompe la operación de negocio.
   */
  emitComandasChanged(companyId: number, payload: ComandasChangedPayload = {}): void {
    const body: ComandasChangedPayload = { companyId, ...payload };
    this.server.to(this.companyRoom(companyId)).emit(COMANDAS_CHANGED_EVENT, body);
  }

  /**
   * Emite `alert:created` a la sala agregada `company:<id>:all` (owner/manager):
   * las notificaciones del centro de alertas son de nivel negocio, igual que el
   * dashboard, así que NO se emiten a rooms de employee.
   *
   * Señal mínima de invalidación: el cliente solo la usa para invalidar/refetchear
   * la campana (lista + badge de no leídas). No transporta el detalle de la alerta
   * (eso lo trae `GET /app-alerts`).
   *
   * Best-effort: el llamador debe envolver en try/catch para que un fallo de
   * socket NUNCA rompa la operación de negocio (anular gasto, sync de cortes...).
   *
   * @param companyId company del JWT del actor (nunca del cliente).
   * @param payload   metadatos opcionales; siempre se incluye `companyId`.
   */
  emitAlertCreated(companyId: number, payload: AlertCreatedPayload): void {
    const body: AlertCreatedPayload = { ...payload, companyId };
    this.server.to(this.allRoom(companyId)).emit(ALERT_CREATED_EVENT, body);
  }

  /**
   * Emite `agent-orders:changed` a la room company-wide `company:<id>`: el
   * agente de ventas cerró un pedido nuevo o cambió el estado de uno. El informe
   * "Agente" y el contador del menú se refrescan al instante. Va company-wide (no
   * solo `:all`) porque un EMPLEADO con rol Administrador también ve el informe;
   * la señal no lleva datos del cliente y el front solo la atiende si tiene
   * acceso.
   *
   * Best-effort: el llamador envuelve en try/catch; un fallo de socket nunca
   * rompe el cierre del pedido.
   */
  emitAgentOrdersChanged(companyId: number, payload: AgentOrdersChangedPayload = {}): void {
    const body: AgentOrdersChangedPayload = { ...payload, companyId };
    this.server.to(this.companyRoom(companyId)).emit(AGENT_ORDERS_CHANGED_EVENT, body);
  }

  /**
   * Emite `agent-chats:changed` a la room company-wide: llegó un mensaje a un
   * chat del agente o cambió quién lo atiende. Agente → Chats (lista, hilo
   * abierto y contador del menú) se refresca. Sin datos del cliente: el front
   * los pide con sus permisos. Best-effort (el llamador envuelve en try/catch).
   */
  emitAgentChatsChanged(companyId: number, payload: AgentChatsChangedPayload): void {
    const body: AgentChatsChangedPayload = { ...payload, companyId };
    this.server.to(this.companyRoom(companyId)).emit(AGENT_CHATS_CHANGED_EVENT, body);
  }

  /**
   * El agente está (o dejó de estar) preparando una respuesta en un chat:
   * Agente → Chats muestra "escribiendo…". Solo el id del chat. Best-effort.
   */
  emitAgentChatsTyping(companyId: number, payload: AgentChatsTypingPayload): void {
    const body: AgentChatsTypingPayload = { ...payload, companyId };
    this.server.to(this.companyRoom(companyId)).emit(AGENT_CHATS_TYPING_EVENT, body);
  }

  /**
   * Emite `event` a ciertos USUARIOS, estén en el negocio que estén (room
   * `user:<id>`). Para avisos que cruzan sucursales; el llamador decide a quién
   * (p. ej. los dueños del negocio donde pasó). Best-effort.
   */
  emitToUsers(userIds: readonly number[], event: string, payload: Record<string, unknown>): void {
    const rooms = [...new Set(userIds)].filter((id) => id > 0).map((id) => this.globalUserRoom(id));
    if (rooms.length === 0) {
      return;
    }
    this.server.to(rooms).emit(event, payload);
  }

  private extractToken(client: Socket): string | null {
    // `handshake.auth` es `{ [key: string]: any }` en los typings de socket.io;
    // tipamos el acceso para evitar propagar `any` (no-unsafe-assignment).
    const auth = client.handshake.auth as { token?: unknown } | undefined;
    const authToken = auth?.token;
    if (typeof authToken === 'string' && authToken.length > 0) {
      return authToken;
    }
    const header = client.handshake.headers.authorization;
    if (typeof header === 'string' && header.startsWith('Bearer ')) {
      const raw = header.slice('Bearer '.length).trim();
      return raw.length > 0 ? raw : null;
    }
    return null;
  }

  private userRoom(companyId: number, userId: number): string {
    return `company:${companyId}:user:${userId}`;
  }

  private globalUserRoom(userId: number): string {
    return `user:${userId}`;
  }

  private allRoom(companyId: number): string {
    return `company:${companyId}:all`;
  }

  private companyRoom(companyId: number): string {
    return `company:${companyId}`;
  }
}

interface SocketData {
  presence_user_id?: number;
}

/** Evento único de invalidación de lista de tickets. */
export const TICKET_CHANGED_EVENT = 'ticket:changed';

/**
 * Señal mínima. El cliente solo la usa para invalidar/refrescar su lista; no
 * transporta el aggregate de la venta (eso lo trae `GET /sales/:id`).
 */
export interface TicketChangedPayload {
  companyId?: number;
  sellerId?: number;
  invoiceId?: number;
  ticketNumber?: string | number;
}

/** Evento único de invalidación de los informes del dashboard. */
export const DASHBOARD_CHANGED_EVENT = 'dashboard:changed';

export const TABLES_CHANGED_EVENT = 'tables:changed';

/**
 * Señal mínima de invalidación del dashboard. El cliente solo la usa para
 * invalidar/refrescar sus informes; no transporta el contenido del informe.
 */
export interface DashboardChangedPayload {
  companyId?: number;
}

export interface TablesChangedPayload {
  companyId?: number;
}

/** Evento único de invalidación de la lista de Comandas (pedidos ORDER activos). */
export const COMANDAS_CHANGED_EVENT = 'comandas:changed';

export interface ComandasChangedPayload {
  companyId?: number;
}

/** Evento único de invalidación del centro de notificaciones (la campana). */
export const ALERT_CREATED_EVENT = 'alert:created';

/**
 * Señal mínima de creación de alerta. El cliente solo la usa para invalidar la
 * campana (lista + unread-count); no transporta el detalle de la alerta.
 */
export interface AlertCreatedPayload {
  companyId: number;
  alertType: string;
  severity?: string;
}

/** Evento de invalidación de Agente → Chats (mensaje nuevo o cambio de control). */
export const AGENT_CHATS_CHANGED_EVENT = 'agent-chats:changed';

export const AGENT_CHATS_TYPING_EVENT = 'agent-chats:typing';

export interface AgentChatsTypingPayload {
  companyId?: number;
  conversation_id: number;
  active: boolean;
}

export interface AgentChatsChangedPayload {
  companyId?: number;
  conversation_id: number;
  reason: 'message' | 'control';
}

/** Evento de invalidación de la bandeja de pedidos del agente de ventas. */
export const AGENT_ORDERS_CHANGED_EVENT = 'agent-orders:changed';

/**
 * Señal mínima: `reason` = `created` (pedido nuevo del agente) o
 * `status_changed`. Con `created` el cliente puede mostrar un aviso; el detalle
 * lo trae `GET /sales-agent-orders`.
 */
export interface AgentOrdersChangedPayload {
  companyId?: number;
  reason?:
    | 'created'
    | 'status_changed'
    | 'updated'
    | 'cancelled'
    | 'customer_request'
    | 'request_resolved'
    | 'ticket_changed';
  reference?: string;
  /** Id del pedido, para abrirlo desde un aviso (los datos se piden aparte, con permisos). */
  order_id?: number;
  /**
   * Solo en el aviso a los DUEÑOS (room `user:<id>`): el negocio donde pasó y
   * lo justo para la notificación sin pedir el pedido (es de otra sucursal).
   */
  company_id?: number;
  company_name?: string;
  customer_name?: string | null;
  total?: number;
  items_count?: number;
}

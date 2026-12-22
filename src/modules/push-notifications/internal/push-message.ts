/**
 * Mensajes push (funciones puras). El service worker de la PWA lee este JSON y
 * muestra la notificación; al tocarla abre `url`.
 */

/** Lo que recibe el service worker de la PWA. */
export interface PushMessage {
  title: string;
  body: string;
  /** Ruta de la PWA que abre el toque. */
  url: string;
  /** Misma etiqueta = reemplaza la notificación anterior (un pedido, un aviso). */
  tag: string;
  /** Negocio donde pasó (la PWA sabe si es otra sucursal). */
  company_id: number;
  /** Pedido del agente, si aplica. */
  order_id?: number;
}

/** Evento de un pedido del agente que se avisa por push. */
export interface AgentOrderPush {
  company_id: number;
  company_name: string;
  order_id: number;
  title: string;
  body: string;
}

/** Ruta de la PWA que abre el pedido en Reportes → Agente. */
export const agentOrderUrl = (orderId: number): string => `/reportes?tab=agente&order=${orderId}`;

/** Ruta de la PWA que abre el centro de notificaciones. */
export const NOTIFICATIONS_URL = '/?notifications=open';

/** Largo máximo del cuerpo (los SO lo recortan igual; ahorra bytes del payload). */
const MAX_BODY = 180;

const clip = (text: string, max: number): string => {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

/**
 * Mensaje de un pedido del agente para una suscripción. Si el dispositivo está
 * en OTRO negocio (el dueño parado en otra sucursal), el título lleva el nombre
 * de la sucursal y el toque abre el centro de notificaciones: ese pedido no se
 * puede abrir desde el negocio que tiene activo.
 */
export const buildAgentOrderPush = (
  event: AgentOrderPush,
  subscriptionCompanyId: number,
): PushMessage => {
  const otherBranch = subscriptionCompanyId !== event.company_id;
  return {
    title: otherBranch ? `${event.title} · ${event.company_name}` : event.title,
    body: clip(event.body, MAX_BODY),
    url: otherBranch ? NOTIFICATIONS_URL : agentOrderUrl(event.order_id),
    tag: `agent-order-${event.order_id}`,
    company_id: event.company_id,
    order_id: event.order_id,
  };
};

/** Mensaje del chat del equipo que se avisa por push a quien lo recibe. */
export interface TeamMessagePush {
  recipient_user_id: number;
  sender_user_id: number;
  sender_name: string;
  /** Lo que se lee en la lista de chats (texto, "Foto: …", "Crédito VTA-1 · …"). */
  preview: string;
  /** Si es una respuesta, el hilo que se abre al tocar. */
  thread_root_id: number | null;
}

/** Ruta de la PWA que abre la conversación (y su hilo). */
export const teamChatUrl = (senderId: number, threadRootId: number | null): string =>
  `/chats?user=${senderId}${threadRootId ? `&thread=${threadRootId}` : ''}`;

/**
 * Etiqueta por conversación (y por hilo): el mensaje nuevo reemplaza al
 * anterior. La PWA la usa para retirar el aviso cuando se lee el chat.
 */
export const teamChatTag = (senderId: number, threadRootId: number | null): string =>
  `team-chat-${senderId}${threadRootId ? `-${threadRootId}` : ''}`;

export const buildTeamMessagePush = (
  event: TeamMessagePush,
  subscriptionCompanyId: number,
): PushMessage => ({
  title: event.sender_name,
  body: clip(event.preview, MAX_BODY),
  url: teamChatUrl(event.sender_user_id, event.thread_root_id),
  tag: teamChatTag(event.sender_user_id, event.thread_root_id),
  company_id: subscriptionCompanyId,
});

/** El servicio push dice que la suscripción ya no existe: hay que borrarla. */
export const isGoneSubscription = (statusCode: unknown): boolean =>
  statusCode === 404 || statusCode === 410;

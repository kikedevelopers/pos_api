import type { AgentFailure } from './pending-chats';

/** Una línea de un pedido cerrado por el vendedor. */
export interface ClosedOrderItem {
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
}

/** Pedido que Place cerró en el chat; se le AVISA al dueño (no escribe en el POS). */
export interface ClosedOrder {
  /** Referencia corta del pedido ("P-4F2A9C1B"). */
  reference?: string;
  /** `updated`: el cliente modificó un pedido que ya había hecho (misma referencia). */
  kind?: 'new' | 'updated';
  items: ClosedOrderItem[];
  total: number;
  customer_name?: string;
  customer_phone?: string;
  delivery?: string;
  payment_method?: string;
  notes?: string;
  /** Identidad del cliente en el canal, para que el dueño pueda ubicarlo. */
  channel: string;
  chat_id: string;
  chat_display_name?: string;
}

/** Foto de un producto que el agente decidió enviar con su respuesta. */
export interface ProductPhoto {
  product_id: number;
  /** Ruta del archivo en el almacenamiento de imágenes (no es una URL). */
  path: string;
  /** Nombre del producto (pie de la foto cuando va sin el texto). */
  name: string;
}

/** Resultado de atender un mensaje: respuesta al cliente + pedidos cerrados. */
export interface SellerReply {
  reply: string;
  orders: ClosedOrder[];
  /** Avisos para el negocio (el cliente canceló, pide un cambio de un pedido tomado...). */
  notices?: string[];
  /** Fotos de productos a enviar con la respuesta (máx. 3). */
  images?: ProductPhoto[];
  /**
   * La conversación está EN SILENCIO por mensajes fuera de tema y este tampoco
   * era del negocio: el canal NO responde nada.
   */
  silent?: boolean;
  /**
   * El cliente escribió de nuevo mientras se generaba: esta respuesta NO se
   * envía; el canal la rehace con todos los mensajes.
   */
  aborted?: boolean;
  /** El agente no pudo atender bien este mensaje (queda en Agente → Pendientes). */
  failure?: AgentFailure;
  /** Negocio cerrado y el cliente quiso pedir. */
  order_interest?: boolean;
}

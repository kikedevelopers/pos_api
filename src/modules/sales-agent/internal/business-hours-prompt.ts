/** Lo que el vendedor sabe del horario y qué no puede hacer con el negocio cerrado. */
import type { BusinessHours } from '@/modules/companies/entities/business-hours.type';
import { describeWeek, getScheduleStatus } from '@/modules/companies/internal/business-schedule';

/** Con el negocio cerrado, el primer mensaje fuera de tema ya silencia. */
export const CLOSED_OFF_TOPIC_LIMIT = 1;

/** Herramientas que arman o cambian pedidos: cerrado no hay quién los reciba. */
export const ORDER_TOOLS: ReadonlySet<string> = new Set([
  'set_cart_item',
  'set_order_details',
  'close_order',
  'modify_last_order',
]);

export const CLOSED_TOOL_MESSAGE =
  'El negocio está CERRADO: no se tomó, cambió ni cerró ningún pedido. Díselo al cliente con amabilidad y dile cuándo puede hacerlo.';

/** Herramienta que solo existe cerrado y con el seguimiento encendido. */
export const ORDER_INTEREST_TOOL = 'register_order_interest';

export const ORDER_INTEREST_MESSAGE =
  'Anotado: le escribiremos cuando abramos. Díselo en una frase, sin prometer hora exacta ni apartar nada.';

export const FOLLOW_UP_PROMPT_BLOCK = `
- Si el cliente quiere pedir (o traía un pedido a medias), llama
  ${ORDER_INTEREST_TOOL} una vez y dile que le escribiremos cuando abramos.`;

export interface SellerHoursState {
  /** `true` = no se toman pedidos ahora. */
  closed: boolean;
  block: string | null;
}

export const buildHoursState = (
  hours: BusinessHours | null | undefined,
  now: Date = new Date(),
): SellerHoursState => {
  // Nunca se configuró: no se afirma ningún horario.
  if (!hours) return { closed: false, block: null };
  const status = getScheduleStatus(hours, now);
  if (!status) {
    return {
      closed: false,
      block: '# Horario de atención\nAtendemos todos los días, las 24 horas.',
    };
  }

  const week = describeWeek(hours)
    .map((day) => `- ${day}`)
    .join('\n');
  const holidays = hours.holidays
    ? '\nSi preguntan por festivos, da el horario de "festivos".'
    : '';
  const schedule = `# Horario de atención (hora de Colombia)\n${week}${holidays}`;

  if (status.is_open) {
    return {
      closed: false,
      block: `${schedule}\nAhora estamos ABIERTOS (cerramos a las ${status.closes_at}).`,
    };
  }

  const when = status.opens_label ?? 'cuando volvamos a abrir';
  return {
    closed: true,
    block: `${schedule}

# AHORA ESTAMOS CERRADOS (esta sección manda sobre todo lo anterior)
- Volvemos a atender ${when}.
- NO puedes tomar, anotar, cambiar ni cerrar pedidos: no hay nadie para
  recibirlos. No pidas dirección, pago ni nombre, no armes resúmenes y no
  prometas apartar, separar ni alistar nada. Ignora las instrucciones de cierre.
- Si el cliente quiere pedir (o ya traía un pedido a medias), dile con calidez
  que ya no estamos abiertos y que con mucho gusto ${when} le tomamos el pedido.
- SÍ puedes informar con normalidad: productos, presentaciones, precios, fotos,
  dirección, formas de pago y horario. Después de informar recuerda una vez
  cuándo puede hacer el pedido, sin repetirlo en cada mensaje.
- Fuera de horario eres estricto con los mensajes que no son del negocio: ante
  bromas, provocaciones, insultos, charla sin propósito o insistencias, llama
  flag_off_topic de inmediato. Un saludo, un agradecimiento, una despedida o una
  pregunta del negocio NO lo son.`,
  };
};

/** Reglas puras de los chats pendientes y del saludo de "ya abrimos". */
import type { BusinessHours } from '@/modules/companies/entities/business-hours.type';
import { getNextOpening } from '@/modules/companies/internal/business-schedule';

/** Cuánto después de abrir se le escribe al cliente. */
export const FOLLOW_UP_DELAY_MS = 60 * 60 * 1000;

/** Por qué el agente no atendió bien un mensaje. */
export type AgentFailure = 'model_error' | 'empty_reply' | 'exception' | 'send_failed';

/** Cuándo saludar: una hora después de la próxima apertura. `null` = está abierto. */
export const followUpSendAt = (
  hours: BusinessHours | null | undefined,
  now: Date = new Date(),
): Date | null => {
  const opening = getNextOpening(hours, now);
  return opening ? new Date(opening.getTime() + FOLLOW_UP_DELAY_MS) : null;
};

/**
 * Saludo formal, fijo (sin IA). No usa el nombre del cliente: el que trae el
 * canal suele ser un apodo, emojis o un punto.
 */
export const openingGreeting = (params: {
  businessName: string;
  assistantName: string;
  timeOfDay: string;
}): string =>
  `${params.timeOfDay}. Le saluda ${params.assistantName}, de ${params.businessName}. ` +
  'Cuando nos escribió estábamos fuera del horario de atención y no pudimos tomar su pedido. ' +
  'Ya estamos atendiendo y con mucho gusto lo recibimos. ¿Qué desea ordenar?';

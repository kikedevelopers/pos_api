/** Reglas puras del horario de atención: ¿está abierto? ¿cuándo vuelve a abrir? */
import { dayjs, APP_TIMEZONE } from '@/common/utils/dayjs';

import type { BusinessHours, BusinessShift } from '../entities/business-hours.type';

export const DAY_NAMES = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];

const toMinutes = (time: string): number => {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
};

/** "18:30" → "6:30 p. m." */
export const formatTime = (time: string): string => {
  const total = toMinutes(time);
  const hours = Math.floor(total / 60);
  const minutes = String(total % 60).padStart(2, '0');
  return `${hours % 12 || 12}:${minutes} ${hours < 12 ? 'a. m.' : 'p. m.'}`;
};

export interface ScheduleStatus {
  is_open: boolean;
  /** Abierto: a qué hora cierra. */
  closes_at?: string;
  /** Cerrado: "hoy a las 6:00 a. m.", "mañana a las…", "el lunes a las…". */
  opens_label?: string;
}

/**
 * Estado del negocio en `now`, en hora de Colombia. `null` = atiende 24/7.
 * Manda el día de la semana: el horario de festivos es solo informativo.
 */
export const getScheduleStatus = (
  hours: BusinessHours | null | undefined,
  now: Date = new Date(),
): ScheduleStatus | null => {
  if (!hours?.is_enabled) return null;

  const local = dayjs(now).tz(APP_TIMEZONE);
  const minute = local.hour() * 60 + local.minute();
  const today = local.day() || 7;
  const find = (day: number) => hours.days.find((d) => d.day === day);

  // El turno de ayer puede seguir abierto de madrugada.
  const last = find(today === 1 ? 7 : today - 1);
  if (
    last?.is_open &&
    toMinutes(last.close_time) < toMinutes(last.open_time) &&
    minute < toMinutes(last.close_time)
  ) {
    return { is_open: true, closes_at: formatTime(last.close_time) };
  }

  const shift = find(today);
  if (shift?.is_open) {
    const opens = toMinutes(shift.open_time);
    const closes = toMinutes(shift.close_time);
    if (minute >= opens && (closes < opens || minute < closes)) {
      return { is_open: true, closes_at: formatTime(shift.close_time) };
    }
  }

  for (let offset = 0; offset <= 7; offset += 1) {
    const next = find(((today - 1 + offset) % 7) + 1);
    if (!next?.is_open || (offset === 0 && toMinutes(next.open_time) <= minute)) continue;
    const when = offset === 0 ? 'hoy' : offset === 1 ? 'mañana' : `el ${DAY_NAMES[next.day - 1]}`;
    return { is_open: false, opens_label: `${when} a las ${formatTime(next.open_time)}` };
  }
  return { is_open: false };
};

/**
 * Instante en que el negocio vuelve a abrir. `null` si está abierto, atiende
 * 24/7 o no hay ningún día de atención.
 */
export const getNextOpening = (
  hours: BusinessHours | null | undefined,
  now: Date = new Date(),
): Date | null => {
  const status = getScheduleStatus(hours, now);
  if (!hours || !status || status.is_open) return null;

  const local = dayjs(now).tz(APP_TIMEZONE);
  for (let offset = 0; offset <= 7; offset += 1) {
    const date = local.add(offset, 'day').format('YYYY-MM-DD');
    const day = dayjs.tz(`${date} 12:00:00`, APP_TIMEZONE).day() || 7;
    const shift = hours.days.find((d) => d.day === day);
    if (!shift?.is_open) continue;
    const opening = dayjs.tz(`${date} ${shift.open_time}:00`, APP_TIMEZONE).toDate();
    if (opening.getTime() > now.getTime()) return opening;
  }
  return null;
};

const shiftText = (shift: BusinessShift | undefined): string =>
  shift?.is_open ? `${formatTime(shift.open_time)} a ${formatTime(shift.close_time)}` : 'cerrado';

/** La semana en líneas, para que el agente pueda responder "¿a qué hora abren?". */
export const describeWeek = (hours: BusinessHours): string[] => [
  ...[...hours.days]
    .sort((a, b) => a.day - b.day)
    .map((d) => `${DAY_NAMES[d.day - 1]}: ${shiftText(d)}`),
  ...(hours.holidays ? [`festivos: ${shiftText(hours.holidays)}`] : []),
];

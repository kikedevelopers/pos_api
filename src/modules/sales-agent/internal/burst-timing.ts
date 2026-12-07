/**
 * Cuánto esperar antes de que el agente empiece a pensar, según lo que
 * escribió el cliente. La idea es NO hacer esperar: un mensaje completo se
 * atiende casi de inmediato; solo si parece cortado ("tienes jamaica y", un
 * "Hola" suelto) se da un respiro corto por si viene más. Si igual llega otro
 * mensaje mientras la IA piensa, la corrida se cancela y se rehace con todo.
 */

/** Gracia para un mensaje que parece completo. */
export const BURST_GRACE_MS = 400;
/** Gracia para un mensaje que parece cortado (probablemente viene otro). */
export const BURST_INCOMPLETE_GRACE_MS = 1_500;
/** Nunca se espera más que esto desde el primer mensaje de la ráfaga. */
export const BURST_MAX_WAIT_MS = 4_000;

/** Palabras con las que un mensaje queda "colgando". */
const TRAILING_CONNECTORS = new Set([
  'y',
  'e',
  'o',
  'u',
  'de',
  'del',
  'con',
  'que',
  'para',
  'por',
  'en',
  'la',
  'el',
  'los',
  'las',
  'un',
  'una',
  'pero',
  'tambien',
  'también',
  'mas',
  'más',
]);

/** Saludos que casi siempre vienen seguidos de la pregunta de verdad. */
const GREETINGS =
  /^(hola+|hol|ola|buenas?|buenos dias|buenos días|buen dia|buen día|buenas tardes|buenas noches|hey|hi|hello|saludos|q tal|que tal|qué tal)[\s!.¡,]*$/i;

const normalize = (text: string): string =>
  text
    .trim()
    // Emojis y símbolos al final no cambian si la frase está completa.
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]+$/gu, '')
    .trim();

/** ¿El mensaje parece cortado (el cliente probablemente sigue escribiendo)? */
export const looksIncomplete = (raw: string): boolean => {
  const text = normalize(raw);
  if (!text) {
    return false;
  }
  if (/[,;:]$/.test(text) || /(\.\.\.|…)$/.test(text)) {
    return true;
  }
  // Un saludo solo ("Hola!", "Buenas tardes") casi siempre trae la pregunta detrás.
  if (GREETINGS.test(text)) {
    return true;
  }
  if (/[?!.]$/.test(text)) {
    return false;
  }
  const words = text.toLowerCase().split(/\s+/);
  const last = words[words.length - 1];
  return TRAILING_CONNECTORS.has(last);
};

/** Espera antes de arrancar, mirando el ÚLTIMO mensaje recibido. */
export const burstGraceMs = (lastText: string): number =>
  looksIncomplete(lastText) ? BURST_INCOMPLETE_GRACE_MS : BURST_GRACE_MS;

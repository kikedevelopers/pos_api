/**
 * «¿Quisiste decir…?» del vendedor: cuando el cliente escribe un producto como
 * le suena ("riqueza" por "RIKESA") la búsqueda por texto no encuentra nada.
 * Aquí se comparan las palabras por cómo SUENAN en español y, además, con la
 * tolerancia a errores de tipeo de Place. Solo sirve para SUGERIR: el agente
 * pregunta antes de anotar.
 */
import { parseProductText, tokenMatchScore } from '@/modules/ai/internal/sale-product-matching';

/** Máximo de familias que se sugieren. */
export const MAX_SIMILAR_FAMILIES = 4;

export interface SimilarCandidate {
  family_id: string;
  name: string;
  /** Cómo lo llaman los clientes (ficha "Para el asistente"), como texto. */
  aliases: string | null;
}

/** Clave de pronunciación: letras que suenan igual quedan iguales. */
export const soundKey = (word: string): string =>
  word
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[cs]h/g, 'X')
    .replace(/h/g, '')
    .replace(/ll/g, 'y')
    .replace(/qu(?=[ei])/g, 'k')
    .replace(/q/g, 'k')
    .replace(/c(?=[ei])/g, 's')
    .replace(/c/g, 'k')
    .replace(/gu(?=[ei])/g, 'G')
    .replace(/g(?=[ei])/g, 'j')
    .replace(/z/g, 's')
    .replace(/v/g, 'b')
    // "l" y "r" antes de consonante se confunden al hablar ("alverja"/"arveja").
    .replace(/l(?=[bcdfgjkmnpstG])/g, 'r')
    .replace(/(.)\1+/g, '$1')
    .toLowerCase();

const wordScore = (wanted: string, candidate: string): number => {
  const written = tokenMatchScore(wanted, candidate);
  if (written > 0) {
    return written;
  }
  // Las palabras muy cortas se parecen a demasiadas cosas: solo valen si suenan
  // IGUAL ("uba" = "uva").
  if (wanted.length < 4) {
    return wanted.length === 3 && soundKey(wanted) === soundKey(candidate) ? 0.9 : 0;
  }
  return tokenMatchScore(soundKey(wanted), soundKey(candidate)) * 0.9;
};

/**
 * Familias cuyo nombre (o alias) contiene TODAS las palabras pedidas, aunque
 * estén mal escritas. Las más parecidas primero.
 */
export const rankSimilarFamilies = (
  query: string,
  candidates: readonly SimilarCandidate[],
  limit: number = MAX_SIMILAR_FAMILIES,
): string[] => {
  const wanted = parseProductText(query).core;
  if (wanted.length === 0) {
    return [];
  }
  const best = new Map<string, { score: number; extra: number; name: string }>();
  for (const candidate of candidates) {
    const words = parseProductText(`${candidate.name} ${candidate.aliases ?? ''}`).core;
    const scores = wanted.map((token) =>
      words.reduce((top, word) => Math.max(top, wordScore(token, word)), 0),
    );
    if (scores.some((score) => score === 0)) {
      continue;
    }
    const score = scores.reduce((sum, value) => sum + value, 0) / scores.length;
    const familyId = String(candidate.family_id);
    const current = best.get(familyId);
    // Palabras del NOMBRE que no se pidieron: "uva pasa" antes que "combinado
    // uva pasa + maní".
    const extra = Math.max(parseProductText(candidate.name).core.length - wanted.length, 0);
    if (!current || score > current.score || (score === current.score && extra < current.extra)) {
      best.set(familyId, { score, extra, name: candidate.name });
    }
  }
  return [...best.entries()]
    .sort(([, a], [, b]) => b.score - a.score || a.extra - b.extra || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map(([familyId]) => familyId);
};

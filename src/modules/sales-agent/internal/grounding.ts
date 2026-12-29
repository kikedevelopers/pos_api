/** Piezas puras de la revisión «¿lo que voy a enviar existe en el inventario?». */
import { parseProductText } from '@/modules/ai/internal/sale-product-matching';

import { soundKey } from './similar-products';

/** Un mensaje más corto que esto no alcanza a ofrecer productos. */
export const MIN_CHECKED_REPLY_LEN = 25;
/** Tope de productos del inventario que ve el verificador. */
export const MAX_GROUNDING_PRODUCTS = 250;

/** Para juzgar un "no hay" hace falta ver todo lo disponible, no solo lo parecido. */
export const MAX_DENIAL_PRODUCTS = 1500;

const DENIAL_PATTERN =
  /\bno\s+(te\s+|le\s+)?(tenemos|tengo|manejamos|manejo|contamos|cuento|vendemos|vendo|hay|queda|quedan|disponemos)\b|\bno\s+nos\s+quedan?\b|agotad|se\s+nos\s+(agot|acab)/i;

/** ¿La respuesta dice que algo no hay? */
export const deniesSomething = (reply: string): boolean => DENIAL_PATTERN.test(reply);

/**
 * Lo que ve el verificador: lo relacionado con la respuesta y, si niega algo,
 * además todo lo disponible ("no hay licores" no comparte palabras con "ANÍS").
 */
export const productsToCheck = (
  reply: string,
  inventory: readonly CatalogItem[],
): CatalogItem[] => {
  const related = relatedProducts(reply, inventory);
  if (!deniesSomething(reply)) return related;
  const seen = new Set(related);
  const rest = inventory.filter((item) => !item.out_of_stock && !seen.has(item));
  return [...related, ...rest].slice(0, MAX_DENIAL_PRODUCTS);
};

export interface CatalogItem {
  name: string;
  aliases: string | null;
  category?: string | null;
  out_of_stock: boolean;
}

/** Palabras por cómo suenan, sin plural. */
const keysOf = (text: string): string[] =>
  parseProductText(text)
    .core.filter((word) => word.length >= 3)
    .map((word) => soundKey(word).replace(/s$/, ''));

/**
 * Productos del inventario que comparten alguna palabra con la respuesta (no
 * hace falta mandar el catálogo entero). Los que más comparten, primero.
 */
export const relatedProducts = (
  reply: string,
  inventory: readonly CatalogItem[],
  limit: number = MAX_GROUNDING_PRODUCTS,
): CatalogItem[] => {
  const said = new Set(keysOf(reply));
  return inventory
    .map((item) => ({
      item,
      shared: keysOf(`${item.name} ${item.aliases ?? ''}`).filter((key) => said.has(key)).length,
    }))
    .filter(({ shared }) => shared > 0)
    .sort((a, b) => b.shared - a.shared)
    .slice(0, limit)
    .map(({ item }) => item);
};

export const buildGroundingPrompt = (params: {
  reply: string;
  inventory: readonly CatalogItem[];
  categories: readonly string[];
}): string => {
  const inventory = params.inventory
    .map(
      (item) =>
        `- ${item.name}${item.category ? ` [${item.category}]` : ''}${item.out_of_stock ? ' (AGOTADO)' : ''}`,
    )
    .join('\n');
  return `Revisa el mensaje que un vendedor está por enviar a un cliente.
Devuelve SOLO un arreglo JSON de textos con los errores frente al INVENTARIO; si no
hay ninguno, devuelve []. Son errores:
A) Productos, marcas o tipos que el mensaje AFIRMA que se venden o hay y que NO
   están respaldados por el INVENTARIO. Escribe su nombre.
B) Algo que el mensaje dice que NO hay, no se maneja o está agotado, cuando el
   INVENTARIO sí tiene disponible ese producto o alguno de ese tipo (p. ej. niega
   "licores" y hay un anís o un vodka sin AGOTADO). Escribe
   "NIEGA <lo negado>; sí hay: <hasta 5 nombres del inventario>".
   Negar UN producto agotado concreto es correcto aunque haya otros del tipo.
   Juzga por lo que el producto ES, no por una palabra del nombre: el anís
   estrellado es una especia y una esencia de ron no es un licor.

Reglas:
- Respaldado = corresponde a un producto del INVENTARIO, aunque lo escriba de otra
  forma (orden, tildes, abreviaturas, sinónimo, sin la medida).
- Una marca distinta NO respalda: "Harina PAN" no está respaldada por otra harina.
- Lo marcado (AGOTADO) solo se puede mencionar diciendo que no hay.
- Lo que el mensaje solo pregunta si el cliente lo busca no cuenta.
- Las CATEGORÍAS se pueden nombrar tal cual, pero no respaldan marcas ni productos.
- No uses tu conocimiento sobre lo que suelen vender las tiendas; úsalo solo para
  saber de qué tipo es cada producto del INVENTARIO.

CATEGORÍAS: ${params.categories.join(', ') || '(ninguna)'}
INVENTARIO (entre corchetes, la categoría de cada producto):
${inventory || '(ningún producto relacionado)'}

MENSAJE A REVISAR:
«${params.reply}»`;
};

/** El arreglo que devolvió el verificador; `null` si no se entiende. */
export const parseUnsupported = (text: string): string[] | null => {
  const match = /\[[\s\S]*\]/.exec(text);
  if (!match) return null;
  try {
    const value: unknown = JSON.parse(match[0]);
    return Array.isArray(value)
      ? value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : null;
  } catch {
    return null;
  }
};

/** Lo que se le devuelve al modelo para que rehaga la respuesta. */
export const correctionMessage = (unsupported: readonly string[] | null): string =>
  `[Revisión interna, no es el cliente] Tu respuesta NO se envió: ${
    unsupported
      ? `no coincide con el inventario (${unsupported.join(', ')}). Ofreciste algo que no existe, o negaste algo que sí hay`
      : 'no se pudo comprobar'
  }. Escríbela de nuevo. Nombra ÚNICAMENTE productos que devuelvan tus herramientas ahora (búscalos con search_products o get_popular_products; para lo que sí hay, busca cada uno por su nombre). No menciones esta revisión ni te disculpes.`;

/** Si ni corregida pasa: una respuesta que no afirma nada. */
export const UNVERIFIED_REPLY =
  '¿Qué producto estás buscando? Dime cuál y te confirmo si lo tenemos y su precio 😊';

import { BlockList, isIP } from 'node:net';

/**
 * Lista de IPs permitidas de una API key (OBLIGATORIA, al menos una entrada).
 *
 * Acepta IPs sueltas o rangos CIDR, IPv4 e IPv6:
 *   `203.0.113.7`, `203.0.113.0/24`, `2001:db8::1`, `2001:db8:abcd::/48`.
 *
 * Rechaza rangos demasiado amplios (IPv4 más amplio que /16, IPv6 más amplio
 * que /32): una lista que admite media internet no es una lista blanca.
 *
 * La IP que se compara es `req.ip`, que Express resuelve con `trust proxy`
 * (1 salto en producción: el nginx del borde). Por eso un tercero NO puede
 * falsificarla mandando su propio `X-Forwarded-For`: Express solo confía en la
 * entrada que agrega nginx.
 */

export const MAX_ALLOWED_IPS = 20;
const MIN_IPV4_PREFIX = 16;
const MIN_IPV6_PREFIX = 32;

export type AllowedIpValidation = { ok: true; normalized: string[] } | { ok: false; error: string };

/** `::ffff:1.2.3.4` (IPv4 mapeada en un socket IPv6) → `1.2.3.4`. */
export function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) {
    return null;
  }
  let ip = raw.trim();
  if (ip.toLowerCase().startsWith('::ffff:') && isIP(ip.slice(7)) === 4) {
    ip = ip.slice(7);
  }
  const family = isIP(ip);
  if (family === 0) {
    return null;
  }
  return family === 6 ? ip.toLowerCase() : ip;
}

interface ParsedEntry {
  address: string;
  prefix: number;
  family: 'ipv4' | 'ipv6';
}

function parseEntry(raw: string): ParsedEntry | string {
  const value = raw.trim();
  if (value.length === 0 || value.length > 64) {
    return `«${raw}» no es una IP válida.`;
  }
  const [addressPart, prefixPart, extra] = value.split('/');
  if (extra !== undefined) {
    return `«${raw}» no es una IP ni un rango CIDR válido.`;
  }
  const address = normalizeIp(addressPart);
  if (!address) {
    return `«${raw}» no es una IP válida.`;
  }
  const family = isIP(address) === 4 ? 'ipv4' : 'ipv6';
  const maxPrefix = family === 'ipv4' ? 32 : 128;
  let prefix = maxPrefix;
  if (prefixPart !== undefined) {
    if (!/^\d{1,3}$/.test(prefixPart)) {
      return `«${raw}» tiene un prefijo CIDR inválido.`;
    }
    prefix = Number(prefixPart);
    if (prefix > maxPrefix) {
      return `«${raw}» tiene un prefijo CIDR inválido.`;
    }
  }
  const minPrefix = family === 'ipv4' ? MIN_IPV4_PREFIX : MIN_IPV6_PREFIX;
  if (prefix < minPrefix) {
    return `«${raw}» es un rango demasiado amplio (mínimo /${minPrefix}).`;
  }
  return { address, prefix, family };
}

const formatEntry = (e: ParsedEntry): string =>
  e.prefix === (e.family === 'ipv4' ? 32 : 128) ? e.address : `${e.address}/${e.prefix}`;

/** Valida y normaliza (sin duplicados) la lista que manda el dueño. */
export function validateAllowedIps(input: unknown): AllowedIpValidation {
  if (!Array.isArray(input) || input.length === 0) {
    return { ok: false, error: 'Debes indicar al menos una IP permitida.' };
  }
  if (input.length > MAX_ALLOWED_IPS) {
    return { ok: false, error: `Máximo ${MAX_ALLOWED_IPS} IPs o rangos por API key.` };
  }
  const normalized: string[] = [];
  for (const raw of input) {
    if (typeof raw !== 'string') {
      return { ok: false, error: 'Cada IP permitida debe ser texto.' };
    }
    const parsed = parseEntry(raw);
    if (typeof parsed === 'string') {
      return { ok: false, error: parsed };
    }
    const formatted = formatEntry(parsed);
    if (!normalized.includes(formatted)) {
      normalized.push(formatted);
    }
  }
  return { ok: true, normalized };
}

/**
 * ¿La IP de la petición está dentro de la lista? Fail-closed: IP ilegible,
 * lista vacía o entrada corrupta → `false`.
 */
export function isIpAllowed(
  requestIp: string | null | undefined,
  allowed: readonly string[],
): boolean {
  const ip = normalizeIp(requestIp);
  if (!ip || !Array.isArray(allowed) || allowed.length === 0) {
    return false;
  }
  const list = new BlockList();
  for (const raw of allowed as readonly unknown[]) {
    if (typeof raw !== 'string') {
      continue;
    }
    const parsed = parseEntry(raw);
    if (typeof parsed === 'string') {
      continue;
    }
    list.addSubnet(parsed.address, parsed.prefix, parsed.family);
  }
  return list.check(ip, isIP(ip) === 4 ? 'ipv4' : 'ipv6');
}

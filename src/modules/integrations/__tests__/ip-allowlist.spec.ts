import {
  isIpAllowed,
  MAX_ALLOWED_IPS,
  normalizeIp,
  validateAllowedIps,
} from '../internal/ip-allowlist';

describe('ip-allowlist', () => {
  describe('normalizeIp', () => {
    it('quita el prefijo IPv4-mapeado de los sockets IPv6', () => {
      expect(normalizeIp('::ffff:127.0.0.1')).toBe('127.0.0.1');
      expect(normalizeIp('::FFFF:10.0.0.5')).toBe('10.0.0.5');
    });

    it('IPv6 en minúsculas; IPv4 intacta', () => {
      expect(normalizeIp('2001:DB8::1')).toBe('2001:db8::1');
      expect(normalizeIp(' 203.0.113.7 ')).toBe('203.0.113.7');
    });

    it.each([undefined, null, '', 'localhost', '999.1.1.1', '1.2.3', 'abc'])(
      'devuelve null con %p',
      (raw) => {
        expect(normalizeIp(raw as string)).toBeNull();
      },
    );
  });

  describe('validateAllowedIps', () => {
    it('acepta IPs y CIDR v4/v6 y normaliza /32 y /128 a IP suelta', () => {
      const result = validateAllowedIps([
        '203.0.113.7',
        '198.51.100.0/24',
        '2001:DB8::1',
        '2001:db8:abcd::/48',
        '192.0.2.10/32',
        '2001:db8::2/128',
      ]);
      expect(result).toEqual({
        ok: true,
        normalized: [
          '203.0.113.7',
          '198.51.100.0/24',
          '2001:db8::1',
          '2001:db8:abcd::/48',
          '192.0.2.10',
          '2001:db8::2',
        ],
      });
    });

    it('quita duplicados (también los equivalentes)', () => {
      expect(validateAllowedIps(['1.2.3.4', '1.2.3.4/32', ' 1.2.3.4 '])).toEqual({
        ok: true,
        normalized: ['1.2.3.4'],
      });
    });

    it('lista vacía o no-array → error (la lista es OBLIGATORIA)', () => {
      expect(validateAllowedIps([])).toMatchObject({ ok: false });
      expect(validateAllowedIps(undefined)).toMatchObject({ ok: false });
      expect(validateAllowedIps('1.2.3.4')).toMatchObject({ ok: false });
    });

    it(`más de ${MAX_ALLOWED_IPS} entradas → error`, () => {
      const many = Array.from({ length: MAX_ALLOWED_IPS + 1 }, (_, i) => `10.0.0.${i + 1}`);
      expect(validateAllowedIps(many)).toMatchObject({ ok: false });
    });

    it.each([
      ['no es IP', 'hola'],
      ['IPv4 inválida', '256.1.1.1'],
      ['prefijo no numérico', '10.0.0.0/abc'],
      ['prefijo IPv4 > 32', '10.0.0.0/33'],
      ['prefijo IPv6 > 128', '2001:db8::/129'],
      ['doble barra', '10.0.0.0/24/8'],
      ['vacío', '   '],
      ['IPv4 demasiado amplia', '10.0.0.0/15'],
      ['todo internet IPv4', '0.0.0.0/0'],
      ['IPv6 demasiado amplia', '2001::/31'],
      ['todo internet IPv6', '::/0'],
      ['hostname', 'example.com'],
    ])('rechaza %s', (_label, raw) => {
      expect(validateAllowedIps([raw])).toMatchObject({ ok: false });
    });

    it('rechaza entradas que no son texto', () => {
      expect(validateAllowedIps([1234])).toMatchObject({ ok: false });
    });
  });

  describe('isIpAllowed', () => {
    const allowed = ['203.0.113.7', '198.51.100.0/24', '2001:db8:abcd::/48'];

    it('IP exacta, dentro de un CIDR, IPv6 y IPv4-mapeada → permitida', () => {
      expect(isIpAllowed('203.0.113.7', allowed)).toBe(true);
      expect(isIpAllowed('198.51.100.200', allowed)).toBe(true);
      expect(isIpAllowed('2001:db8:abcd:12::5', allowed)).toBe(true);
      expect(isIpAllowed('::ffff:203.0.113.7', allowed)).toBe(true);
    });

    it('fuera de la lista → bloqueada', () => {
      expect(isIpAllowed('203.0.113.8', allowed)).toBe(false);
      expect(isIpAllowed('198.51.101.1', allowed)).toBe(false);
      expect(isIpAllowed('2001:db8:abce::1', allowed)).toBe(false);
    });

    it('fail-closed: IP ilegible, lista vacía o corrupta → false', () => {
      expect(isIpAllowed(undefined, allowed)).toBe(false);
      expect(isIpAllowed('unknown', allowed)).toBe(false);
      expect(isIpAllowed('203.0.113.7', [])).toBe(false);
      expect(isIpAllowed('203.0.113.7', ['basura', '0.0.0.0/0'])).toBe(false);
    });
  });
});

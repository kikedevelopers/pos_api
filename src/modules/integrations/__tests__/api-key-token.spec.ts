import {
  API_KEY_TOKEN_LENGTH,
  DUMMY_SECRET_HASH,
  generateApiKey,
  hashApiKeySecret,
  KEY_ID_LENGTH,
  looksLikeApiKey,
  parseApiKey,
  SECRET_HINT_LENGTH,
  SECRET_LENGTH,
  secretHashMatches,
} from '../internal/api-key-token';

const PEPPER = 'p'.repeat(48);

describe('api-key-token', () => {
  describe('generateApiKey', () => {
    it('arma ppk_<env>_<key_id>_<secret> con los largos y alfabeto esperados', () => {
      const key = generateApiKey('live');
      expect(key.token).toMatch(/^ppk_live_[0-9A-Za-z]{16}_[0-9A-Za-z]{43}$/);
      expect(key.key_id).toHaveLength(KEY_ID_LENGTH);
      expect(key.secret).toHaveLength(SECRET_LENGTH);
      expect(key.token).toBe(`ppk_live_${key.key_id}_${key.secret}`);
      expect(key.token).toHaveLength(API_KEY_TOKEN_LENGTH('live'));
    });

    it('la pista son los últimos 4 caracteres del secreto', () => {
      const key = generateApiKey('test');
      expect(key.secret_hint).toHaveLength(SECRET_HINT_LENGTH);
      expect(key.secret.endsWith(key.secret_hint)).toBe(true);
    });

    it('no repite keys (CSPRNG)', () => {
      const tokens = new Set(Array.from({ length: 500 }, () => generateApiKey('test').token));
      expect(tokens.size).toBe(500);
    });
  });

  describe('parseApiKey', () => {
    it('acepta una key bien formada del ambiente del servidor', () => {
      const key = generateApiKey('live');
      expect(parseApiKey(key.token, 'live')).toEqual({
        environment: 'live',
        key_id: key.key_id,
        secret: key.secret,
      });
    });

    it('rechaza una key de OTRO ambiente (test contra producción y al revés)', () => {
      expect(parseApiKey(generateApiKey('test').token, 'live')).toBeNull();
      expect(parseApiKey(generateApiKey('live').token, 'test')).toBeNull();
    });

    it.each([
      ['no es string', 123],
      ['undefined', undefined],
      ['vacía', ''],
      ['sin prefijo', 'xxx_live_AAAAAAAAAAAAAAAA_' + 'B'.repeat(43)],
      ['secreto corto', 'ppk_live_AAAAAAAAAAAAAAAA_' + 'B'.repeat(42)],
      ['secreto largo', 'ppk_live_AAAAAAAAAAAAAAAA_' + 'B'.repeat(44)],
      ['caracteres fuera de base62', 'ppk_live_AAAAAAAAAAAAAAA-_' + 'B'.repeat(43)],
      ['separador movido', 'ppk_live_AAAAAAAAAAAAAAAAB_' + 'B'.repeat(42)],
      ['guion bajo extra', 'ppk_live_AAAAAAAA_AAAAAAA_' + 'B'.repeat(43)],
      ['espacios', ' ppk_live_AAAAAAAAAAAAAAAA_' + 'B'.repeat(42)],
    ])('rechaza: %s', (_label, raw) => {
      expect(parseApiKey(raw, 'live')).toBeNull();
    });
  });

  describe('hash y comparación', () => {
    it('el hash es determinista y depende del pepper y del key_id', () => {
      const a = hashApiKeySecret(PEPPER, 'KEY1', 'secret');
      expect(a).toMatch(/^[0-9a-f]{64}$/);
      expect(hashApiKeySecret(PEPPER, 'KEY1', 'secret')).toBe(a);
      expect(hashApiKeySecret('q'.repeat(48), 'KEY1', 'secret')).not.toBe(a);
      expect(hashApiKeySecret(PEPPER, 'KEY2', 'secret')).not.toBe(a);
      expect(hashApiKeySecret(PEPPER, 'KEY1', 'secreT')).not.toBe(a);
    });

    it('sin pepper no hashea (nunca un HMAC con clave vacía)', () => {
      expect(() => hashApiKeySecret('', 'K', 's')).toThrow();
    });

    it('secretHashMatches: igual → true, distinto → false', () => {
      const h = hashApiKeySecret(PEPPER, 'K', 's');
      expect(secretHashMatches(h, h)).toBe(true);
      expect(secretHashMatches(h, hashApiKeySecret(PEPPER, 'K', 'x'))).toBe(false);
    });

    it('secretHashMatches: el hash ficticio nunca coincide con uno real', () => {
      expect(secretHashMatches(DUMMY_SECRET_HASH, hashApiKeySecret(PEPPER, 'K', 's'))).toBe(false);
    });

    it('secretHashMatches: hashes malformados → false sin lanzar', () => {
      expect(secretHashMatches('abc', 'abc')).toBe(false);
      expect(secretHashMatches('', '')).toBe(false);
      expect(secretHashMatches('zz'.repeat(32), 'zz'.repeat(32))).toBe(false);
    });
  });

  it('looksLikeApiKey detecta el prefijo, nada más', () => {
    expect(looksLikeApiKey('ppk_live_loquesea')).toBe(true);
    expect(looksLikeApiKey('ppk_')).toBe(true);
    expect(looksLikeApiKey('hola')).toBe(false);
    expect(looksLikeApiKey(undefined)).toBe(false);
    expect(looksLikeApiKey(['ppk_x'])).toBe(false);
  });
});

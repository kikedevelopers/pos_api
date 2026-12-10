import {
  AI_PROVIDER_CATALOG,
  AI_PROVIDERS,
  isAiProvider,
  keyLast4,
  normalizeApiKey,
  resolveProviderModel,
} from '../internal/ai-provider-catalog';
import {
  decryptSecret,
  encryptSecret,
  isUsableSecret,
  MIN_SECRET_LENGTH,
} from '../internal/secret-box';

const SECRET = 'x'.repeat(MIN_SECRET_LENGTH);

describe('secret-box (AES-256-GCM)', () => {
  it('cifra y descifra ida y vuelta', () => {
    const payload = encryptSecret('sk-test-123', SECRET);
    expect(payload).toMatch(/^v1:[^:]+:[^:]+:[^:]+$/);
    expect(payload).not.toContain('sk-test-123');
    expect(decryptSecret(payload, SECRET)).toBe('sk-test-123');
  });

  it('cada cifrado usa un IV distinto (mismo texto, distinto resultado)', () => {
    expect(encryptSecret('abc', SECRET)).not.toBe(encryptSecret('abc', SECRET));
  });

  it('con otro secreto no descifra (null, no lanza)', () => {
    const payload = encryptSecret('abc', SECRET);
    expect(decryptSecret(payload, 'y'.repeat(MIN_SECRET_LENGTH))).toBeNull();
  });

  it('un payload alterado no descifra (tag de autenticación)', () => {
    const [v, iv, tag, data] = encryptSecret('abcdef', SECRET).split(':');
    const tampered = Buffer.from(data, 'base64');
    tampered[0] ^= 0xff;
    expect(decryptSecret([v, iv, tag, tampered.toString('base64')].join(':'), SECRET)).toBeNull();
  });

  it.each(['', 'basura', 'v2:a:b:c', 'v1:a:b'])('formato inválido %p → null', (payload) => {
    expect(decryptSecret(payload, SECRET)).toBeNull();
  });

  it('rechaza cifrar con un secreto corto o vacío', () => {
    expect(() => encryptSecret('abc', 'corto')).toThrow(/AI_KEYS_ENCRYPTION_SECRET/);
    expect(() => encryptSecret('abc', '')).toThrow();
    expect(decryptSecret(encryptSecret('abc', SECRET), 'corto')).toBeNull();
  });

  it('isUsableSecret exige el largo mínimo', () => {
    expect(isUsableSecret(SECRET)).toBe(true);
    expect(isUsableSecret('x'.repeat(MIN_SECRET_LENGTH - 1))).toBe(false);
    expect(isUsableSecret(undefined)).toBe(false);
    expect(isUsableSecret(null)).toBe(false);
  });
});

describe('ai-provider-catalog', () => {
  it('ofrece los 3 proveedores con el de defecto dentro de su lista', () => {
    expect(AI_PROVIDERS).toEqual(['gemini', 'openai', 'anthropic']);
    for (const provider of AI_PROVIDERS) {
      const info = AI_PROVIDER_CATALOG[provider];
      expect(info.models.map((m) => m.id)).toContain(info.default_model);
      expect(info.models[0].id).toBe(info.default_model);
      expect(info.keys_url).toMatch(/^https:\/\//);
    }
  });

  it('isAiProvider solo acepta los conocidos', () => {
    expect(isAiProvider('openai')).toBe(true);
    expect(isAiProvider('mistral')).toBe(false);
    expect(isAiProvider(undefined)).toBe(false);
    expect(isAiProvider(3)).toBe(false);
  });

  it('resolveProviderModel respeta un modelo del catálogo y si no usa el de defecto', () => {
    expect(resolveProviderModel('openai', 'gpt-5')).toBe('gpt-5');
    expect(resolveProviderModel('openai', ' gpt-5 ')).toBe('gpt-5');
    expect(resolveProviderModel('openai', 'gemini-pro-latest')).toBe('gpt-5-mini');
    expect(resolveProviderModel('anthropic', null)).toBe('claude-opus-5-5');
    expect(resolveProviderModel('gemini', '')).toBe('gemini-flash-lite-latest');
  });

  it('normalizeApiKey limpia espacios, saltos y comillas pegadas', () => {
    expect(normalizeApiKey('  "sk-abc\n123"  ')).toBe('sk-abc123');
    expect(normalizeApiKey("'AIza xyz'")).toBe('AIzaxyz');
    expect(normalizeApiKey(null)).toBe('');
    expect(normalizeApiKey(undefined)).toBe('');
  });

  it('keyLast4 devuelve solo el final', () => {
    expect(keyLast4('sk-ant-123456789')).toBe('6789');
    expect(keyLast4('ab')).toBe('ab');
  });
});

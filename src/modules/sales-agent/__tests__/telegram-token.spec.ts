import type { QueryRunner } from 'typeorm';

import { EncryptTelegramTokens1747014400000 } from '../../../database/migrations/1747014400000-encrypt-telegram-tokens';
import {
  openTelegramToken,
  sealTelegramToken,
  telegramTokenTransformer,
} from '../internal/telegram-token';

const SECRET = 'un-secreto-de-servidor-suficientemente-largo-123';
const TOKEN = '123456:ABC-def';
const previous = process.env.AI_KEYS_ENCRYPTION_SECRET;

beforeEach(() => {
  process.env.AI_KEYS_ENCRYPTION_SECRET = SECRET;
});
afterAll(() => {
  process.env.AI_KEYS_ENCRYPTION_SECRET = previous;
});

describe('token de Telegram cifrado', () => {
  it('lo guardado no contiene el token y se recupera al leer', () => {
    const stored = telegramTokenTransformer.to(TOKEN) as string;
    expect(stored.startsWith('v1:')).toBe(true);
    expect(stored).not.toContain('ABC');
    expect(telegramTokenTransformer.from(stored)).toBe(TOKEN);
  });

  it('respeta los vacíos', () => {
    expect(telegramTokenTransformer.to(null)).toBeNull();
    expect(telegramTokenTransformer.to(undefined)).toBeUndefined();
    expect(telegramTokenTransformer.from(null)).toBeNull();
  });

  it('un token antiguo en texto se sigue leyendo', () => {
    expect(openTelegramToken(TOKEN)).toBe(TOKEN);
  });

  it('con otro secreto o alterado no se entrega nada', () => {
    const stored = sealTelegramToken(TOKEN);
    process.env.AI_KEYS_ENCRYPTION_SECRET = `${SECRET}-otro`;
    expect(openTelegramToken(stored)).toBeNull();
    expect(openTelegramToken('v1:basura')).toBeNull();
  });

  it('sin secreto nunca se guarda en texto', () => {
    process.env.AI_KEYS_ENCRYPTION_SECRET = '';
    expect(() => telegramTokenTransformer.to(TOKEN)).toThrow();
  });
});

describe('migración EncryptTelegramTokens', () => {
  const runner = (rows: Array<{ id: string; telegram_token: string }>) => {
    const query = jest
      .fn()
      .mockImplementation((sql: string) => (sql.startsWith('SELECT') ? rows : []));
    return { query, runner: { query } as unknown as QueryRunner };
  };
  const migration = new EncryptTelegramTokens1747014400000();

  it('cifra cada token y es reversible', async () => {
    const up = runner([{ id: '7', telegram_token: TOKEN }]);
    await migration.up(up.runner);
    const [, [sealed, id]] = up.query.mock.calls[1] as [string, [string, string]];
    expect(id).toBe('7');
    expect(sealed).not.toContain('ABC');

    const down = runner([{ id: '7', telegram_token: sealed }]);
    await migration.down(down.runner);
    expect(down.query.mock.calls[1][1]).toEqual([TOKEN, '7']);
  });

  it('sin secreto y con tokens por cifrar falla sin escribir', async () => {
    process.env.AI_KEYS_ENCRYPTION_SECRET = '';
    const { query, runner: q } = runner([{ id: '7', telegram_token: TOKEN }]);
    await expect(migration.up(q)).rejects.toThrow('AI_KEYS_ENCRYPTION_SECRET');
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('sin tokens no exige secreto', async () => {
    process.env.AI_KEYS_ENCRYPTION_SECRET = '';
    await expect(migration.up(runner([]).runner)).resolves.toBeUndefined();
  });
});

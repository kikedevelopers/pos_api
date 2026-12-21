import type { MigrationInterface, QueryRunner } from 'typeorm';

import { isUsableSecret } from '../../modules/ai-providers/internal/secret-box';
import {
  openTelegramToken,
  sealTelegramToken,
} from '../../modules/sales-agent/internal/telegram-token';

interface Row {
  id: string;
  telegram_token: string;
}

/**
 * Cifra los tokens de Telegram guardados en texto. Sin
 * `AI_KEYS_ENCRYPTION_SECRET` y con tokens por cifrar, FALLA a propósito.
 */
export class EncryptTelegramTokens1747014400000 implements MigrationInterface {
  name = 'EncryptTelegramTokens1747014400000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const rows = (await queryRunner.query(
      `SELECT id, telegram_token FROM sales_bot_configs
        WHERE telegram_token <> '' AND telegram_token NOT LIKE 'v1:%'`,
    )) as Row[];
    if (rows.length === 0) {
      return;
    }
    if (!isUsableSecret(process.env.AI_KEYS_ENCRYPTION_SECRET?.trim())) {
      throw new Error(
        'Falta AI_KEYS_ENCRYPTION_SECRET: no se pueden cifrar los tokens de Telegram.',
      );
    }
    for (const row of rows) {
      await queryRunner.query(`UPDATE sales_bot_configs SET telegram_token = $1 WHERE id = $2`, [
        sealTelegramToken(row.telegram_token),
        row.id,
      ]);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const rows = (await queryRunner.query(
      `SELECT id, telegram_token FROM sales_bot_configs WHERE telegram_token LIKE 'v1:%'`,
    )) as Row[];
    for (const row of rows) {
      const token = openTelegramToken(row.telegram_token);
      if (token) {
        await queryRunner.query(`UPDATE sales_bot_configs SET telegram_token = $1 WHERE id = $2`, [
          token,
          row.id,
        ]);
      }
    }
  }
}

import type { QueryRunner } from 'typeorm';

import { AddUnansweredConversationsIndex1747015900000 } from '../1747015900000-add-unanswered-conversations-index';

const run = async (direction: 'up' | 'down'): Promise<string> => {
  const query = jest.fn((_sql: string) => Promise.resolve());
  await new AddUnansweredConversationsIndex1747015900000()[direction]({
    query,
  } as unknown as QueryRunner);
  return query.mock.calls.map(([sql]) => sql.replace(/\s+/g, ' ').trim()).join(';');
};

describe('AddUnansweredConversationsIndex', () => {
  it('crea un índice parcial: solo las conversaciones que esperan respuesta', async () => {
    await expect(run('up')).resolves.toBe(
      'CREATE INDEX IF NOT EXISTS "idx_sales_bot_conversations_unanswered" ON "sales_bot_conversations" ("last_message_at") WHERE "last_message_author" = \'customer\'',
    );
  });

  it('revierte el mismo índice', async () => {
    await expect(run('down')).resolves.toBe(
      'DROP INDEX IF EXISTS "idx_sales_bot_conversations_unanswered"',
    );
  });
});

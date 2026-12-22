import type { DataSource } from 'typeorm';

import { FeaturePresentationsService } from '@/modules/feature-presentations/feature-presentations.service';

import { tryInitDataSource } from './helpers/e2e-db';

/** E2E (BD REAL) — la marca de "vista" es una sola por usuario y presentación. */
describe('Presentaciones de funciones (BD real)', () => {
  let db: DataSource | null = null;

  beforeAll(async () => {
    db = await tryInitDataSource();
  });
  afterAll(async () => {
    await db?.destroy();
  });

  it('guarda una vez, no mezcla usuarios y se borra con el usuario', async () => {
    if (!db) return;
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const [{ id }] = await runner.query('SELECT id::int AS id FROM users ORDER BY id LIMIT 1');
      const service = new FeaturePresentationsService(runner as unknown as DataSource);
      const key = `e2e-${Date.now()}`;

      await service.markSeen(id, key);
      await service.markSeen(id, key);

      const { keys } = await service.listSeen(id);
      expect(keys.filter((k) => k === key)).toHaveLength(1);
      await expect(service.listSeen(-1)).resolves.toEqual({ keys: [] });

      const [{ delete_rule }] = await runner.query(
        `SELECT delete_rule FROM information_schema.referential_constraints
          WHERE constraint_name LIKE 'feature_presentation_views%'`,
      );
      expect(delete_rule).toBe('CASCADE');
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });
});

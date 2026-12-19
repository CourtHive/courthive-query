// READ_MODEL_TABLES and the outbox epoch, against a REAL Postgres: persistence is a catalog property, the switch order
// is enforced by foreign keys, and the epoch is followed through real cursor writes — none of which a mock can check.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

import { readModelTables, reconcileReadModelPersistence } from '../../modules/projection/readModelPersistence';
import { ProjectionConsumerService } from '../../modules/projection/projection-consumer.service';
import { createScratchDatabase, Scratch } from './harness';

describe('read-model table persistence and the outbox epoch', () => {
  let scratch: Scratch;
  let pool: Pool;

  const persistence = async () =>
    Object.fromEntries(
      (
        await pool.query(
          `SELECT relname, relpersistence FROM pg_class
            WHERE relkind = 'r' AND relnamespace = current_schema()::regnamespace
              AND (relname LIKE 'query\\_%' OR relname = 'projection_queue')`,
        )
      ).rows.map((r) => [r.relname, r.relpersistence]),
    );

  beforeAll(async () => {
    scratch = await createScratchDatabase('persistence');
    pool = scratch.pool;
  }, 60000);

  afterAll(async () => {
    await scratch?.drop();
  });

  describe('READ_MODEL_TABLES', () => {
    beforeEach(async () => {
      await reconcileReadModelPersistence(pool, 'logged');
      await pool.query('ALTER TABLE projection_queue SET LOGGED');
    });

    it('follow: logged while the outbox is logged — nothing to switch', async () => {
      expect(await reconcileReadModelPersistence(pool, 'follow')).toEqual({ wanted: 'p', switched: [] });
    });

    it('follow: every read-model table unlogged once the outbox is, the cursor kept logged, and idempotent', async () => {
      await pool.query('ALTER TABLE projection_queue SET UNLOGGED');
      const { wanted, switched } = await reconcileReadModelPersistence(pool, 'follow');
      expect(wanted).toBe('u');
      expect([...switched].sort()).toEqual(readModelTables().sort());

      const tables = await persistence();
      for (const table of readModelTables()) expect({ table, p: tables[table] }).toEqual({ table, p: 'u' });
      expect(tables.query_projection_cursor).toBe('p');

      // a restart with the same setting switches nothing
      expect(await reconcileReadModelPersistence(pool, 'follow')).toEqual({ wanted: 'u', switched: [] });
    });

    it('logged: every read-model table logged even while the outbox is unlogged', async () => {
      await pool.query('ALTER TABLE projection_queue SET UNLOGGED');
      await reconcileReadModelPersistence(pool, 'follow');
      const { wanted, switched } = await reconcileReadModelPersistence(pool, 'logged');
      expect(wanted).toBe('p');
      expect(switched).toHaveLength(readModelTables().length);
      const tables = await persistence();
      for (const table of readModelTables()) expect({ table, p: tables[table] }).toEqual({ table, p: 'p' });
    });

    it('refuses, altering nothing, while a table outside the read model references it', async () => {
      await pool.query('ALTER TABLE projection_queue SET UNLOGGED');
      await pool.query(
        'CREATE TABLE outside_reference (tournament_id TEXT REFERENCES query_tournaments (tournament_id))',
      );
      try {
        await expect(reconcileReadModelPersistence(pool, 'follow')).rejects.toThrow(
          /refused: tables outside the read model reference it \(outside_reference → query_tournaments\)/,
        );
        expect((await persistence()).query_tournaments).toBe('p');
      } finally {
        await pool.query('DROP TABLE outside_reference');
      }
    });
  });

  describe('the outbox epoch, through a simulated crash', () => {
    const enqueue = (tournamentId: string, name: string) =>
      pool.query(
        `INSERT INTO projection_queue (tournament_id, op, table_name, row_key, row_data, topic)
         VALUES ($1, 'upsert', 'tournaments', $2, $3, 'verify')`,
        [
          tournamentId,
          JSON.stringify({ tournament_id: tournamentId }),
          JSON.stringify({ tournament_id: tournamentId, tournament_name: name }),
        ],
      );
    const cursor = async () =>
      (
        await pool.query(
          `SELECT last_seq, outbox_epoch::text AS epoch FROM query_projection_cursor WHERE consumer_id = 'default'`,
        )
      ).rows[0];
    const nameOf = async (tournamentId: string) =>
      (await pool.query('SELECT tournament_name FROM query_tournaments WHERE tournament_id = $1', [tournamentId]))
        .rows[0]?.tournament_name;

    it('holds while the sentinel is gone, then resets and applies the rebuild under the new epoch', async () => {
      await pool.query('TRUNCATE projection_queue RESTART IDENTITY');
      await pool.query(
        `UPDATE query_projection_cursor SET last_seq = 0, outbox_epoch = NULL WHERE consumer_id = 'default'`,
      );
      const first = (await pool.query('SELECT epoch::text AS epoch FROM projection_outbox_sentinel')).rows[0].epoch;

      // before the crash: three rows drained under the first epoch
      await enqueue('ta', 'A');
      await enqueue('tb', 'B');
      await enqueue('tc', 'C');
      const svc = new ProjectionConsumerService(pool);
      await svc.poll();
      expect(await cursor()).toEqual({ last_seq: '3', epoch: first });

      // the crash: the unlogged outbox, its sequence and the sentinel come back empty
      await pool.query('TRUNCATE projection_queue RESTART IDENTITY');
      await pool.query('DELETE FROM projection_outbox_sentinel');
      await enqueue('ta', 'A rebuilt'); // a CFS save lands before Projection-Producer has recovered
      await svc.poll();
      expect(await nameOf('ta')).toBe('A'); // held: nothing applied
      expect((await svc.getStatus()).outboxRecovering).toBe(true);

      // the producer recovers: a new epoch, and the rebuild's spans follow
      await pool.query('INSERT INTO projection_outbox_sentinel DEFAULT VALUES');
      await enqueue('tb', 'B rebuilt');
      const second = (await pool.query('SELECT epoch::text AS epoch FROM projection_outbox_sentinel')).rows[0].epoch;
      await svc.poll();

      // the cursor restarted at 0, so seq 1 (below the old cursor of 3) was not skipped
      expect(await nameOf('ta')).toBe('A rebuilt');
      expect(await nameOf('tb')).toBe('B rebuilt');
      expect(await cursor()).toEqual({ last_seq: '2', epoch: second });
      expect(await svc.getStatus()).toMatchObject({ outboxResets: 1, outboxRecovering: false });
    });
  });
});

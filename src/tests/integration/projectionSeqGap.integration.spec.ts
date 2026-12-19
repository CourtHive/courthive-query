// The projection consumer's seq-gap guard and span-by-id selection, against a
// REAL Postgres — the only place either can be shown to work, because both
// rest on Postgres behaviour a mock can only assert:
//
//   * BIGSERIAL assigns `seq` at INSERT, not at COMMIT. Two connections can
//     commit out of seq order, so a consumer reading `seq > cursor` sees a
//     higher seq before a lower one exists. The guard must hold below the
//     missing seq until the transaction holding it commits or rolls back, and
//     it decides that with `pg_current_snapshot()` — real txids, real xmin.
//
//   * `projection_queue.snapshot_id` is detected through information_schema,
//     so the consumer picks the column up when CFS adds it.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool, PoolClient } from 'pg';

import { ProjectionConsumerService } from '../../modules/projection/projection-consumer.service';
import { createScratchDatabase, Scratch } from './harness';

const INSERT_ROW = `INSERT INTO projection_queue (tournament_id, op, table_name, row_key, row_data, topic)
  VALUES ($1, 'upsert', 'tournaments', $2, $3, 'gap') RETURNING seq`;

describe('ProjectionConsumerService — seq gaps against a real Postgres', () => {
  let scratch: Scratch;
  let pool: Pool;

  beforeAll(async () => {
    scratch = await createScratchDatabase('seqgap');
    pool = scratch.pool;
  }, 60000);

  afterAll(async () => {
    await scratch?.drop();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE projection_queue RESTART IDENTITY');
    await pool.query('DELETE FROM query_tournaments');
    await pool.query(`UPDATE query_projection_cursor SET last_seq = 0 WHERE consumer_id = 'default'`);
  });

  async function insertOn(client: Pool | PoolClient, tournamentId: string): Promise<number> {
    const res = await client.query(INSERT_ROW, [
      tournamentId,
      JSON.stringify({ tournament_id: tournamentId }),
      JSON.stringify({ tournament_id: tournamentId, tournament_name: `name ${tournamentId}` }),
    ]);
    return Number(res.rows[0].seq);
  }

  async function projected(): Promise<string[]> {
    const res = await pool.query('SELECT tournament_id FROM query_tournaments ORDER BY tournament_id');
    return res.rows.map((r) => r.tournament_id);
  }

  async function cursor(): Promise<number> {
    const res = await pool.query(`SELECT last_seq FROM query_projection_cursor WHERE consumer_id = 'default'`);
    return res.rows.length ? Number(res.rows[0].last_seq) : 0;
  }

  // Settling depends on the oldest transaction on the whole CLUSTER, not just
  // on the two this test opens; poll until it settles rather than assume one
  // poll is enough on a shared server.
  async function pollUntilSettled(svc: ProjectionConsumerService): Promise<void> {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await svc.poll();
      if ((await svc.getStatus()).pendingGapSeq === null) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('gap never settled — is another long-running transaction open on this cluster?');
  }

  // A failed assertion must not return A to the pool mid-transaction: its open
  // row lock would block the next test's TRUNCATE until the hook times out.
  // ROLLBACK after COMMIT is a harmless no-op warning.
  async function closeA(a: PoolClient): Promise<void> {
    await a.query('ROLLBACK').catch(() => undefined);
    a.release();
  }

  /** A holds a LOWER seq open while B inserts a HIGHER one and commits. */
  async function outOfOrderCommit(): Promise<{ a: PoolClient; seqA: number; seqB: number }> {
    const a = await pool.connect();
    await a.query('BEGIN');
    const seqA = await insertOn(a, 'ta');
    const seqB = await insertOn(pool, 'tb');
    expect(seqB).toBeGreaterThan(seqA);
    return { a, seqA, seqB };
  }

  it('does not advance past a lower seq until its transaction commits, then applies it', async () => {
    const { a, seqA, seqB } = await outOfOrderCommit();
    const svc = new ProjectionConsumerService(pool);
    try {
      await svc.poll();
      // B's row is visible, but A's lower seq is in flight: nothing may be applied past it.
      expect(await cursor()).toBe(0);
      expect(await projected()).toEqual([]);
      expect((await svc.getStatus()).pendingGapSeq).toBe(seqA);

      // Still open: the gap must not settle. The first of these polls records the reference
      // snapshot (one poll late, by design); the next ones run the xmin check against it.
      for (let i = 0; i < 3; i += 1) {
        await svc.poll();
        expect(await cursor()).toBe(0);
        expect((await svc.getStatus()).pendingGapSeq).toBe(seqA);
      }
      expect((svc as any).pendingGap.snapshot).not.toBeNull();

      await a.query('COMMIT');
    } finally {
      await closeA(a);
    }

    await pollUntilSettled(svc);

    expect(await projected()).toEqual(['ta', 'tb']);
    expect(await cursor()).toBe(seqB);
    const status = await svc.getStatus();
    expect(status.gapsSkipped).toBe(0);
    expect(status.applied).toBe(2);
  });

  it('skips and counts a lower seq whose transaction rolls back', async () => {
    const { a, seqB } = await outOfOrderCommit();
    const svc = new ProjectionConsumerService(pool);
    try {
      await svc.poll();
      expect(await cursor()).toBe(0);
      await a.query('ROLLBACK');
    } finally {
      await closeA(a);
    }

    await pollUntilSettled(svc);

    expect(await projected()).toEqual(['tb']);
    expect(await cursor()).toBe(seqB);
    expect((await svc.getStatus()).gapsSkipped).toBe(1);
  });

  it('detects projection_queue.snapshot_id once it is added, and selects a span body by it', async () => {
    const svc = new ProjectionConsumerService(pool);
    const detect = () => (svc as any).detectSnapshotIdColumn();
    expect(await detect()).toBe(false);

    await pool.query('ALTER TABLE projection_queue ADD COLUMN snapshot_id TEXT');
    try {
      expect(await detect()).toBe(true);

      const enqueue = (op: string, rowKey: any, rowData: any, snapshotId: string | null) =>
        pool.query(
          `INSERT INTO projection_queue (tournament_id, op, table_name, row_key, row_data, topic, snapshot_id)
           VALUES ('ts', $1, 'tournaments', $2, $3, 'snapshot', $4)`,
          [op, JSON.stringify(rowKey), JSON.stringify(rowData), snapshotId],
        );
      await enqueue('snapshot_begin', { snapshotId: 'snap-it' }, { tables: ['tournaments'], source: 'it' }, null);
      await enqueue('upsert', { tournament_id: 'ts' }, { tournament_id: 'ts', tournament_name: 'Span' }, 'snap-it');
      await enqueue('snapshot_end', { snapshotId: 'snap-it' }, { deltaCount: 1 }, null);

      const spy = vi.spyOn(pool, 'query');
      await svc.poll();
      const texts = spy.mock.calls.map((c) => String(c[0]));
      spy.mockRestore();

      expect(texts.some((t) => t.includes('WHERE snapshot_id = $1 AND tournament_id = $2'))).toBe(true);
      expect(texts.some((t) => t.includes('WHERE seq > $1 AND seq < $2'))).toBe(false);
      expect(await projected()).toEqual(['ts']);
      const status = await svc.getStatus();
      expect(status.snapshotsApplied).toBe(1);
      expect(status.lastError).toBeNull();
    } finally {
      await pool.query('ALTER TABLE projection_queue DROP COLUMN IF EXISTS snapshot_id');
    }
  });
});

// Outbox signals against a REAL Postgres: LISTEN and NOTIFY are session and commit behaviour, which a mock can only
// assert. What is shown here:
//
//   * a committed outbox row is applied when CFS's notification arrives, with the poll far away;
//   * `projection_applied` is sent after the rows are readable, and names their tournaments;
//   * a listener whose connection is terminated listens again and drains what was written meanwhile;
//   * a gap found by a woken drain keeps the poll interval before its reference snapshot.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, Pool, PoolClient } from 'pg';

import { ProjectionConsumerService } from '../../modules/projection/projection-consumer.service';
import { createScratchDatabase, Scratch } from './harness';
import {
  OUTBOX_WRITTEN_CHANNEL,
  OutboxSignals,
  PROJECTION_APPLIED_CHANNEL,
} from '../../modules/projection/outboxSignals';

const INSERT_ROW = `INSERT INTO projection_queue (tournament_id, op, table_name, row_key, row_data, topic)
  VALUES ($1, 'upsert', 'tournaments', $2, $3, 'signal') RETURNING seq`;

describe('outbox signals against a real Postgres', () => {
  let scratch: Scratch;
  let pool: Pool;
  let svc: ProjectionConsumerService | undefined;

  beforeAll(async () => {
    scratch = await createScratchDatabase('signals');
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

  afterEach(async () => {
    await svc?.onApplicationShutdown();
    svc = undefined;
    vi.unstubAllEnvs();
  });

  async function start(pollMs: number): Promise<ProjectionConsumerService> {
    vi.stubEnv('PROJECTION_POLL_MS', String(pollMs));
    const consumer = new ProjectionConsumerService(pool, new OutboxSignals(pool));
    svc = consumer;
    await consumer.onModuleInit();
    await vi.waitFor(async () => expect((await consumer.getStatus()).wakeListening).toBe(true), { timeout: 5000 });
    // the first drain and the drain that follows the start of listening both run before any row exists
    await new Promise((resolve) => setTimeout(resolve, 100));
    return consumer;
  }

  async function insertOn(client: Pool | PoolClient, tournamentId: string): Promise<number> {
    const res = await client.query(INSERT_ROW, [
      tournamentId,
      JSON.stringify({ tournament_id: tournamentId }),
      JSON.stringify({ tournament_id: tournamentId, tournament_name: `name ${tournamentId}` }),
    ]);
    return Number(res.rows[0].seq);
  }

  const written = () => pool.query('SELECT pg_notify($1, $2)', [OUTBOX_WRITTEN_CHANNEL, '']);

  async function projected(): Promise<string[]> {
    const res = await pool.query('SELECT tournament_id FROM query_tournaments ORDER BY tournament_id');
    return res.rows.map((r) => r.tournament_id);
  }

  it('applies a committed row when the notification arrives, with the poll a minute away', async () => {
    await start(60000);
    await insertOn(pool, 'tw');
    // Control: without the notification nothing drains it, so the poll is not what applies it below.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await projected()).toEqual([]);

    const sent = Date.now();
    await written();
    await vi.waitFor(async () => expect(await projected()).toEqual(['tw']), { timeout: 5000, interval: 5 });
    expect(Date.now() - sent).toBeLessThan(1000);
    expect((await svc!.getStatus()).wakes).toBeGreaterThanOrEqual(1);
  });

  it('announces the tournaments it applied, once their rows are readable', async () => {
    await start(60000);
    const listener = new Client({ ...pool.options, password: pool.options.password });
    await listener.connect();
    try {
      await listener.query(`LISTEN ${PROJECTION_APPLIED_CHANNEL}`);
      const heard = new Promise<{ ids: string[]; readable: string[] }>((resolve) => {
        listener.once('notification', (message) => {
          void projected().then((readable) => resolve({ ids: JSON.parse(message.payload ?? '[]'), readable }));
        });
      });
      await insertOn(pool, 'ta');
      await insertOn(pool, 'tb');
      await written();
      const { ids, readable } = await heard;
      expect(ids).toEqual(['ta', 'tb']);
      // read at the moment the announcement was heard
      expect(readable).toEqual(['ta', 'tb']);
      await vi.waitFor(async () => expect((await svc!.getStatus()).appliedAnnounced).toBe(1));
    } finally {
      await listener.end();
    }
  });

  it('listens again after its connection is terminated, and drains what was written meanwhile', async () => {
    const consumer = await start(60000);
    const sessions = await pool.query(
      `SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND query = 'LISTEN ${OUTBOX_WRITTEN_CHANNEL}' AND pid <> pg_backend_pid()`,
    );
    expect(sessions.rows).toHaveLength(1);
    await pool.query('SELECT pg_terminate_backend($1)', [sessions.rows[0].pid]);
    await vi.waitFor(async () => expect((await consumer.getStatus()).wakeListening).toBe(false), { timeout: 5000 });

    // Written while nobody listens: no notification can reach the consumer for this row.
    await insertOn(pool, 'tr');
    await written();
    expect(await projected()).toEqual([]);

    await vi.waitFor(async () => expect((await consumer.getStatus()).wakeListening).toBe(true), { timeout: 10000 });
    await vi.waitFor(async () => expect(await projected()).toEqual(['tr']), { timeout: 5000 });
  }, 30000);

  it('keeps a poll interval before the reference snapshot of a gap that a woken drain found', async () => {
    const pollMs = 500;
    const consumer = await start(pollMs);
    const a = await pool.connect();
    try {
      await a.query('BEGIN');
      const seqA = await insertOn(a, 'ta');
      const seqB = await insertOn(pool, 'tb');
      expect(seqB).toBeGreaterThan(seqA);
      await written();
      await vi.waitFor(async () => expect((await consumer.getStatus()).pendingGapSeq).toBe(seqA), { interval: 5 });
      const found = Date.now();
      const gap = (consumer as any).pendingGap;
      expect(gap.snapshotNotBefore).toBeGreaterThanOrEqual(found + pollMs - 100);

      // More wakes, and any scheduled poll inside the interval, leave the snapshot untaken and the cursor held.
      while (Date.now() < gap.snapshotNotBefore - 50) {
        await written();
        await new Promise((resolve) => setTimeout(resolve, 40));
        if (Date.now() < gap.snapshotNotBefore - 50) expect((consumer as any).pendingGap.snapshot).toBeNull();
      }
      expect(await projected()).toEqual([]);

      await a.query('COMMIT');
      await written();
    } finally {
      await a.query('ROLLBACK').catch(() => undefined);
      a.release();
    }
    await vi.waitFor(async () => expect(await projected()).toEqual(['ta', 'tb']), { timeout: 10000, interval: 50 });
    const status = await consumer.getStatus();
    expect(status.gapsSkipped).toBe(0);
    expect(status.pendingGapSeq).toBeNull();
  }, 30000);
});

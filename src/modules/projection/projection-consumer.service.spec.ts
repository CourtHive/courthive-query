import { ProjectionConsumerService } from './projection-consumer.service';
import { TABLE_META } from './tableMeta';

// A configurable mock pg Pool. Routes queries by a substring of the SQL text so
// the tests can assert on cursor reads/advances, batch drains, and per-delta
// application without a real database.
interface MockConfig {
  cursor: number;
  batches: any[][]; // successive projection_queue batch results
  queueMissing?: boolean;
  failOn?: (text: string) => boolean;
  outboxEpoch?: string | null | (() => string | null | undefined);
  recordedEpoch?: string | null;
  failSeqs?: Set<number>; // delta seqs whose apply query should throw
  queueMax?: number;
  /** false => pg_try_advisory_lock returns false, i.e. another consumer owns this database. */
  lockGranted?: boolean;
  /** Cursor CAS matches nothing, i.e. another writer moved it under us. */
  cursorMovedUnderUs?: boolean;
  /** Report a pre-022 primary key for query_structures, i.e. this build is stale. */
  staleSchema?: boolean;
  /** Answers to the gap-settled check, one per call; the last repeats. Defaults to settled. */
  settled?: boolean[];
  /** Whether information_schema reports projection_queue.snapshot_id. */
  snapshotIdColumn?: boolean;
}

function makePool(cfg: MockConfig) {
  const advanced: number[] = [];
  const applied: { text: string; values: any[] }[] = [];
  let batchIdx = 0;
  let settledIdx = 0;
  const snapshots: string[] = [];
  const settleChecks: string[] = [];
  const control: string[] = [];
  const epochWrites: { text: string; values: any[] }[] = [];

  const undefinedTable = () =>
    Object.assign(new Error('relation "projection_queue" does not exist'), { code: '42P01' });

  // CFS's outbox sentinel (migration 075) and the epoch the cursor records. The sentinel is absent unless the test gives
  // an epoch; `null` is a crash not yet recovered (the table is there, the row is not). A function is re-asked on every
  // poll. Returns undefined for any other statement.
  const outboxEpochRoute = (text: string, values?: any[]) => {
    if (text.includes('FROM projection_outbox_sentinel')) {
      const epoch = typeof cfg.outboxEpoch === 'function' ? cfg.outboxEpoch() : cfg.outboxEpoch;
      if (epoch === undefined) {
        throw Object.assign(new Error('relation "projection_outbox_sentinel" does not exist'), { code: '42P01' });
      }
      return { rows: epoch === null ? [] : [{ epoch }] };
    }
    if (text.includes('outbox_epoch =')) {
      epochWrites.push({ text, values: values ?? [] });
      // the reset moves the cursor by compare-and-swap; the adoption only records the epoch
      if (!text.includes('last_seq = 0')) return { rows: [], rowCount: 1 };
      if (cfg.cursorMovedUnderUs) return { rows: [], rowCount: 0 };
      advanced.push(0);
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('outbox_epoch, last_seq FROM query_projection_cursor')) {
      return { rows: [{ last_seq: cfg.cursor, outbox_epoch: cfg.recordedEpoch ?? null }] };
    }
    return undefined;
  };

  const query = vi.fn(async (text: string, values?: any[]) => {
    // Deltas apply on a connected client inside a transaction: its control statements are not applies.
    if (/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT |RELEASE SAVEPOINT |ROLLBACK TO SAVEPOINT )/.test(text.trim())) {
      control.push(text.trim());
      return { rows: [] };
    }
    if (cfg.failOn?.(text)) throw new Error('FK violation');
    const epochAnswer = outboxEpochRoute(text, values);
    if (epochAnswer) return epochAnswer;
    if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: cfg.lockGranted !== false }] };
    if (text.includes('FROM pg_constraint')) {
      // Derived from the registry so this harness cannot drift from the real key shapes.
      const rows = Object.entries(TABLE_META).map(([table, meta]) => ({
        table_name: `query_${table}`,
        columns: cfg.staleSchema && table === 'structures' ? ['structure_id'] : [...meta.pk],
      }));
      return { rows };
    }
    if (text.includes('pg_advisory_unlock')) return { rows: [{}] };
    if (text.includes('pg_current_snapshot()::text')) {
      const snapshot = `${100 + snapshots.length}:${110 + snapshots.length}:`;
      snapshots.push(snapshot);
      return { rows: [{ snapshot }] };
    }
    if (text.includes('pg_snapshot_xmin')) {
      settleChecks.push(String(values?.[0]));
      const answers = cfg.settled ?? [true];
      const settled = answers[Math.min(settledIdx, answers.length - 1)];
      settledIdx += 1;
      return { rows: [{ settled }] };
    }
    if (text.includes('information_schema.columns')) return { rows: cfg.snapshotIdColumn ? [{ present: 1 }] : [] };
    if (text.includes('last_seq FROM query_projection_cursor')) return { rows: [{ last_seq: cfg.cursor }] };
    if (text.includes('FROM projection_queue WHERE seq >')) {
      if (cfg.queueMissing) throw undefinedTable();
      const batch = cfg.batches[batchIdx] ?? [];
      batchIdx += 1;
      return { rows: batch };
    }
    if (text.includes('COALESCE(MAX(seq)')) {
      if (cfg.queueMissing) throw undefinedTable();
      return { rows: [{ max_seq: cfg.queueMax ?? 0 }] };
    }
    // Cursor advance — both the first-write INSERT and the compare-and-swap UPDATE.
    if (text.includes('query_projection_cursor')) {
      if (cfg.cursorMovedUnderUs) return { rows: [], rowCount: 0 };
      advanced.push(Number(values?.[1]));
      return { rows: [], rowCount: 1 };
    }
    // a delta apply query (INSERT INTO "<table>" / DELETE FROM "<table>")
    applied.push({ text, values: values ?? [] });
    return { rows: [] };
  });

  // `connect()` hands back a client backed by the same router; the service keeps it for the
  // life of the process to hold the advisory lock.
  const released: number[] = [];
  const connect = vi.fn(async () => ({
    query,
    release: () => released.push(1),
  }));

  return {
    pool: { query, connect } as any,
    advanced,
    applied,
    released,
    snapshots,
    settleChecks,
    control,
    epochWrites,
  };
}

// Build an outbox row; the delta apply is made to throw by wrapping the pool.
function row(seq: number, overrides: Partial<any> = {}) {
  return {
    seq,
    tournament_id: 't1',
    op: 'upsert',
    table_name: 'tournaments',
    row_key: {},
    row_data: { tournament_id: 't1', tournament_name: `n${seq}` },
    topic: 'touchTournament',
    ...overrides,
  };
}

describe('ProjectionConsumerService', () => {
  /**
   * A SECOND, stale consumer once drained the same database, sharing this cursor row. Its DELETEs
   * applied and its UPSERTs failed on a stale ON CONFLICT target; skip-and-surface advanced the
   * SHARED cursor anyway, so whenever it won the race a delete landed and the re-insert did not.
   * A read table lost most of its rows and nothing in the system could notice — the cursor write
   * was a blind upsert.
   *
   * Two independent guards, because they fail at different moments: the lock stops a second
   * instance from ever draining, and the CAS catches any writer the lock cannot see (a script, a
   * host that took the lock first, a future consumer on another key).
   */
  describe('a second consumer on the same database', () => {
    it('refuses to drain when another instance holds the singleton lock', async () => {
      const { pool, advanced, applied } = makePool({
        cursor: 0,
        batches: [[row(1), row(2)]],
        lockGranted: false,
      });
      const svc = new ProjectionConsumerService(pool);
      await svc.onModuleInit();
      await new Promise((resolve) => setImmediate(resolve));
      await svc.poll();

      // The harm is not "it does less work" — it is that a second instance must not touch the
      // cursor at all. Assert BOTH: no deltas applied, and no cursor movement.
      expect(applied).toEqual([]);
      expect(advanced).toEqual([]);

      const status = await svc.getStatus();
      expect(status.halted).toMatch(/singleton lock/i);
    });

    it('halts when the cursor moved under it, instead of interleaving two streams', async () => {
      const { pool, applied } = makePool({
        cursor: 5,
        batches: [[row(6), row(7)], [row(8)]],
        cursorMovedUnderUs: true,
      });
      const svc = new ProjectionConsumerService(pool);
      await svc.onModuleInit();
      // onModuleInit kicks a drain without awaiting it; let that settle before measuring, or the
      // assertion races the very thing it is measuring.
      await new Promise((resolve) => setImmediate(resolve));

      // The first batch's deltas were applied before the CAS failed — unavoidable and harmless,
      // since they are idempotent. What must NOT happen is carrying on to the next batch.
      const appliedInFirstBatch = applied.length;
      expect(appliedInFirstBatch).toBeGreaterThan(0);

      await svc.poll();
      expect(applied.length).toBe(appliedInFirstBatch); // no second batch

      const status = await svc.getStatus();
      expect(status.halted).toMatch(/cursor moved under this consumer/i);
      expect(status.lastError).toMatch(/expected 5, found 5/);
    });

    it("refuses to drain when this build's primary keys disagree with the database", async () => {
      const { pool, advanced, applied } = makePool({
        cursor: 0,
        batches: [[row(1), row(2)]],
        staleSchema: true,
      });
      const svc = new ProjectionConsumerService(pool);
      await svc.onModuleInit();
      await new Promise((resolve) => setImmediate(resolve));
      await svc.poll();

      // A stale build applies deletes and drops the matching inserts. It must touch nothing.
      expect(applied).toEqual([]);
      expect(advanced).toEqual([]);

      const status = await svc.getStatus();
      expect(status.halted).toMatch(/schema does not match this build/i);
      expect(status.halted).toContain('query_structures');
    });

    it('releases the singleton on shutdown so a redeploy can claim it immediately', async () => {
      const { pool } = makePool({ cursor: 0, batches: [[]] });
      const svc = new ProjectionConsumerService(pool);
      await svc.onModuleInit();
      await svc.onApplicationShutdown();

      const unlocks = pool.query.mock.calls.filter((c: any[]) => String(c[0]).includes('pg_advisory_unlock'));
      expect(unlocks).toHaveLength(1);
    });
  });

  it('applies a batch in seq order and advances the cursor to the max seq', async () => {
    const { pool, advanced, applied } = makePool({ cursor: 0, batches: [[row(1), row(2)]] });
    const svc = new ProjectionConsumerService(pool);
    await svc.poll();

    expect(applied).toHaveLength(2);
    expect(applied.every((q) => q.text.includes('INSERT INTO "query_tournaments"'))).toBe(true);
    expect(advanced).toEqual([2]);

    const status = await svc.getStatus();
    expect(status.lastSeq).toBe(2);
    expect(status.applied).toBe(2);
    expect(status.failures).toBe(0);
  });

  it('skips + counts a failing delta but still advances past it (poison-pill safe)', async () => {
    const failing = row(6, { table_name: 'match_ups', row_data: { match_up_id: 'm6', tournament_id: 't1' } });
    // make the seq-6 apply throw
    const { pool, advanced, applied, control } = makePool({
      cursor: 4,
      batches: [[row(5), failing, row(7)]],
      failOn: (text) => text.includes('INSERT INTO "query_match_ups"'),
    });

    const svc = new ProjectionConsumerService(pool);
    (svc as any).lastSeq = 4; // the cursor onModuleInit would have read
    await svc.poll();

    const status = await svc.getStatus();
    expect(status.applied).toBe(2); // the rows either side of the poison row still land
    expect(status.failures).toBe(1);
    expect(status.lastError).toContain('seq 6');
    expect(advanced).toEqual([7]); // advanced past the poison row
    // the run rolled back once and was replayed row by row, the poison row in a savepoint that rolled back
    expect(control).toEqual([
      'BEGIN',
      'ROLLBACK',
      'BEGIN',
      'SAVEPOINT delta',
      'RELEASE SAVEPOINT delta',
      'SAVEPOINT delta',
      'ROLLBACK TO SAVEPOINT delta',
      'SAVEPOINT delta',
      'RELEASE SAVEPOINT delta',
      'COMMIT',
    ]);
    // the failed run sent seq 5 and stopped at seq 6; the replay sent 5 and 7 again, and only the replay committed
    expect(applied.filter((a) => a.text.includes('"query_tournaments"'))).toHaveLength(3);
  });

  /**
   * CFS's outbox epoch (CFS migration 075). An unlogged outbox and its sequence restart after a crash, so a cursor can
   * sit above every new seq; the epoch is how the consumer tells, on every poll.
   */
  describe('the outbox epoch', () => {
    it('adopts the first epoch it sees without moving the cursor', async () => {
      const { pool, advanced, epochWrites } = makePool({ cursor: 4, outboxEpoch: 'e-1', batches: [[row(5)]] });
      const svc = new ProjectionConsumerService(pool);
      (svc as any).lastSeq = 4;
      await svc.poll();

      expect(epochWrites).toHaveLength(1);
      expect(epochWrites[0].text).not.toContain('last_seq = 0');
      expect(epochWrites[0].values).toEqual(['default', 'e-1']);
      expect(advanced).toEqual([5]); // drained as usual
      const status = await svc.getStatus();
      expect(status).toMatchObject({ outboxEpoch: 'e-1', outboxResets: 0, outboxRecovering: false });
    });

    it('on a new epoch resets the cursor to 0 and drains the restarted outbox from its first seq', async () => {
      // the cursor was at 50; the outbox restarted and now holds seqs 1-2 of the rebuild
      const { pool, advanced, applied, epochWrites } = makePool({
        cursor: 50,
        outboxEpoch: 'e-2',
        batches: [[row(1), row(2)]],
      });
      const svc = new ProjectionConsumerService(pool);
      (svc as any).lastSeq = 50;
      (svc as any).outboxEpoch = 'e-1';
      await svc.poll();

      // the reset is a compare-and-swap from the cursor this consumer holds
      expect(epochWrites).toHaveLength(1);
      expect(epochWrites[0].text).toContain('last_seq = 0');
      expect(epochWrites[0].values).toEqual(['default', 'e-2', 50]);
      expect(applied).toHaveLength(2); // the rebuild's rows were not skipped
      expect(advanced).toEqual([0, 2]);
      expect(await svc.getStatus()).toMatchObject({ outboxEpoch: 'e-2', outboxResets: 1, lastSeq: 2 });
    });

    it('holds, applying nothing, while the sentinel row is missing, then resets once it is rewritten', async () => {
      let epoch: string | null = null; // the crash emptied the sentinel; the producer has not recovered yet
      const { pool, advanced, applied } = makePool({
        cursor: 50,
        outboxEpoch: () => epoch,
        batches: [[row(1)]],
      });
      const svc = new ProjectionConsumerService(pool);
      (svc as any).lastSeq = 50;
      (svc as any).outboxEpoch = 'e-1';

      await svc.poll();
      expect(applied).toHaveLength(0);
      expect(advanced).toEqual([]);
      expect(await svc.getStatus()).toMatchObject({ outboxRecovering: true, lastSeq: 50 });

      epoch = 'e-2'; // Projection-Producer requested the rebuild under a new epoch
      await svc.poll();
      expect(applied).toHaveLength(1);
      expect(await svc.getStatus()).toMatchObject({ outboxRecovering: false, outboxResets: 1, lastSeq: 1 });
    });

    it('halts, like any cursor move it did not make, when the reset finds the cursor moved', async () => {
      const { pool, applied } = makePool({
        cursor: 50,
        outboxEpoch: 'e-2',
        cursorMovedUnderUs: true,
        batches: [[row(1)]],
      });
      const svc = new ProjectionConsumerService(pool);
      (svc as any).lastSeq = 50;
      (svc as any).outboxEpoch = 'e-1';
      await svc.poll();

      expect(applied).toHaveLength(0);
      expect((await svc.getStatus()).halted).toContain('cursor moved under this consumer');
    });
  });

  it('applies a run of deltas in ONE transaction: one commit for the run, not one per row', async () => {
    const { pool, advanced, applied, control } = makePool({ cursor: 4, batches: [[row(5), row(6), row(7)]] });
    const svc = new ProjectionConsumerService(pool);
    (svc as any).lastSeq = 4;
    await svc.poll();

    expect(control).toEqual(['BEGIN', 'COMMIT']);
    expect(applied).toHaveLength(3);
    expect(advanced).toEqual([7]);
    expect((await svc.getStatus()).applied).toBe(3);
  });

  it('waits quietly when projection_queue does not exist yet (does not advance)', async () => {
    const { pool, advanced } = makePool({ cursor: 0, batches: [], queueMissing: true });
    const svc = new ProjectionConsumerService(pool);
    await svc.poll();

    const status = await svc.getStatus();
    expect(advanced).toEqual([]);
    expect(status.queuePresent).toBe(false);
    expect(status.queueMaxSeq).toBeNull();
    expect(status.lag).toBeNull();
  });

  it('computes lag as queueMax - lastSeq', async () => {
    const { pool } = makePool({ cursor: 10, batches: [[]], queueMax: 25 });
    const svc = new ProjectionConsumerService(pool);
    await svc.poll(); // empty batch, lastSeq stays 10 (poll reads cursor via readBatch only)
    // lastSeq is seeded from onModuleInit normally; emulate by reading cursor
    const status = await svc.getStatus();
    expect(status.queueMaxSeq).toBe(25);
    // lastSeq defaults 0 without onModuleInit; lag = 25 - 0
    expect(status.lag).toBe(25);
  });

  it('drains successive batches across polls', async () => {
    const { pool, advanced } = makePool({ cursor: 0, batches: [[row(1)], [row(2)]] });
    const svc = new ProjectionConsumerService(pool);
    await svc.poll();
    await svc.poll();
    const status = await svc.getStatus();
    expect(status.applied).toBe(2);
    expect(advanced).toEqual([1, 2]);
  });

  it('detects projection_queue.snapshot_id at startup and reports it', async () => {
    const { pool } = makePool({ cursor: 0, batches: [], snapshotIdColumn: true });
    const svc = new ProjectionConsumerService(pool);
    expect((await svc.getStatus()).snapshotIdColumn).toBeNull();

    await svc.onModuleInit();
    await svc.onApplicationShutdown();

    expect((await svc.getStatus()).snapshotIdColumn).toBe(true);
  });

  /**
   * `projection_queue.seq` is a BIGSERIAL, assigned at INSERT and not at COMMIT. A slow
   * transaction holding seq 3 can commit after one holding seq 4 has been read; a cursor that
   * moved to 4 would never read 3. The guard applies only the contiguous run below a gap, then
   * holds until every transaction in flight when the gap appeared has finished.
   */
  describe('seq gaps', () => {
    const gapped = () => [row(1), row(2), row(4), row(5)];
    const batchReads = (pool: any) =>
      pool.query.mock.calls.filter((c: any[]) => String(c[0]).includes('FROM projection_queue WHERE seq >'));

    it('applies the run below a gap and holds the cursor there', async () => {
      const { pool, advanced, applied, snapshots } = makePool({ cursor: 0, batches: [gapped()] });
      const svc = new ProjectionConsumerService(pool);
      await svc.poll();

      expect(applied).toHaveLength(2);
      expect(advanced).toEqual([2]);
      // No reference snapshot on the detecting poll: it is taken one poll late.
      expect(snapshots).toHaveLength(0);

      const status = await svc.getStatus();
      expect(status.lastSeq).toBe(2);
      expect(status.pendingGapSeq).toBe(3);
      expect(status.pendingGapHeldMs).toBeGreaterThanOrEqual(0);
    });

    it('applies nothing when the gap is the first seq after the cursor', async () => {
      const { pool, advanced, applied } = makePool({ cursor: 0, batches: [[row(2), row(3)]] });
      const svc = new ProjectionConsumerService(pool);
      await svc.poll();

      expect(applied).toEqual([]);
      expect(advanced).toEqual([]);
      expect((await svc.getStatus()).pendingGapSeq).toBe(1);
    });

    it('never settles on the poll that records the reference snapshot', async () => {
      // A seq is drawn a moment before its transaction gets an xid; a snapshot taken in that
      // window would not count the transaction as in flight. So the snapshot is taken on the
      // poll after detection, and that poll does nothing else — even when xmin would pass.
      const { pool, advanced, settleChecks, snapshots } = makePool({
        cursor: 0,
        batches: [gapped(), [row(4), row(5)]],
        settled: [true],
      });
      const svc = new ProjectionConsumerService(pool);
      await svc.poll(); // detects the gap
      await svc.poll(); // records the snapshot

      expect(snapshots).toHaveLength(1);
      expect(settleChecks).toEqual([]);
      expect(batchReads(pool)).toHaveLength(1);
      expect(advanced).toEqual([2]);
      expect((await svc.getStatus()).pendingGapSeq).toBe(3);

      await svc.poll(); // settles against THAT snapshot, then re-reads

      expect(settleChecks).toEqual([snapshots[0]]);
      expect(advanced).toEqual([2, 5]);
      expect((await svc.getStatus()).pendingGapSeq).toBeNull();
    });

    it('does not read past the gap while a transaction that could fill it is still open', async () => {
      const { pool, advanced, applied, settleChecks, snapshots } = makePool({
        cursor: 0,
        batches: [gapped(), [row(3), row(4), row(5)]],
        settled: [false, false],
      });
      const svc = new ProjectionConsumerService(pool);
      await svc.poll(); // detect
      await svc.poll(); // snapshot
      await svc.poll(); // held
      await svc.poll(); // held

      expect(applied).toHaveLength(2);
      expect(advanced).toEqual([2]);
      // Asked twice, both times against the one recorded snapshot.
      expect(snapshots).toHaveLength(1);
      expect(settleChecks).toEqual([snapshots[0], snapshots[0]]);
      // The batch that would carry the late row was never read.
      expect(batchReads(pool)).toHaveLength(1);
      expect((await svc.getStatus()).pendingGapSeq).toBe(3);
    });

    it('applies a late-committed row in seq order once the gap settles', async () => {
      const { pool, advanced, applied } = makePool({
        cursor: 0,
        batches: [gapped(), [row(3), row(4), row(5)]],
        settled: [false, true],
      });
      const svc = new ProjectionConsumerService(pool);
      await svc.poll(); // detect
      await svc.poll(); // snapshot
      await svc.poll(); // held
      await svc.poll(); // settled: re-read from the cursor

      expect(applied.map((q) => q.values[1])).toEqual(['n1', 'n2', 'n3', 'n4', 'n5']);
      expect(advanced).toEqual([2, 5]);

      const status = await svc.getStatus();
      expect(status.pendingGapSeq).toBeNull();
      expect(status.pendingGapHeldMs).toBeNull();
      expect(status.gapsSkipped).toBe(0);
    });

    it('skips and counts a seq that never commits (rolled back)', async () => {
      const { pool, advanced, applied } = makePool({
        cursor: 0,
        batches: [gapped(), [row(4), row(5)]],
        settled: [true],
      });
      const svc = new ProjectionConsumerService(pool);
      vi.spyOn((svc as any).logger, 'debug').mockImplementation(() => undefined);
      await svc.poll(); // detect
      await svc.poll(); // snapshot
      await svc.poll(); // settled

      expect(applied).toHaveLength(4);
      expect(advanced).toEqual([2, 5]);
      expect((svc as any).logger.debug).toHaveBeenCalledTimes(1);

      const status = await svc.getStatus();
      expect(status.gapsSkipped).toBe(1);
      expect(status.pendingGapSeq).toBeNull();
    });

    it('treats a gap above the settled horizon as a new gap, one gap per settle', async () => {
      // Seen at detection: 1, 3. Seq 2 settles; seq 4 was not missing BELOW a visible row when
      // the gap was seen, so it is a new gap that needs its own snapshot.
      const { pool, advanced, snapshots } = makePool({
        cursor: 0,
        batches: [
          [row(1), row(3)],
          [row(3), row(5)],
        ],
        settled: [true],
      });
      const svc = new ProjectionConsumerService(pool);
      await svc.poll(); // detect 2
      await svc.poll(); // snapshot for 2
      await svc.poll(); // settle 2, apply 3, detect 4

      expect(advanced).toEqual([1, 3]);
      expect(snapshots).toHaveLength(1);
      let status = await svc.getStatus();
      expect(status.gapsSkipped).toBe(1);
      expect(status.pendingGapSeq).toBe(4);

      await svc.poll(); // snapshot for 4 — its own, not seq 2's
      expect(snapshots).toHaveLength(2);
      status = await svc.getStatus();
      expect(status.pendingGapSeq).toBe(4);
    });

    it('warns once when a gap is held for a long time', async () => {
      const { pool } = makePool({ cursor: 0, batches: [gapped()], settled: [false] });
      const svc = new ProjectionConsumerService(pool);
      const warn = vi.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
      await svc.poll(); // detect
      await svc.poll(); // snapshot
      (svc as any).pendingGap.since -= 61_000;
      await svc.poll();
      await svc.poll();

      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('held below seq 3');
      expect((await svc.getStatus()).pendingGapHeldMs).toBeGreaterThanOrEqual(61_000);
    });
  });

  /**
   * CFS tells this service when it has committed outbox rows, so a change reaches the read model in milliseconds
   * instead of at the next poll. The poll stays, as the fallback. A wake must not weaken the seq-gap guard, which
   * relies on a poll interval passing before its reference snapshot is taken.
   */
  describe('outbox writes heard from CFS', () => {
    const gapped = () => [row(1), row(2), row(4), row(5)];
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const fakeSignals = () => {
      const signals = {
        heard: undefined as undefined | (() => void),
        announced: [] as string[][],
        listen: vi.fn((onWritten: () => void) => {
          signals.heard = onWritten;
        }),
        announceApplied: vi.fn((ids: Iterable<string>) => {
          signals.announced.push([...ids]);
        }),
        status: () => ({ listening: true, wakes: 3, announced: signals.announced.length }),
        onApplicationShutdown: vi.fn(async () => undefined),
      };
      return signals;
    };

    it('drains on a wake, without waiting for the poll', async () => {
      const { pool, advanced, applied } = makePool({ cursor: 0, batches: [[row(1), row(2)]] });
      const svc = new ProjectionConsumerService(pool);
      svc.wake();
      await settle();
      await vi.waitFor(() => expect(advanced).toEqual([2]));
      expect(applied).toHaveLength(2);
    });

    it('drains once more when a wake arrives during a drain, since that drain may have read its batch already', async () => {
      const { pool, advanced } = makePool({ cursor: 0, batches: [[row(1)], [row(2)], [row(3)]] });
      const svc = new ProjectionConsumerService(pool);
      const first = svc.poll();
      svc.wake();
      svc.wake();
      await first;
      // one drain for the poll, one for the wakes heard during it; the third batch waits for its own signal
      expect(advanced).toEqual([1, 2]);
    });

    it('starts listening after the first drain is scheduled, and announces the tournaments it applied', async () => {
      const signals = fakeSignals();
      const { pool } = makePool({
        cursor: 0,
        batches: [[row(1), row(2, { tournament_id: 't2' })], [], [row(3, { tournament_id: 't3' })]],
      });
      const svc = new ProjectionConsumerService(pool, signals as any);
      await svc.onModuleInit();
      await vi.waitFor(() => expect(signals.announced).toEqual([['t1', 't2']]));
      expect(signals.listen).toHaveBeenCalledTimes(1);

      await svc.poll();
      expect(signals.announced).toHaveLength(1); // an empty drain announces nothing

      signals.heard?.();
      await vi.waitFor(() => expect(signals.announced).toEqual([['t1', 't2'], ['t3']]));
      const status = await svc.getStatus();
      expect(status).toMatchObject({ wakeListening: true, wakes: 3, appliedAnnounced: 2 });
      await svc.onApplicationShutdown();
      expect(signals.onApplicationShutdown).toHaveBeenCalledTimes(1);
    });

    it('reports no listener when it has none', async () => {
      const { pool } = makePool({ cursor: 0, batches: [] });
      const status = await new ProjectionConsumerService(pool).getStatus();
      expect(status).toMatchObject({ wakeListening: false, wakes: 0, appliedAnnounced: 0 });
    });

    it('a woken drain never takes the reference snapshot of a gap a poll found', async () => {
      const { pool, snapshots, advanced } = makePool({ cursor: 0, batches: [gapped(), gapped()], settled: [true] });
      const svc = new ProjectionConsumerService(pool);
      await svc.poll(); // finds the gap at seq 3
      for (let i = 0; i < 3; i += 1) {
        svc.wake();
        await settle();
      }
      expect(snapshots).toHaveLength(0);
      expect(advanced).toEqual([2]);

      await svc.poll(); // the next scheduled poll takes it, as before
      expect(snapshots).toHaveLength(1);
    });

    it('holds the snapshot of a gap a woken drain found until a poll interval has passed', async () => {
      vi.useFakeTimers();
      try {
        const { pool, snapshots, advanced, settleChecks } = makePool({
          cursor: 0,
          batches: [gapped(), [row(3), row(4), row(5)]],
          settled: [true],
        });
        const svc = new ProjectionConsumerService(pool); // pollMs defaults to 1000
        svc.wake();
        await vi.advanceTimersByTimeAsync(0);
        expect(advanced).toEqual([2]);
        expect((await svc.getStatus()).pendingGapSeq).toBe(3);

        // A scheduled poll that happens to fire a moment after the wake is too early for the snapshot.
        await vi.advanceTimersByTimeAsync(999);
        await svc.poll();
        expect(snapshots).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(1);
        await svc.poll();
        expect(snapshots).toHaveLength(1);
        expect(settleChecks).toHaveLength(0); // the poll that records it never settles

        // With the snapshot recorded, a woken drain may run the settle check and read on.
        svc.wake();
        await vi.advanceTimersByTimeAsync(0);
        expect(settleChecks).toHaveLength(1);
        expect(advanced).toEqual([2, 5]);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

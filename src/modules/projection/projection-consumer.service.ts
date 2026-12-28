import { Inject, Injectable, Logger, OnApplicationShutdown, OnModuleInit, Optional } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';

import { buildDeltaSql, buildSnapshotPurge, OutboxRow, SNAPSHOT_BEGIN, SNAPSHOT_END } from './deltaApplier';
import { readModelPersistenceSetting, reconcileReadModelPersistence } from './readModelPersistence';
import { CURRENT_SNAPSHOT_SQL, GAP_SETTLED_SQL, planBatch } from './seqGap';
import { describeMismatches, findPkMismatches } from './schemaGuard';
import { FailureThrottle, ThrottleSink } from './failureThrottle';
import { PG_POOL } from '../../storage/postgres.config';
import { OutboxSignals } from './outboxSignals';

const CONSUMER_ID = 'default';
const UNDEFINED_TABLE = '42P01'; // pg: relation does not exist (queue not created by CFS yet)

/**
 * Session-scoped advisory lock making the consumer a SINGLETON per database.
 *
 * Distinct from the migration runners' keys (CFS 728041, this service 728051) — same keyspace
 * convention, a separate slot, so a drain and a migration never contend.
 *
 * Without it, a second, stale instance draining the same database shares this cursor row. Its
 * DELETEs apply and its UPSERTs fail on a stale `ON CONFLICT` target, and skip-and-surface advances
 * the SHARED cursor anyway, so whenever it wins the race a delete lands and the re-insert does not.
 * That has happened: a read table lost most of its rows, and nothing in the system could notice.
 *
 * The lock is held for the life of the process and released by Postgres when the connection ends,
 * so a crashed instance frees it without manual cleanup.
 */
const SINGLETON_ADVISORY_LOCK_KEY = 728052;

/** A gap held longer than this is logged once at warn: something cluster-wide is holding xmin. */
const GAP_HELD_WARN_MS = 60_000;

const SNAPSHOT_ID_COLUMN_SQL = `SELECT 1 FROM information_schema.columns
  WHERE table_schema = current_schema() AND table_name = 'projection_queue' AND column_name = 'snapshot_id'`;

/** A seq the consumer has not been able to read past, and the snapshot that decides when it may. */
interface PendingGap {
  seq: number;
  /** The highest seq visible when the gap was seen; once settled, every missing seq up to it is permanent. */
  horizon: number;
  /** `pg_current_snapshot()::text`, taken on the poll AFTER detection (see `drain`); null until then. */
  snapshot: string | null;
  /** The reference snapshot is not taken before this time. 0 for a gap a scheduled poll found (see `drain`). */
  snapshotNotBefore: number;
  since: number;
  warned: boolean;
}

export interface ProjectionStatus {
  consumerId: string;
  /** Non-null when this instance has stopped draining: a lost singleton claim, or a cursor that
   *  moved under it. Both mean another writer is on this database. */
  halted: string | null;
  lastSeq: number;
  queueMaxSeq: number | null;
  lag: number | null;
  applied: number;
  snapshotsApplied: number;
  failures: number;
  consecutiveFailures: number;
  lastError: string | null;
  lastAppliedAt: string | null;
  queuePresent: boolean;
  pollMs: number;
  /** Missing seqs stepped over once settled: rows that were rolled back and will never appear. */
  gapsSkipped: number;
  /** The seq the cursor is held below, waiting for an in-flight transaction to commit or roll back. */
  pendingGapSeq: number | null;
  /** How long the pending gap has been held. A large value means a long-running transaction
   *  somewhere on the cluster (idle in transaction, a long batch) is holding xmin back. */
  pendingGapHeldMs: number | null;
  /** Whether `projection_queue.snapshot_id` (CFS migration 055) exists; null until checked. */
  snapshotIdColumn: boolean | null;
  /** The outbox epoch this consumer drains under (CFS `projection_outbox_sentinel`); null before the first one seen. */
  outboxEpoch: string | null;
  /** True while CFS's sentinel row is missing: a crash Projection-Producer has not recovered yet; nothing is applied. */
  outboxRecovering: boolean;
  /** Times the outbox restarted under a new epoch and the cursor was reset to 0. */
  outboxResets: number;
  /** The read-model tables' persistence after the startup reconcile: 'unlogged', 'logged', or null if not run. */
  readModelTables: 'unlogged' | 'logged' | null;
  /** Whether outbox writes are heard as CFS commits them. False means the poll alone drains, every `pollMs`. */
  wakeListening: boolean;
  /** Outbox writes heard since start. */
  wakes: number;
  /** `projection_applied` notifications sent since start. */
  appliedAnnounced: number;
}

/**
 * Drains the CFS-written `projection_queue` outbox and applies each per-row delta
 * to the read-model tables, in strict `seq` order, idempotently. Advances a
 * durable cursor (`query_projection_cursor`) so a restart resumes where it left
 * off — the crash window between apply and cursor-advance is covered because
 * upserts/deletes are idempotent.
 *
 * Fail-soft + visible: a single malformed/failing delta is counted,
 * throttle-logged, and SKIPPED (cursor still advances) so one poison row can
 * never stall the whole projection; the failure count + last error + lag are
 * exposed at /health/projection for monitoring, and the rebuild pipeline
 * reconciles any skipped rows.
 */
@Injectable()
export class ProjectionConsumerService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(ProjectionConsumerService.name);
  private readonly failureThrottle = new FailureThrottle();
  private readonly sink: ThrottleSink;

  private readonly pollMs: number;
  private readonly batchSize: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private stopped = false;
  /** An outbox write was heard while a drain was running: drain once more when it ends. */
  private rerun = false;

  private lastSeq = 0;
  private applied = 0;
  // Seqs already applied as part of a snapshot span, awaiting the batch that
  // re-reads them. INSTANCE state, deliberately not batch-local: a batch is
  // a fixed row count that cuts wherever it lands, so a span whose begin sits
  // near the end of a batch is applied in full while the cursor stops at the
  // batch's LAST ROW. Its remaining rows are re-read on the next poll and must
  // not be applied a second time, nor its end marker mistaken for an orphan.
  // Pruned to entries above the cursor after every batch, so this holds at most
  // one straddling span's tail. It does not survive a restart — see
  // `spanBeginIsBehindCursor`, which covers that case without state.
  private readonly spanConsumedSeqs = new Set<number>();
  private snapshotsApplied = 0;
  private lastError: string | null = null;
  private lastAppliedAt: string | null = null;
  private queuePresent = true;
  private warnedQueueMissing = false;
  /** Held for process life. Null until claimed; the client is never released back to the pool. */
  private lockClient: PoolClient | null = null;
  /** Set when another instance holds the lock, or when the cursor moved under us. */
  private haltedReason: string | null = null;
  /** Non-null while the cursor is held below a seq that may still be committed. */
  private pendingGap: PendingGap | null = null;
  private outboxEpoch: string | null = null;
  private outboxRecovering = false;
  private outboxResets = 0;
  private readModelTables: 'unlogged' | 'logged' | null = null;
  private gapsSkipped = 0;
  /** Null until checked; re-checked while false, so the column is picked up once CFS adds it. */
  private snapshotIdColumn: boolean | null = null;

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Optional() private readonly signals?: OutboxSignals,
  ) {
    this.pollMs = Number(process.env.PROJECTION_POLL_MS ?? 1000);
    this.batchSize = Number(process.env.PROJECTION_BATCH_SIZE ?? 500);
    this.sink = {
      onFailure: (count, message) => this.logger.error(`delta apply failed (${count} consecutive): ${message}`),
      onRecovery: (afterFailures) => this.logger.warn(`delta apply recovered after ${afterFailures} failure(s)`),
    };
  }

  async onModuleInit(): Promise<void> {
    // Claim singleton BEFORE reading the cursor or draining: a second instance must not so much
    // as advance the cursor, which is the specific harm (see SINGLETON_ADVISORY_LOCK_KEY).
    const claimed = await this.claimSingleton();
    if (!claimed) {
      this.haltedReason =
        `another projection consumer already holds the singleton lock on this database ` +
        `(advisory key ${SINGLETON_ADVISORY_LOCK_KEY}); refusing to drain`;
      this.logger.error(
        `${this.haltedReason}. This instance will NOT apply deltas. Two consumers on one cursor ` +
          `silently lose rows — stop the other instance, or point this one at its own database.`,
      );
      return;
    }

    // A build whose `pk` values disagree with the database applies deletes and silently drops the
    // matching inserts (see schemaGuard). Check BEFORE the first delta, not after. Independent of
    // the lock above: ONE stale consumer is sufficient to cause that loss.
    const mismatches = await findPkMismatches(this.pool);
    if (mismatches.length) {
      this.haltedReason = describeMismatches(mismatches);
      this.logger.error(this.haltedReason);
      return;
    }

    // The read-model tables' persistence (READ_MODEL_TABLES), under the singleton lock so one consumer switches them.
    // A refused or failed switch leaves the tables as they were and is logged; draining continues, since a table that
    // stayed logged is the safe direction and one that stayed unlogged is recovered by the epoch below.
    try {
      const { wanted, switched } = await reconcileReadModelPersistence(this.pool, readModelPersistenceSetting());
      this.readModelTables = wanted === 'u' ? 'unlogged' : 'logged';
      if (switched.length) this.logger.warn(`read-model tables set ${this.readModelTables}: ${switched.join(', ')}`);
    } catch (err: any) {
      this.logger.error(`read-model table persistence not applied: ${err?.message ?? String(err)}`);
    }

    const cursor = await this.readCursorAndEpoch();
    this.lastSeq = cursor.lastSeq;
    this.outboxEpoch = cursor.outboxEpoch;
    await this.detectSnapshotIdColumn();
    // Kick a first drain immediately, then poll on an interval. `.unref()` so the
    // timer never keeps the process alive on its own during shutdown.
    this.timer = setInterval(() => void this.poll(), this.pollMs);
    this.timer.unref?.();
    void this.poll();
    // The interval above stays as the fallback: a notification can be lost, and a CFS that sends none still drains.
    this.signals?.listen(() => this.wake());
    this.logger.log(
      `projection consumer started (poll ${this.pollMs}ms, batch ${this.batchSize}, cursor ${this.lastSeq})`,
    );
  }

  /**
   * Take the session-scoped advisory lock on a DEDICATED connection, kept out of the pool for the
   * life of the process. `pg_try_advisory_lock` never blocks: it either succeeds or tells us
   * someone else owns the database's projection.
   */
  private async claimSingleton(): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      const res = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [SINGLETON_ADVISORY_LOCK_KEY]);
      if (res.rows[0]?.locked === true) {
        this.lockClient = client; // deliberately NOT released — session scope is the lock's scope
        return true;
      }
      client.release();
      return false;
    } catch (err: any) {
      client.release();
      // A lock we cannot evaluate is not a lock we may assume: fail closed.
      this.logger.error(`could not evaluate the singleton lock: ${err?.message ?? String(err)}`);
      return false;
    }
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await this.signals?.onApplicationShutdown();
    // Release the singleton so a redeploy's new process can claim it without waiting for the old
    // connection to time out. Postgres would free it on disconnect anyway; this makes it prompt.
    if (this.lockClient) {
      try {
        await this.lockClient.query('SELECT pg_advisory_unlock($1)', [SINGLETON_ADVISORY_LOCK_KEY]);
      } catch {
        // Shutting down — the connection closing releases it regardless.
      }
      this.lockClient.release();
      this.lockClient = null;
    }
  }

  async poll(): Promise<void> {
    await this.run(false);
  }

  /**
   * CFS committed outbox rows: drain now instead of at the next poll. Heard while a drain is running, it asks for one
   * more drain when that one ends, since the running drain may already have read its batch.
   */
  wake(): void {
    if (this.stopped || this.haltedReason) return;
    if (this.running) {
      this.rerun = true;
      return;
    }
    void this.run(true);
  }

  private async run(woken: boolean): Promise<void> {
    if (this.running || this.stopped || this.haltedReason) return;
    this.running = true;
    try {
      let viaWake = woken;
      do {
        this.rerun = false;
        await this.drain(viaWake);
        viaWake = true;
      } while (this.rerun && !this.stopped && !this.haltedReason);
    } catch (err: any) {
      this.lastError = err?.message ?? String(err);
      this.failureThrottle.recordFailure(`batch drain failed: ${this.lastError}`, this.sink);
    } finally {
      this.running = false;
    }
  }

  /**
   * One poll's worth of work, behind the seq-gap guard (see `seqGap.ts`).
   *
   * While a gap is pending, nothing is read past it until its reference snapshot has settled. Once
   * settled, the re-read applies whatever the in-flight transactions committed, in seq order, and
   * steps over the seqs they rolled back. A new gap above the settled horizon stops the batch
   * again, so multiple gaps are worked through one per settle.
   *
   * WHY THE SNAPSHOT IS TAKEN ONE POLL LATE. A transaction draws its seq (nextval, in the INSERT's
   * column default) a moment BEFORE it is assigned an xid. A snapshot taken right after the read
   * that revealed the gap could land in that window: the transaction holding the missing seq
   * would then be absent from the snapshot's in-flight set, and a later xmin check could settle
   * while it is still open. By the next poll, at least one poll interval later, any transaction
   * that drew a seq before the gap was observed has long since had its xid assigned, so a
   * snapshot taken then counts it as in flight. The poll that records it never settles.
   *
   * A DRAIN STARTED BY A WAKE KEEPS THAT INTERVAL. A wake can arrive a millisecond after the drain that saw the gap,
   * so "the next drain" is no longer "one poll interval later". Only a scheduled poll takes the reference snapshot,
   * and for a gap that a woken drain found, not before one poll interval has passed since it was found. Once the
   * snapshot exists, any drain may run the settle check: it compares against the snapshot, whenever it runs.
   */
  private async drain(woken = false): Promise<void> {
    if (woken && this.pendingGap?.snapshot === null) return;
    if (!(await this.followOutboxEpoch())) return;
    let permanentThrough = this.lastSeq;
    if (this.pendingGap) {
      if (this.pendingGap.snapshot === null) {
        if (Date.now() < this.pendingGap.snapshotNotBefore) return;
        this.pendingGap.snapshot = await this.currentSnapshot();
        return;
      }
      if (!(await this.gapSettled(this.pendingGap))) return;
      permanentThrough = Math.max(permanentThrough, this.pendingGap.horizon);
    }

    const rows = await this.readBatch(this.lastSeq);
    if (rows === null) return; // queue not created yet — skip quietly
    const plan = planBatch(rows, this.lastSeq, permanentThrough);

    for (const [from, to] of plan.skipped) {
      this.gapsSkipped += to - from + 1;
      this.logger.debug(`seq ${from === to ? from : `${from}-${to}`} never committed (rolled back) — skipped`);
    }
    if (plan.advanceTo > this.lastSeq) {
      await this.applyBatch(plan.apply, plan.advanceTo);
      // The rows are committed: a reader told now finds them.
      this.signals?.announceApplied(plan.apply.map((row) => row.tournament_id));
    }

    if (plan.gapSeq === null) {
      this.pendingGap = null;
    } else if (this.pendingGap?.seq !== plan.gapSeq) {
      // No snapshot yet: the reference snapshot is taken on the next poll (see above). Every seq
      // below the horizon was drawn by a transaction that had started before this read, so by
      // then it is either visible or in that snapshot's in-flight set.
      this.pendingGap = {
        seq: plan.gapSeq,
        horizon: plan.horizon,
        snapshot: null,
        snapshotNotBefore: woken ? Date.now() + this.pollMs : 0,
        since: Date.now(),
        warned: false,
      };
    }
  }

  private async currentSnapshot(): Promise<string> {
    const res = await this.pool.query(CURRENT_SNAPSHOT_SQL);
    return String(res.rows[0].snapshot);
  }

  /** Has every transaction in flight when this gap appeared finished? Warns once if held long. */
  private async gapSettled(gap: PendingGap): Promise<boolean> {
    const res = await this.pool.query(GAP_SETTLED_SQL, [gap.snapshot]);
    if (res.rows[0]?.settled === true) return true;

    const heldMs = Date.now() - gap.since;
    if (!gap.warned && heldMs >= GAP_HELD_WARN_MS) {
      gap.warned = true;
      this.logger.warn(
        `projection held below seq ${gap.seq} for ${Math.round(heldMs / 1000)}s: a transaction older than the ` +
          `gap is still open on the cluster (idle in transaction? a long batch?). The consumer will not read past ` +
          `it until that transaction ends — see pg_stat_activity.`,
      );
    }
    return false;
  }

  private async applyBatch(rows: OutboxRow[], advanceTo: number): Promise<void> {
    const expectedCursor = this.lastSeq;
    let maxSeq = this.lastSeq;
    // Spans whose begin was refused. Their end marker is then expected, not an
    // anomaly — raising an orphan error for it would overwrite `lastError` with
    // a symptom and hide the actual reason the span was refused.
    const refusedSnapshots = new Set<string>();

    // Plain deltas are applied a run at a time, in one transaction (see applyRun). A run ends at a snapshot marker,
    // so ordering across a span is kept: the deltas before it commit first, the span commits on its own.
    let run: OutboxRow[] = [];
    const flush = async () => {
      if (!run.length) return;
      await this.applyRun(run);
      maxSeq = Number(run[run.length - 1].seq);
      run = [];
    };

    for (const row of rows) {
      const seq = Number(row.seq);
      if (this.spanConsumedSeqs.has(seq)) {
        await flush();
        maxSeq = seq;
        continue;
      }
      if (row.op !== SNAPSHOT_BEGIN && row.op !== SNAPSHOT_END) {
        run.push(row);
        continue;
      }
      await flush();

      try {
        if (row.op === SNAPSHOT_BEGIN) {
          try {
            const span = await this.applySnapshotSpan(row);
            for (const consumed of span) this.spanConsumedSeqs.add(consumed);
          } catch (err) {
            const snapshotId = row.row_key?.snapshotId;
            if (snapshotId) refusedSnapshots.add(String(snapshotId));
            throw err;
          }
        } else {
          // A skip must NOT record success: this span's begin may have failed a
          // moment ago, and a "recovered" line here would be a lie.
          await this.handleSnapshotEnd(row, refusedSnapshots);
          maxSeq = seq;
          continue;
        }
        this.failureThrottle.recordSuccess(this.sink);
      } catch (err: any) {
        this.surfaceFailure(row, err);
        // skip-and-surface: advance past the poison row so it can't stall the pipeline
      }
      maxSeq = seq;
    }
    await flush();
    // Settled gaps after the last applied row move the cursor further than the rows do.
    maxSeq = Math.max(maxSeq, advanceTo);
    // `expected` is the position this batch STARTED from — what readBatch filtered on.
    await this.advanceCursor(maxSeq, expectedCursor);
    this.lastSeq = maxSeq;
    // Rows at or below the cursor are never re-read, so their bookkeeping is dead.
    for (const seq of this.spanConsumedSeqs) {
      if (seq <= maxSeq) this.spanConsumedSeqs.delete(seq);
    }
    this.lastAppliedAt = new Date().toISOString();
  }

  /**
   * Resolve a `snapshot_end` that was not consumed as part of its own span, or
   * throw if it is genuinely orphaned.
   *
   * Three ways to arrive here, and only the last is an anomaly:
   *
   *  - its begin was REFUSED earlier in this batch — the real cause is already
   *    in `lastError`; re-raising here would overwrite it with a symptom;
   *  - its begin was handled in an EARLIER batch and the in-memory pairing did
   *    not survive a restart — the span is already applied (or already refused
   *    and logged), so the marker is a no-op;
   *  - no `snapshot_begin` for this snapshotId was ever enqueued — a real
   *    producer-side break, and the one case that must stay loud.
   */
  private async handleSnapshotEnd(row: OutboxRow, refusedSnapshots: Set<string>): Promise<void> {
    const snapshotId = String(row.row_key?.snapshotId ?? '');

    if (refusedSnapshots.has(snapshotId)) {
      this.logger.debug(`skipping ${SNAPSHOT_END} ${snapshotId} — its span was refused`);
      return undefined;
    }
    if (await this.spanBeginIsBehindCursor(row)) {
      this.logger.debug(`skipping ${SNAPSHOT_END} ${snapshotId} — its ${SNAPSHOT_BEGIN} is already behind the cursor`);
      return undefined;
    }
    throw new Error(`orphan ${SNAPSHOT_END} with no applied ${SNAPSHOT_BEGIN}`);
  }

  /**
   * Does this end marker's `snapshot_begin` exist at a lower seq?
   *
   * Rows are drained in strict seq order, so a begin below this end has already
   * been past the cursor — reaching the end marker at all means the begin was
   * either applied or refused-and-logged. Asking the queue rather than
   * remembering makes the check survive a restart with the cursor parked
   * mid-span, which is exactly what in-memory pairing cannot do.
   */
  private async spanBeginIsBehindCursor(row: OutboxRow): Promise<boolean> {
    const snapshotId = row.row_key?.snapshotId;
    if (!snapshotId) return false;

    const res = await this.pool.query(
      `SELECT seq FROM projection_queue
        WHERE op = $1 AND tournament_id = $2 AND row_key->>'snapshotId' = $3 AND seq < $4
        ORDER BY seq DESC LIMIT 1`,
      [SNAPSHOT_BEGIN, row.tournament_id, String(snapshotId), Number(row.seq)],
    );
    return res.rows.length > 0;
  }

  /**
   * Apply a whole snapshot span atomically: purge the declared scope for the
   * tournament, then apply the span's row deltas, then COMMIT. Returns the seqs
   * consumed so the caller does not re-apply them individually.
   *
   * ATOMICITY IS THE POINT. Applying the purge and the re-insert in separate
   * statements would leave a window in which readers see a tournament with no
   * events, draws or matchUps. One transaction means the replace is never
   * observable in progress.
   *
   * The end marker is located by lookahead rather than by scanning the current
   * batch: CFS writes the whole span in one INSERT, so the end row is always
   * present once the begin row is visible, but the span can be longer than one
   * batch and other tournaments' deltas can interleave it by seq.
   */
  private surfaceFailure(row: OutboxRow, err: any): void {
    this.lastError = `seq ${row.seq} (${row.op} ${row.table_name}): ${err?.message ?? String(err)}`;
    this.failureThrottle.recordFailure(this.lastError, this.sink);
  }

  /**
   * Apply a run of consecutive plain deltas in ONE transaction: one commit (one WAL flush) for the run instead of one
   * per row, and readers never see a run half-applied — an entries or structures delete without the re-insert that
   * follows it.
   *
   * A row that fails (a poison row) rolls the transaction back, and the run is replayed row by row, each in its own
   * savepoint, so the poison row is skipped and surfaced exactly as before and every other row still lands. The
   * savepoints cost a round trip each, so they are paid only on the rare failed run. A failure to connect, begin or
   * commit is not a poison row: it throws, the poll records it, and the cursor stays put for the next poll.
   */
  private async applyRun(run: OutboxRow[]): Promise<void> {
    const statements = run.map((row) => {
      try {
        return { row, sql: buildDeltaSql(row) };
      } catch (err) {
        return { row, err };
      }
    });
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      let failed = false;
      try {
        for (const s of statements) {
          if (!s.sql) throw s.err;
          await client.query(s.sql.text, s.sql.values);
        }
      } catch {
        failed = true;
      }
      if (!failed) {
        await client.query('COMMIT');
        this.applied += statements.length;
        this.failureThrottle.recordSuccess(this.sink);
        return;
      }
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      for (const s of statements) {
        if (!s.sql) {
          this.surfaceFailure(s.row, s.err);
          continue;
        }
        await client.query('SAVEPOINT delta');
        try {
          await client.query(s.sql.text, s.sql.values);
          await client.query('RELEASE SAVEPOINT delta');
          this.applied += 1;
          this.failureThrottle.recordSuccess(this.sink);
        } catch (err: any) {
          await client.query('ROLLBACK TO SAVEPOINT delta');
          this.surfaceFailure(s.row, err);
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  private async applySnapshotSpan(begin: OutboxRow): Promise<number[]> {
    const tournamentId = begin.tournament_id;
    const snapshotId = begin.row_key?.snapshotId;
    const tables: string[] = begin.row_data?.tables ?? [];

    if (!snapshotId) throw new Error(`${SNAPSHOT_BEGIN} has no snapshotId`);
    if (!tables.length) throw new Error(`${SNAPSHOT_BEGIN} ${snapshotId} declares no purge scope`);

    const endRes = await this.pool.query(
      `SELECT seq, row_data FROM projection_queue
        WHERE op = $1 AND tournament_id = $2 AND row_key->>'snapshotId' = $3 AND seq > $4
        ORDER BY seq ASC LIMIT 1`,
      [SNAPSHOT_END, tournamentId, snapshotId, Number(begin.seq)],
    );
    if (!endRes.rows.length) {
      // CFS enqueues begin+body+end in a single INSERT, so a visible begin
      // without its end means the span was truncated. Applying the purge now
      // would delete the tournament's read rows and never restore them.
      throw new Error(`${SNAPSHOT_BEGIN} ${snapshotId} has no matching ${SNAPSHOT_END} — refusing partial snapshot`);
    }

    const endSeq = Number(endRes.rows[0].seq);
    const expected = endRes.rows[0].row_data?.deltaCount;

    const body = await this.readSpanBody(begin, endSeq, expected);

    if (typeof expected === 'number' && body.length !== expected) {
      // Committing a short span would silently drop rows the purge just removed.
      throw new Error(
        `${SNAPSHOT_BEGIN} ${snapshotId} body is ${body.length} rows, expected ${expected} — refusing truncated snapshot`,
      );
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (const table of tables) {
        const purge = buildSnapshotPurge(table, tournamentId);
        await client.query(purge.text, purge.values);
      }
      for (const row of body) {
        const sql = buildDeltaSql(row);
        await client.query(sql.text, sql.values);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    this.applied += body.length;
    this.snapshotsApplied += 1;
    this.logger.log(
      `snapshot ${snapshotId} applied for tournament ${tournamentId}: purged ${tables.length} table(s), ` +
        `applied ${body.length} row(s)`,
    );

    return [...body.map((row) => Number(row.seq)), endSeq];
  }

  /**
   * The span's body rows. By `snapshot_id` when the column exists (CFS migration 055 stamps every
   * body row), so a span is selected by identity rather than by the seq range between its markers.
   *
   * Falls back to the seq range when the column is absent (a consumer deployed before CFS's
   * migration) and when the id selects nothing although the end marker does not promise zero rows:
   * a span written before the column existed carries NULL there. The `deltaCount` check that
   * follows applies to whichever query answered.
   */
  private async readSpanBody(begin: OutboxRow, endSeq: number, expected: unknown): Promise<OutboxRow[]> {
    const tournamentId = begin.tournament_id;
    if (!this.snapshotIdColumn) await this.detectSnapshotIdColumn();

    if (this.snapshotIdColumn) {
      const byId = await this.pool.query(
        `SELECT seq, tournament_id, op, table_name, row_key, row_data, topic
           FROM projection_queue
          WHERE snapshot_id = $1 AND tournament_id = $2
          ORDER BY seq ASC`,
        [String(begin.row_key?.snapshotId), tournamentId],
      );
      if (byId.rows.length || expected === 0) return byId.rows;
    }

    const byRange = await this.pool.query(
      `SELECT seq, tournament_id, op, table_name, row_key, row_data, topic
         FROM projection_queue
        WHERE seq > $1 AND seq < $2 AND tournament_id = $3
        ORDER BY seq ASC`,
      [Number(begin.seq), endSeq, tournamentId],
    );
    return byRange.rows;
  }

  /**
   * Does `projection_queue.snapshot_id` exist? Checked at startup and again whenever it was absent,
   * so a consumer deployed before CFS's migration 055 starts using the column once it appears,
   * without a restart. A failed check counts as absent: the range query still works.
   */
  private async detectSnapshotIdColumn(): Promise<boolean> {
    try {
      const res = await this.pool.query(SNAPSHOT_ID_COLUMN_SQL);
      const present = res.rows.length > 0;
      if (present && this.snapshotIdColumn === false) {
        this.logger.log('projection_queue.snapshot_id is now present — selecting snapshot spans by id');
      }
      this.snapshotIdColumn = present;
    } catch (err: any) {
      this.logger.warn(`could not check for projection_queue.snapshot_id: ${err?.message ?? String(err)}`);
      this.snapshotIdColumn = false;
    }
    return this.snapshotIdColumn;
  }

  private async readCursorAndEpoch(): Promise<{ lastSeq: number; outboxEpoch: string | null }> {
    const res = await this.pool.query(
      'SELECT outbox_epoch::text AS outbox_epoch, last_seq FROM query_projection_cursor WHERE consumer_id = $1',
      [CONSUMER_ID],
    );
    const row = res.rows[0];
    return { lastSeq: row ? Number(row.last_seq) : 0, outboxEpoch: row?.outbox_epoch ?? null };
  }

  /**
   * Follow CFS's outbox epoch (CFS migration 075). Checked on every poll, not only at start: this process can outlive a
   * database restart. Returns false while nothing may be applied.
   *
   *  - no sentinel table: a CFS without the epoch; drain as before.
   *  - no sentinel row: the outbox was emptied by a crash and Projection-Producer has not requested the rebuild yet;
   *    hold, applying nothing, until it writes the new epoch.
   *  - the epoch first seen: adopt it without a reset.
   *  - a new epoch: the outbox and its sequence restarted, so this cursor may sit above every new seq and would skip
   *    the rebuild. Reset the cursor to 0 under the new epoch, by compare-and-swap like any cursor move.
   */
  private async followOutboxEpoch(): Promise<boolean> {
    let res;
    try {
      res = await this.pool.query('SELECT epoch::text AS epoch FROM projection_outbox_sentinel WHERE id = 1');
    } catch (err: any) {
      if (err?.code === UNDEFINED_TABLE) return true;
      throw err;
    }
    const epoch: string | undefined = res.rows[0]?.epoch;
    if (!epoch) {
      if (!this.outboxRecovering) {
        this.logger.warn('the outbox sentinel is missing (a crash not yet recovered by Projection-Producer); holding');
      }
      this.outboxRecovering = true;
      return false;
    }
    this.outboxRecovering = false;
    if (epoch === this.outboxEpoch) return true;

    if (this.outboxEpoch === null) {
      await this.pool.query('UPDATE query_projection_cursor SET outbox_epoch = $2 WHERE consumer_id = $1', [
        CONSUMER_ID,
        epoch,
      ]);
      this.outboxEpoch = epoch;
      return true;
    }

    const expected = this.lastSeq;
    const reset = await this.pool.query(
      `UPDATE query_projection_cursor SET last_seq = 0, outbox_epoch = $2, updated_at = now()
        WHERE consumer_id = $1 AND last_seq = $3`,
      [CONSUMER_ID, epoch, expected],
    );
    if (reset.rowCount === 0) await this.haltOnMovedCursor(expected);
    this.logger.warn(
      `the outbox restarted under a new epoch (${this.outboxEpoch} → ${epoch}): cursor reset from ${expected} to 0`,
    );
    this.lastSeq = 0;
    this.outboxEpoch = epoch;
    this.outboxResets += 1;
    this.pendingGap = null;
    this.spanConsumedSeqs.clear();
    return true;
  }

  private async readCursor(): Promise<number> {
    const res = await this.pool.query('SELECT last_seq FROM query_projection_cursor WHERE consumer_id = $1', [
      CONSUMER_ID,
    ]);
    return res.rows.length ? Number(res.rows[0].last_seq) : 0;
  }

  /**
   * Advance the cursor by COMPARE-AND-SWAP, not a blind write.
   *
   * This used to be an unconditional upsert, which is why two consumers could share a cursor and
   * neither could tell: each clobbered the other's position. The CAS makes a second writer
   * detectable on its first batch — if the stored value is not the one we read, somebody else
   * moved it, and continuing would interleave two streams over one position.
   *
   * Halting rather than retrying is deliberate. A second consumer is a deployment fault, not a
   * transient; retrying would just resume the race, and the failure this guards against is SILENT
   * (delete applied, re-insert skipped, cursor advanced). Loud and stopped beats quiet and wrong.
   *
   * `expected === 0` covers the first write, where no row exists yet.
   */
  private async advanceCursor(seq: number, expected: number): Promise<void> {
    const res =
      expected === 0
        ? await this.pool.query(
            `INSERT INTO query_projection_cursor (consumer_id, last_seq, updated_at)
             VALUES ($1, $2, now())
             ON CONFLICT (consumer_id) DO UPDATE SET last_seq = EXCLUDED.last_seq, updated_at = now()
             WHERE query_projection_cursor.last_seq = 0`,
            [CONSUMER_ID, seq],
          )
        : await this.pool.query(
            `UPDATE query_projection_cursor
                SET last_seq = $2, updated_at = now()
              WHERE consumer_id = $1 AND last_seq = $3`,
            [CONSUMER_ID, seq, expected],
          );

    if (res.rowCount === 0) await this.haltOnMovedCursor(expected);
  }

  private async haltOnMovedCursor(expected: number): Promise<never> {
    const actual = await this.readCursor();
    this.haltedReason =
      `cursor moved under this consumer: expected ${expected}, found ${actual}. Another writer ` +
      `is draining the same queue — halting rather than interleaving two streams over one cursor.`;
    this.lastError = this.haltedReason;
    this.logger.error(this.haltedReason);
    throw new Error(this.haltedReason);
  }

  // Returns the next batch, or null when projection_queue does not exist yet
  // (CFS hasn't run migration 039 / the feature is off) — a quiet, monitorable
  // not-ready state rather than an error.
  private async readBatch(afterSeq: number): Promise<OutboxRow[] | null> {
    try {
      const res = await this.pool.query(
        `SELECT seq, tournament_id, op, table_name, row_key, row_data, topic
           FROM projection_queue WHERE seq > $1 ORDER BY seq ASC LIMIT $2`,
        [afterSeq, this.batchSize],
      );
      if (this.warnedQueueMissing) {
        this.logger.warn('projection_queue is now present — resuming drain');
        this.warnedQueueMissing = false;
      }
      this.queuePresent = true;
      return res.rows;
    } catch (err: any) {
      if (err?.code === UNDEFINED_TABLE) {
        this.queuePresent = false;
        if (!this.warnedQueueMissing) {
          this.warnedQueueMissing = true;
          this.logger.warn(
            'projection_queue not present yet (CFS outbox migration 039 not applied / feature off) — waiting',
          );
        }
        return null;
      }
      throw err;
    }
  }

  private async readQueueMaxSeq(): Promise<number | null> {
    try {
      const res = await this.pool.query('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM projection_queue');
      return Number(res.rows[0].max_seq);
    } catch (err: any) {
      if (err?.code === UNDEFINED_TABLE) return null;
      throw err;
    }
  }

  async getStatus(): Promise<ProjectionStatus> {
    const queueMaxSeq = await this.readQueueMaxSeq();
    const signals = this.signals?.status();
    return {
      consumerId: CONSUMER_ID,
      halted: this.haltedReason,
      lastSeq: this.lastSeq,
      queueMaxSeq,
      lag: queueMaxSeq === null ? null : Math.max(0, queueMaxSeq - this.lastSeq),
      applied: this.applied,
      snapshotsApplied: this.snapshotsApplied,
      failures: this.failureThrottle.totalFailures,
      consecutiveFailures: this.failureThrottle.consecutiveFailures,
      lastError: this.lastError,
      lastAppliedAt: this.lastAppliedAt,
      queuePresent: this.queuePresent,
      pollMs: this.pollMs,
      gapsSkipped: this.gapsSkipped,
      pendingGapSeq: this.pendingGap?.seq ?? null,
      pendingGapHeldMs: this.pendingGap ? Date.now() - this.pendingGap.since : null,
      snapshotIdColumn: this.snapshotIdColumn,
      outboxEpoch: this.outboxEpoch,
      outboxRecovering: this.outboxRecovering,
      outboxResets: this.outboxResets,
      readModelTables: this.readModelTables,
      wakeListening: signals?.listening ?? false,
      wakes: signals?.wakes ?? 0,
      appliedAnnounced: signals?.announced ?? 0,
    };
  }
}

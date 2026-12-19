import { Inject, Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { Pool } from 'pg';

import { PG_POOL } from '../../storage/postgres.config';

const UNDEFINED_TABLE = '42P01'; // pg: relation does not exist (queue not created by CFS yet)

export interface PruneStatus {
  enabled: boolean;
  intervalMs: number;
  retentionDays: number;
  batchSize: number;
  maxBatchesPerRun: number;
  watermark: number | null; // min(last_seq) across consumers, as of the last run
  lastRunAt: string | null;
  lastDeleted: number; // rows deleted in the most recent run
  totalDeleted: number;
  runs: number;
  lastError: string | null;
  queuePresent: boolean;
}

/**
 * Prunes the CFS-written `projection_queue` outbox. The table is append-only and
 * never shrinks on its own — two backfills alone left ~900k rows and every
 * incremental mutation appends more forever. This scheduled job deletes rows that
 * are BOTH (a) already applied by every consumer — `seq <= min(last_seq)` across
 * `query_projection_cursor` — AND (b) older than a retention window (kept for
 * short-window replay / debugging). It NEVER touches unapplied rows (`seq` above
 * the watermark), so a rebuild that re-enqueues higher seqs is always safe.
 *
 * Runs off the mutation/consumer hot path on its own interval, and deletes in
 * bounded ctid-limited batches so a one-time large prune can't take a long lock;
 * a single run is capped at `maxBatchesPerRun` and the interval re-runs. The
 * query service owns this because it owns the cursor (single reader). Tolerates a
 * missing `projection_queue` (CFS outbox not deployed yet) quietly, like the consumer.
 */
@Injectable()
export class ProjectionPruneService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(ProjectionPruneService.name);

  private readonly enabled: boolean;
  private readonly intervalMs: number;
  private readonly retentionDays: number;
  private readonly batchSize: number;
  private readonly maxBatchesPerRun: number;

  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private stopped = false;

  private watermark: number | null = null;
  private lastRunAt: string | null = null;
  private lastDeleted = 0;
  private totalDeleted = 0;
  private runs = 0;
  private lastError: string | null = null;
  private queuePresent = true;
  private warnedQueueMissing = false;

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {
    this.enabled = (process.env.PROJECTION_PRUNE_ENABLED ?? 'true') !== 'false';
    this.intervalMs = Number(process.env.PROJECTION_PRUNE_MS ?? 6 * 60 * 60 * 1000); // 6h
    this.retentionDays = Number(process.env.PROJECTION_PRUNE_RETENTION_DAYS ?? 7);
    this.batchSize = Number(process.env.PROJECTION_PRUNE_BATCH_SIZE ?? 5000);
    this.maxBatchesPerRun = Number(process.env.PROJECTION_PRUNE_MAX_BATCHES ?? 200);
  }

  async onModuleInit(): Promise<void> {
    if (!this.enabled) {
      this.logger.log('projection prune disabled (PROJECTION_PRUNE_ENABLED=false)');
      return undefined;
    }
    // First pass on boot, then on an interval. `.unref()` so the timer never keeps
    // the process alive on its own during shutdown.
    this.timer = setInterval(() => void this.prune(), this.intervalMs);
    this.timer.unref?.();
    void this.prune();
    this.logger.log(
      `projection prune started (every ${this.intervalMs}ms, retain ${this.retentionDays}d, batch ${this.batchSize}, max ${this.maxBatchesPerRun}/run)`,
    );
    return undefined;
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  async prune(): Promise<void> {
    if (this.running || this.stopped) return undefined;
    this.running = true;
    try {
      const watermark = await this.readWatermark();
      this.watermark = watermark;
      // No consumer has applied anything yet → nothing is provably safe to delete.
      if (watermark <= 0) return undefined;

      let deletedThisRun = 0;
      for (let batch = 0; batch < this.maxBatchesPerRun; batch++) {
        const deleted = await this.deleteBatch(watermark);
        if (deleted === null) return undefined; // queue missing — wait quietly
        deletedThisRun += deleted;
        if (deleted < this.batchSize) break; // drained everything prunable this run
      }
      this.lastDeleted = deletedThisRun;
      this.totalDeleted += deletedThisRun;
      this.runs += 1;
      this.lastRunAt = new Date().toISOString();
      if (deletedThisRun > 0) {
        this.logger.log(
          `projection prune deleted ${deletedThisRun} applied row(s) (seq <= ${watermark}, older than ${this.retentionDays}d)`,
        );
      }
    } catch (err: any) {
      this.lastError = err?.message ?? String(err);
      this.logger.error(`projection prune failed: ${this.lastError}`);
    } finally {
      this.running = false;
    }
    return undefined;
  }

  // min(last_seq) across all consumers: a row with seq <= this has been applied by
  // EVERY consumer and is safe to delete. No cursor rows → 0 (prune nothing).
  private async readWatermark(): Promise<number> {
    const res = await this.pool.query('SELECT COALESCE(MIN(last_seq), 0) AS watermark FROM query_projection_cursor');
    return Number(res.rows[0].watermark);
  }

  // Deletes up to `batchSize` rows that are applied (seq <= watermark) AND older
  // than the retention window. ctid-limited so the DELETE never scans/locks the
  // whole table. Returns rows deleted, or null when projection_queue is absent.
  private async deleteBatch(watermark: number): Promise<number | null> {
    try {
      const res = await this.pool.query(
        `DELETE FROM projection_queue
          WHERE ctid IN (
            SELECT ctid FROM projection_queue
             WHERE seq <= $1 AND created_at < NOW() - make_interval(days => $2)
             ORDER BY seq ASC
             LIMIT $3
          )`,
        [watermark, this.retentionDays, this.batchSize],
      );
      if (this.warnedQueueMissing) {
        this.logger.warn('projection_queue is now present — prune resuming');
        this.warnedQueueMissing = false;
      }
      this.queuePresent = true;
      return res.rowCount ?? 0;
    } catch (err: any) {
      if (err?.code === UNDEFINED_TABLE) {
        this.queuePresent = false;
        if (!this.warnedQueueMissing) {
          this.warnedQueueMissing = true;
          this.logger.warn('projection_queue not present yet (CFS outbox migration not applied / feature off) — prune waiting');
        }
        return null;
      }
      throw err;
    }
  }

  getStatus(): PruneStatus {
    return {
      enabled: this.enabled,
      intervalMs: this.intervalMs,
      retentionDays: this.retentionDays,
      batchSize: this.batchSize,
      maxBatchesPerRun: this.maxBatchesPerRun,
      watermark: this.watermark,
      lastRunAt: this.lastRunAt,
      lastDeleted: this.lastDeleted,
      totalDeleted: this.totalDeleted,
      runs: this.runs,
      lastError: this.lastError,
      queuePresent: this.queuePresent,
    };
  }
}

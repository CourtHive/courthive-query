import { OutboxRow } from './deltaApplier';

/**
 * The seq-gap guard, as a pure function over one batch.
 *
 * WHY A GAP CAN BE TEMPORARY. `projection_queue.seq` is a BIGSERIAL: the value is taken at INSERT,
 * not at COMMIT. A slow transaction holding seq N can commit after a faster one holding N+1 has
 * already been read. A cursor that advanced to N+1 would then never read N. So a seq missing below
 * a visible row is either a row still in flight (it will appear) or a row that was rolled back (it
 * never will), and the two cannot be told apart from the rows alone.
 *
 * The caller resolves that with transaction snapshots (see `GAP_SETTLED_SQL`). This function only
 * decides how far a batch may be applied:
 *
 *  - rows are taken in seq order while they are contiguous from `cursor + 1`;
 *  - a missing seq at or below `permanentThrough` is a SETTLED gap (every transaction that could
 *    have filled it has finished), so it is stepped over and counted;
 *  - the first missing seq above `permanentThrough` stops the batch. It is the new pending gap.
 */
export interface BatchPlan {
  /** The rows to apply, in seq order — the contiguous run below the first unsettled gap. */
  apply: OutboxRow[];
  /** Where the cursor may advance to. Equals `cursor` when nothing may be applied. */
  advanceTo: number;
  /** Settled missing seq ranges stepped over, inclusive `[from, to]` (rolled back, never to appear). */
  skipped: Array<[number, number]>;
  /** The first missing seq the batch could not get past, or null when there is none. */
  gapSeq: number | null;
  /** The highest seq visible in the batch: every missing seq below it existed when it was read. */
  horizon: number;
}

export function planBatch(rows: OutboxRow[], cursor: number, permanentThrough: number): BatchPlan {
  const apply: OutboxRow[] = [];
  const skipped: Array<[number, number]> = [];
  let next = cursor + 1;
  let gapSeq: number | null = null;

  for (const row of rows) {
    const seq = Number(row.seq);
    // Settled missing seqs below this row are stepped over, up to the settled limit.
    if (next < seq && next <= permanentThrough) {
      const to = Math.min(seq - 1, permanentThrough);
      skipped.push([next, to]);
      next = to + 1;
    }
    if (next < seq) {
      gapSeq = next;
      break;
    }
    apply.push(row);
    next = seq + 1;
  }

  const horizon = rows.length ? Number(rows[rows.length - 1].seq) : cursor;
  return { apply, advanceTo: next - 1, skipped, gapSeq, horizon };
}

/**
 * Has every transaction that was in flight when the gap was seen finished?
 *
 * `$1` is `pg_current_snapshot()` taken on the poll AFTER the gap was detected (the consumer's
 * `drain` explains why). Its `xmax` is the first txid that had not yet started; every txid below
 * it had either finished or was in flight. Once the
 * oldest transaction still running cluster-wide (`xmin` of a fresh snapshot) is at or beyond that
 * `xmax`, all of those in-flight transactions have committed or rolled back — so a re-read now
 * sees every row they committed, and a seq still missing is a permanent gap.
 *
 * A txid comparison, not a seq one: a `txid < xmin` FILTER on the rows themselves cannot be
 * combined with a seq cursor without skipping rows, which is the defect this guards against.
 */
export const GAP_SETTLED_SQL =
  'SELECT pg_snapshot_xmin(pg_current_snapshot()) >= pg_snapshot_xmax($1::pg_snapshot) AS settled';
export const CURRENT_SNAPSHOT_SQL = 'SELECT pg_current_snapshot()::text AS snapshot';

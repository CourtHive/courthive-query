import { ProjectionConsumerService } from './projection-consumer.service';

/**
 * Consumer half of the snapshot contract (CFS PR #901). A wholesale
 * tournamentRecord replace produces no factory notices, so it arrives as a
 * `snapshot_begin` / upserts / `snapshot_end` span. The purge scope is what
 * removes rows for entities DELETED from the record — upserts alone cannot,
 * because a removed entity emits nothing.
 *
 * The whole span must land in ONE transaction: purge then re-insert applied
 * separately would leave a window where readers see a tournament with no events,
 * draws or matchUps.
 */

const SCOPE = ['tournaments', 'events', 'match_ups'];

function beginRow(overrides: any = {}) {
  return {
    seq: 10,
    tournament_id: 't-1',
    op: 'snapshot_begin',
    table_name: 'tournaments',
    row_key: { snapshotId: 'snap-1' },
    row_data: { tables: SCOPE, source: 'factory-save' },
    topic: 'snapshot',
    ...overrides,
  };
}

function endRow(overrides: any = {}) {
  return {
    seq: 13,
    tournament_id: 't-1',
    op: 'snapshot_end',
    table_name: 'tournaments',
    row_key: { snapshotId: 'snap-1' },
    row_data: { deltaCount: 2 },
    topic: 'snapshot',
    ...overrides,
  };
}

function bodyRows() {
  return [
    {
      seq: 11,
      tournament_id: 't-1',
      op: 'upsert',
      table_name: 'tournaments',
      row_key: { tournament_id: 't-1' },
      row_data: { tournament_id: 't-1', tournament_name: 'Orange Bowl' },
      topic: 'snapshot',
    },
    {
      seq: 12,
      tournament_id: 't-1',
      op: 'upsert',
      table_name: 'events',
      row_key: { event_id: 'e-1' },
      row_data: { event_id: 'e-1', tournament_id: 't-1', event_name: 'Boys 18s' },
      topic: 'snapshot',
    },
  ];
}

interface SnapshotMockConfig {
  batches: any[][];
  end?: any | null;
  body?: any[];
  failOn?: (text: string) => boolean;
  // Rows returned by the lookBEHIND for an end marker's own begin — how the
  // consumer tells "already handled in an earlier batch" from a real orphan.
  beginLookup?: any[];
  // `projection_queue.snapshot_id` (CFS migration 055): absent unless set. A
  // function is re-asked on every detection, so a test can add the column
  // between polls.
  snapshotIdColumn?: boolean | (() => boolean);
  // Rows the by-snapshot_id body query returns. Defaults to the body rows.
  bodyById?: any[];
}

function makePool(cfg: SnapshotMockConfig) {
  const calls: { text: string; values: any[] }[] = [];
  const txn: string[] = [];
  const transactions: { statements: string[]; end?: string }[] = [];
  let batchIdx = 0;
  let released = 0;

  const run = async (text: string, values?: any[]) => {
    if (cfg.failOn?.(text)) throw new Error('boom');
    // a CFS without the outbox sentinel (migration 075): the consumer drains without an epoch
    if (text.includes('projection_outbox_sentinel')) {
      throw Object.assign(new Error('relation "projection_outbox_sentinel" does not exist'), { code: '42P01' });
    }
    calls.push({ text, values: values ?? [] });
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text.trim())) txn.push(text.trim());
    const open = transactions[transactions.length - 1];
    if (text.trim() === 'BEGIN') transactions.push({ statements: [] });
    else if (/^(COMMIT|ROLLBACK)$/.test(text.trim()) && open && !open.end) open.end = text.trim();
    else if (open && !open.end) open.statements.push(text);

    if (text.includes('last_seq FROM query_projection_cursor')) return { rows: [{ last_seq: 0 }] };
    if (text.includes('FROM projection_queue WHERE seq >')) {
      const batch = cfg.batches[batchIdx] ?? [];
      batchIdx += 1;
      return { rows: batch };
    }
    // Both span-marker lookups match on op + tournament + snapshotId; the seq
    // direction is what separates the end lookAHEAD from the begin lookBEHIND.
    if (text.includes('op = $1 AND tournament_id = $2') && text.includes('seq > $4')) {
      return { rows: cfg.end === null ? [] : [cfg.end ?? endRow()] };
    }
    if (text.includes('op = $1 AND tournament_id = $2') && text.includes('seq < $4')) {
      return { rows: cfg.beginLookup ?? [] };
    }
    if (text.includes('information_schema.columns')) {
      const present = typeof cfg.snapshotIdColumn === 'function' ? cfg.snapshotIdColumn() : !!cfg.snapshotIdColumn;
      return { rows: present ? [{ '?column?': 1 }] : [] };
    }
    if (text.includes('WHERE snapshot_id = $1 AND tournament_id = $2')) {
      return { rows: cfg.bodyById ?? cfg.body ?? bodyRows() };
    }
    if (text.includes('WHERE seq > $1 AND seq < $2')) {
      return { rows: cfg.body ?? bodyRows() };
    }
    if (text.includes('COALESCE(MAX(seq)')) return { rows: [{ max_seq: 0 }] };
    if (text.includes('INSERT INTO query_projection_cursor')) return { rows: [] };
    return { rows: [] };
  };

  const client = {
    query: vi.fn(run),
    release: vi.fn(() => {
      released += 1;
    }),
  };

  const pool: any = {
    query: vi.fn(run),
    connect: vi.fn(async () => client),
  };

  // The snapshot span's transactions: the ones that purge. A run of plain deltas has its own transaction, but never
  // purges.
  const spanTransactions = () => transactions.filter((t) => t.statements.some((x) => x.startsWith('DELETE FROM')));
  return { pool, calls, txn, transactions, spanTransactions, client, released: () => released };
}

// `polls` batches drained by ONE service instance, starting from `fromSeq` —
// the cross-batch cases need the same instance to see batch 2 as a real
// continuation, and the restart case needs a cursor parked mid-span.
// The span fixtures start at seq 10, so the cursor sits just below them. A
// cursor of 0 would leave seqs 1-9 missing, and the seq-gap guard rightly
// refuses to read past seqs it has not seen settle.
const SPAN_CURSOR = 9;

async function drainBatchesFrom(pool: any, fromSeq: number, polls: number) {
  const service = new ProjectionConsumerService(pool);
  vi.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
  vi.spyOn((service as any).logger, 'debug').mockImplementation(() => undefined);
  vi.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
  vi.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
  (service as any).lastSeq = fromSeq;
  for (let i = 0; i < polls; i += 1) await service.poll();
  return service;
}

async function drainBatches(pool: any, polls: number) {
  return drainBatchesFrom(pool, SPAN_CURSOR, polls);
}

async function drainOnce(pool: any) {
  return drainBatchesFrom(pool, SPAN_CURSOR, 1);
}

describe('projection consumer — snapshot spans', () => {
  it('purges the declared scope and re-applies the body in one transaction', async () => {
    const { pool, calls, txn } = makePool({ batches: [[beginRow(), ...bodyRows(), endRow()]] });

    await drainOnce(pool);

    expect(txn).toEqual(['BEGIN', 'COMMIT']);

    const deletes = calls.filter((c) => c.text.startsWith('DELETE FROM'));
    expect(deletes).toHaveLength(SCOPE.length);
    for (const table of SCOPE) {
      const purge = deletes.find((d) => d.text.includes(`"query_${table}"`));
      expect(purge).toBeDefined();
      // Tournament-scoped and parameterised — never an unfiltered delete.
      expect(purge!.text).toContain('WHERE "tournament_id" = $1');
      expect(purge!.values).toEqual(['t-1']);
    }

    const upserts = calls.filter((c) => c.text.startsWith('INSERT INTO "query_'));
    expect(upserts).toHaveLength(2);
  });

  it('purges before it re-applies', async () => {
    const { pool, calls } = makePool({ batches: [[beginRow(), ...bodyRows(), endRow()]] });

    await drainOnce(pool);

    const texts = calls.map((c) => c.text);
    const deleteIndexes = texts.map((t, i) => (t.startsWith('DELETE FROM') ? i : -1)).filter((i) => i >= 0);
    const lastDelete = deleteIndexes[deleteIndexes.length - 1];
    const firstUpsert = texts.findIndex((t) => t.startsWith('INSERT INTO "query_'));

    // A re-insert that landed before the purge would be deleted by it.
    expect(lastDelete).toBeLessThan(firstUpsert);
  });

  it('does not re-apply the span rows individually after the span', async () => {
    const { pool, calls } = makePool({ batches: [[beginRow(), ...bodyRows(), endRow()]] });

    await drainOnce(pool);

    // Two body rows, applied exactly once each — inside the transaction.
    expect(calls.filter((c) => c.text.startsWith('INSERT INTO "query_'))).toHaveLength(2);
  });

  it('advances the cursor past the whole span', async () => {
    const { pool, calls } = makePool({ batches: [[beginRow(), ...bodyRows(), endRow()]] });

    await drainOnce(pool);

    // From a non-zero cursor the advance is the compare-and-swap UPDATE.
    const cursor = calls.filter((c) => c.text.includes('UPDATE query_projection_cursor')).pop();
    expect(Number(cursor!.values[1])).toBe(13);
  });

  it('refuses a span whose end marker is missing rather than purging', async () => {
    const { pool, calls, spanTransactions } = makePool({ batches: [[beginRow()]], end: null });

    const service = await drainOnce(pool);

    // THE DANGEROUS CASE: purging without the re-insert would delete the
    // tournament's read rows and never restore them.
    expect(calls.filter((c) => c.text.startsWith('DELETE FROM'))).toHaveLength(0);
    expect(spanTransactions()).toEqual([]);
    expect((await service.getStatus()).lastError).toContain('no matching snapshot_end');
  });

  it('refuses a truncated span rather than committing a partial snapshot', async () => {
    const { pool, calls, spanTransactions } = makePool({
      batches: [[beginRow(), ...bodyRows(), endRow()]],
      // end marker claims 5 rows; only 2 are present
      end: endRow({ row_data: { deltaCount: 5 } }),
    });

    const service = await drainOnce(pool);

    expect(calls.filter((c) => c.text.startsWith('DELETE FROM'))).toHaveLength(0);
    expect(spanTransactions()).toEqual([]);
    expect((await service.getStatus()).lastError).toContain('refusing truncated snapshot');
  });

  it('rolls back and releases the client when a span statement fails', async () => {
    const { pool, client, released, spanTransactions } = makePool({
      batches: [[beginRow(), ...bodyRows(), endRow()]],
      failOn: (text) => text.startsWith('INSERT INTO "query_events"'),
    });

    const service = await drainOnce(pool);

    // the span's transaction (the one that purged) rolled back: no purge was committed
    expect(spanTransactions().length).toBeGreaterThan(0);
    expect(spanTransactions().every((t) => t.end === 'ROLLBACK')).toBe(true);
    // A leaked client would exhaust the pool after enough failures: every client taken is given back.
    expect(released()).toBe(pool.connect.mock.calls.length);
    expect(client.release).toHaveBeenCalled();
    expect((await service.getStatus()).failures).toBeGreaterThan(0);
  });

  it('rejects a purge scope naming a table that is not tournament-scoped', async () => {
    const { pool, calls, txn } = makePool({
      // `venues` is a cross-tournament dimension keyed by venue_id — purging it
      // by tournament would delete another tournament's venues.
      batches: [[beginRow({ row_data: { tables: ['venues'], source: 'x' } }), ...bodyRows(), endRow()]],
    });

    const service = await drainOnce(pool);

    expect(txn).toContain('ROLLBACK');
    expect(calls.filter((c) => c.text.startsWith('DELETE FROM'))).toHaveLength(0);
    expect((await service.getStatus()).lastError).toContain('not tournament-scoped');
  });

  it('rejects a purge scope naming an unknown table', async () => {
    const { pool, txn } = makePool({
      batches: [[beginRow({ row_data: { tables: ['pg_catalog.pg_user'], source: 'x' } }), ...bodyRows(), endRow()]],
    });

    const service = await drainOnce(pool);

    // The scope arrives over a queue; it is validated against TABLE_META, never
    // interpolated as given.
    expect(txn).toContain('ROLLBACK');
    expect((await service.getStatus()).lastError).toContain('unknown read-model table');
  });

  it('rejects a begin marker with no purge scope', async () => {
    const { pool, spanTransactions } = makePool({
      batches: [[beginRow({ row_data: { tables: [], source: 'x' } }), ...bodyRows(), endRow()]],
    });

    const service = await drainOnce(pool);

    expect(spanTransactions()).toEqual([]);
    expect((await service.getStatus()).lastError).toContain('declares no purge scope');
  });

  it('counts applied snapshots for monitoring', async () => {
    const { pool } = makePool({ batches: [[beginRow(), ...bodyRows(), endRow()]] });

    const service = await drainOnce(pool);

    expect((await service.getStatus()).snapshotsApplied).toBe(1);
  });

  it('does not re-apply a span whose tail falls into the next batch', async () => {
    // THE PRODUCTION DEFECT: a batch is a fixed ROW COUNT,
    // so it cuts wherever it lands — 500-row batches over 50-row college dual spans
    // ended mid-span every time. The span is applied in full at its begin, but
    // the cursor stops at the batch's last row, so the next batch re-reads the
    // tail. Batch 1 cuts after the first body row; batch 2 carries the rest.
    const [first, second] = bodyRows();
    const { pool, calls, txn } = makePool({
      batches: [
        [beginRow(), first],
        [second, endRow()],
      ],
    });

    const service = await drainBatches(pool, 2);

    // Applied once each, inside the one transaction — not again on the re-read.
    expect(calls.filter((c) => c.text.startsWith('INSERT INTO "query_'))).toHaveLength(2);
    expect(txn).toEqual(['BEGIN', 'COMMIT']);
    expect((await service.getStatus()).snapshotsApplied).toBe(1);
  });

  it('does not report the straddling span end as an orphan', async () => {
    const [first, second] = bodyRows();
    const { pool } = makePool({
      batches: [
        [beginRow(), first],
        [second, endRow()],
      ],
    });

    const service = await drainBatches(pool, 2);
    const status = await service.getStatus();

    // The error that flooded production logs: the end marker reached a batch that could no
    // longer see the begin its span had already been applied under.
    expect(status.lastError).toBeNull();
    expect(status.failures).toBe(0);
    expect(status.lastSeq).toBe(13);
  });

  it('skips an end marker whose begin is behind the cursor (restart mid-span)', async () => {
    // In-memory pairing cannot survive a restart, so the consumer asks the queue
    // instead: rows drain in seq order, so a begin at a lower seq was already
    // handled and this marker is a no-op.
    const { pool } = makePool({ batches: [[endRow()]], beginLookup: [{ seq: 10 }] });

    const service = await drainBatchesFrom(pool, 12, 1);
    const status = await service.getStatus();

    expect(status.lastError).toBeNull();
    expect(status.failures).toBe(0);
  });

  it('still reports an end marker whose begin was never enqueued', async () => {
    // Control for the test above — same marker, same cursor, empty lookbehind.
    // A producer that emits an end with no begin is a real break and stays loud.
    const { pool } = makePool({ batches: [[endRow()]], beginLookup: [] });

    const service = await drainBatchesFrom(pool, 12, 1);

    expect((await service.getStatus()).lastError).toContain('orphan snapshot_end');
  });

  it('applies an interleaved other-tournament delta outside the span', async () => {
    // Seq 13, between the span's body (11, 12) and its end (14) — CFS emits the
    // span in one INSERT, but BIGSERIAL values from a concurrent producer can
    // still land inside the range.
    const foreign = {
      seq: 13,
      tournament_id: 't-OTHER',
      op: 'upsert',
      table_name: 'tournaments',
      row_key: { tournament_id: 't-OTHER' },
      row_data: { tournament_id: 't-OTHER', tournament_name: 'Elsewhere' },
      topic: 'x',
    };
    const { pool, calls } = makePool({
      batches: [[beginRow(), ...bodyRows(), foreign, endRow({ seq: 14 })]],
      end: endRow({ seq: 14 }),
      // the span body query filters by tournament_id, so the foreign row is not
      // part of the span
      body: bodyRows(),
    });

    await drainOnce(pool);

    // Three upserts total: two inside the span, one for the other tournament
    // applied on its own.
    expect(calls.filter((c) => c.text.startsWith('INSERT INTO "query_'))).toHaveLength(3);
  });
});

/**
 * CFS migration 055 stamps `snapshot_id` on every BODY row of a span (the
 * markers keep it in `row_key`). Selecting the body by identity rather than by
 * the seq range between the markers stops a span's membership depending on
 * which seqs happen to fall between them. The range query stays as the
 * fallback: a consumer can be deployed before the migration, and spans written
 * before it carry NULL in the column.
 */
describe('projection consumer — span body by snapshot_id', () => {
  const bodyQueries = (calls: { text: string; values: any[] }[]) => ({
    byId: calls.filter((c) => c.text.includes('WHERE snapshot_id = $1 AND tournament_id = $2')),
    byRange: calls.filter((c) => c.text.includes('WHERE seq > $1 AND seq < $2')),
  });
  const upserts = (calls: { text: string }[]) => calls.filter((c) => c.text.startsWith('INSERT INTO "query_'));

  it('selects the body by snapshot_id when the column exists', async () => {
    const { pool, calls, txn } = makePool({
      batches: [[beginRow(), ...bodyRows(), endRow()]],
      snapshotIdColumn: true,
    });

    const service = await drainOnce(pool);

    const { byId, byRange } = bodyQueries(calls);
    expect(byId).toHaveLength(1);
    expect(byId[0].values).toEqual(['snap-1', 't-1']);
    expect(byRange).toHaveLength(0);
    expect(txn).toEqual(['BEGIN', 'COMMIT']);
    expect(upserts(calls)).toHaveLength(2);
    expect((await service.getStatus()).snapshotIdColumn).toBe(true);
  });

  it('falls back to the seq range when the id selects nothing but rows are expected (pre-055 span)', async () => {
    const { pool, calls, txn } = makePool({
      batches: [[beginRow(), ...bodyRows(), endRow()]],
      snapshotIdColumn: true,
      bodyById: [],
    });

    await drainOnce(pool);

    const { byId, byRange } = bodyQueries(calls);
    expect(byId).toHaveLength(1);
    expect(byRange).toHaveLength(1);
    expect(txn).toEqual(['BEGIN', 'COMMIT']);
    expect(upserts(calls)).toHaveLength(2);
  });

  it('does not fall back when the end marker promises an empty body', async () => {
    const emptyEnd = endRow({ seq: 11, row_data: { deltaCount: 0 } });
    const { pool, calls, txn } = makePool({
      batches: [[beginRow(), emptyEnd]],
      end: emptyEnd,
      snapshotIdColumn: true,
      bodyById: [],
    });

    await drainOnce(pool);

    expect(bodyQueries(calls).byRange).toHaveLength(0);
    // An empty span still purges: every entity in scope was removed from the record.
    expect(txn).toEqual(['BEGIN', 'COMMIT']);
    expect(upserts(calls)).toHaveLength(0);
  });

  it('keeps the deltaCount check on the by-id body', async () => {
    const { pool, calls, spanTransactions } = makePool({
      batches: [[beginRow(), ...bodyRows(), endRow()]],
      snapshotIdColumn: true,
      bodyById: bodyRows().slice(0, 1),
    });

    const service = await drainOnce(pool);

    expect(calls.filter((c) => c.text.startsWith('DELETE FROM'))).toHaveLength(0);
    expect(spanTransactions()).toEqual([]);
    expect((await service.getStatus()).lastError).toContain('refusing truncated snapshot');
  });

  it('uses the seq range when the column is absent', async () => {
    const { pool, calls } = makePool({ batches: [[beginRow(), ...bodyRows(), endRow()]], snapshotIdColumn: false });

    const service = await drainOnce(pool);

    const { byId, byRange } = bodyQueries(calls);
    expect(byId).toHaveLength(0);
    expect(byRange).toHaveLength(1);
    expect((await service.getStatus()).snapshotIdColumn).toBe(false);
  });

  it('re-checks a column that was absent, and picks it up once CFS adds it', async () => {
    let present = false;
    const { pool, calls } = makePool({
      // The second batch is a later span for the same tournament; the mock's
      // marker and body lookups answer the same rows, which is all this needs.
      batches: [[beginRow(), ...bodyRows(), endRow()], [beginRow({ seq: 14 })]],
      snapshotIdColumn: () => present,
    });

    const service = await drainOnce(pool);
    expect(bodyQueries(calls).byId).toHaveLength(0);
    expect((await service.getStatus()).snapshotIdColumn).toBe(false);

    // CFS runs migration 055 while this consumer is up — no restart.
    present = true;
    await service.poll();

    expect(bodyQueries(calls).byId).toHaveLength(1);
    expect((await service.getStatus()).snapshotIdColumn).toBe(true);
  });
});

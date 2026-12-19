import { TableMeta, tableMetaFor } from './tableMeta';

export interface OutboxRow {
  seq: string | number;
  tournament_id: string;
  op: string;
  table_name: string;
  row_key: Record<string, any>;
  row_data: Record<string, any> | null;
  topic: string | null;
}

export interface SqlStatement {
  text: string;
  values: any[];
}

// Quote an identifier. Every name reaching here is already validated against the
// TABLE_META allow-list (lowercase snake_case table/column names — never
// untrusted free text), so there is nothing to escape; the quotes only guard
// against a column that happens to collide with a SQL reserved word.
function ident(name: string): string {
  return `"${name}"`;
}

// The outbox carries SCHEMA-AGNOSTIC logical table names (`tournaments`,
// `match_ups`, …); the read-model's PHYSICAL tables are `query_`-prefixed to
// avoid colliding with CFS's own `public.tournaments` (record storage) on the
// shared DB. Map logical → physical here, after the logical name is validated.
function physicalTable(logical: string): string {
  return `query_${logical}`;
}

/** The upsert's alias for the existing row, so the change guard can compare it with EXCLUDED. */
const TARGET = 'target';

function pickColumns(meta: TableMeta, data: Record<string, any>): string[] {
  return meta.columns.filter((col) => Object.prototype.hasOwnProperty.call(data, col));
}

/**
 * Build an idempotent UPSERT from a delta's row_data. Only allow-listed columns
 * are written; the primary key must be fully present. Partial upserts (e.g. a
 * MODIFY_MATCHUP slim result carrying only result columns) update just those
 * columns and leave the rest untouched. `updated_at` is stamped to now() on
 * tables that have it — never taken from the delta.
 */
export function buildUpsert(table: string, row: Record<string, any>): SqlStatement {
  const meta = tableMetaFor(table);
  if (!meta) throw new Error(`unknown read-model table '${table}'`);

  const cols = pickColumns(meta, row);
  const missingPk = meta.pk.filter((k) => !cols.includes(k));
  if (missingPk.length) throw new Error(`upsert into ${table} missing pk column(s): ${missingPk.join(', ')}`);

  const values = cols.map((col) => row[col]);
  const placeholders = cols.map((_col, i) => `$${i + 1}`);

  const insertCols = [...cols];
  const insertPlaceholders = [...placeholders];
  if (meta.hasUpdatedAt) {
    insertCols.push('updated_at');
    insertPlaceholders.push('now()');
  }

  const updatableCols = cols.filter((col) => !meta.pk.includes(col));
  const setClauses = updatableCols.map((col) => `${ident(col)} = EXCLUDED.${ident(col)}`);
  if (meta.hasUpdatedAt) setClauses.push('updated_at = now()');

  // The update runs only when a written column actually differs: a delta that repeats what the row already holds
  // (a re-projected draw, an unchanged discovery row, a name that did not change) writes no new row version, no WAL,
  // and does not move updated_at.
  const target = updatableCols.map((col) => `${TARGET}.${ident(col)}`).join(', ');
  const excluded = updatableCols.map((col) => `EXCLUDED.${ident(col)}`).join(', ');
  const conflict = meta.pk.map(ident).join(', ');
  const onConflict = updatableCols.length
    ? `ON CONFLICT (${conflict}) DO UPDATE SET ${setClauses.join(', ')} WHERE (${target}) IS DISTINCT FROM (${excluded})`
    : `ON CONFLICT (${conflict}) DO NOTHING`;

  const text = `INSERT INTO ${ident(physicalTable(table))} AS ${TARGET} (${insertCols.map(ident).join(', ')}) VALUES (${insertPlaceholders.join(', ')}) ${onConflict}`;
  return { text, values };
}

/**
 * Build a DELETE from a delta's row_key. The key is an arbitrary equality filter
 * (so a whole draw / event can be removed by `{ draw_id }` / `{ event_id }`),
 * restricted to allow-listed columns. A key with no allow-listed column is
 * rejected — we never emit an unfiltered `DELETE FROM <table>`.
 */
export function buildDelete(table: string, key: Record<string, any>): SqlStatement {
  const meta = tableMetaFor(table);
  if (!meta) throw new Error(`unknown read-model table '${table}'`);

  const cols = pickColumns(meta, key ?? {});
  if (!cols.length) throw new Error(`delete from ${table} has no valid key columns (refusing unfiltered delete)`);

  const where = cols.map((col, i) => `${ident(col)} = $${i + 1}`).join(' AND ');
  const values = cols.map((col) => key[col]);
  return { text: `DELETE FROM ${ident(physicalTable(table))} WHERE ${where}`, values };
}

/**
 * Build a targeted UPDATE from a delta's row_data (SET columns) + row_key (WHERE
 * filter). Both are restricted to allow-listed columns; an empty key is rejected
 * (never an unfiltered UPDATE). Used by the person-claim path to stamp
 * `person_id` on every competitor/entry row for a participantId without knowing
 * their primary keys.
 */
export function buildUpdate(table: string, set: Record<string, any>, key: Record<string, any>): SqlStatement {
  const meta = tableMetaFor(table);
  if (!meta) throw new Error(`unknown read-model table '${table}'`);

  const setCols = pickColumns(meta, set ?? {});
  if (!setCols.length) throw new Error(`update ${table} has no valid SET columns`);
  const keyCols = pickColumns(meta, key ?? {});
  if (!keyCols.length) throw new Error(`update ${table} has no valid key columns (refusing unfiltered update)`);

  const setClause = setCols.map((col, i) => `${ident(col)} = $${i + 1}`).join(', ');
  // Only rows whose SET columns would actually change are rewritten (see buildUpsert).
  const changed = `(${setCols.map(ident).join(', ')}) IS DISTINCT FROM (${setCols.map((_c, i) => `$${i + 1}`).join(', ')})`;
  const whereClause = [...keyCols.map((col, i) => `${ident(col)} = $${setCols.length + i + 1}`), changed].join(' AND ');
  const values = [...setCols.map((col) => set[col]), ...keyCols.map((col) => key[col])];
  return { text: `UPDATE ${ident(physicalTable(table))} SET ${setClause} WHERE ${whereClause}`, values };
}

/** Ops that bracket a snapshot span rather than describing a single row write. */
export const SNAPSHOT_BEGIN = 'snapshot_begin';
export const SNAPSHOT_END = 'snapshot_end';

export function isSnapshotMarker(op: string): boolean {
  return op === SNAPSHOT_BEGIN || op === SNAPSHOT_END;
}

/**
 * Build the tournament-scoped purge for one table of a snapshot span.
 *
 * This is the only place the consumer issues a delete that is not derived from a
 * delta's own row_key, so it is deliberately narrow:
 *
 *  - the table must be in the TABLE_META allow-list (the marker's `tables` list
 *    is CFS-written, but it is still data arriving over a queue — it is never
 *    interpolated unvalidated);
 *  - the table must actually declare a `tournament_id` column, otherwise the
 *    delete silently matches nothing and the snapshot leaves the orphans it
 *    exists to remove. `venues` is the real case: it is a cross-tournament
 *    dimension keyed by venue_id, and purging it by tournament would delete
 *    another tournament's venues;
 *  - `tournamentId` must be non-empty, so a malformed marker can never widen
 *    into an unfiltered `DELETE FROM <table>`.
 */
export function buildSnapshotPurge(table: string, tournamentId: string): SqlStatement {
  const meta = tableMetaFor(table);
  if (!meta) throw new Error(`snapshot purge names unknown read-model table '${table}'`);
  if (!meta.columns.includes('tournament_id')) {
    throw new Error(`snapshot purge of '${table}' is not tournament-scoped (no tournament_id column)`);
  }
  if (!tournamentId) throw new Error(`snapshot purge of '${table}' has no tournamentId (refusing unfiltered delete)`);

  return {
    text: `DELETE FROM ${ident(physicalTable(table))} WHERE ${ident('tournament_id')} = $1`,
    values: [tournamentId],
  };
}

/** Build the SQL for a single outbox delta, or throw if the delta is malformed. */
export function buildDeltaSql(row: OutboxRow): SqlStatement {
  if (row.op === 'upsert') {
    if (!row.row_data) throw new Error(`upsert delta seq ${row.seq} has null row_data`);
    return buildUpsert(row.table_name, row.row_data);
  }
  if (row.op === 'delete') return buildDelete(row.table_name, row.row_key);
  if (row.op === 'update') {
    if (!row.row_data) throw new Error(`update delta seq ${row.seq} has null row_data`);
    return buildUpdate(row.table_name, row.row_data, row.row_key);
  }
  if (isSnapshotMarker(row.op)) {
    // Markers are span-level control rows; the consumer handles them before
    // reaching here. Landing on one means a span was processed row-by-row,
    // which would apply its upserts WITHOUT the purge — the silent half-fix.
    throw new Error(`snapshot marker '${row.op}' at seq ${row.seq} reached the row applier`);
  }
  throw new Error(`unknown delta op '${row.op}' at seq ${row.seq}`);
}

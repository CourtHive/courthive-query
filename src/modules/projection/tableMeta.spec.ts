import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';

import { TABLE_META } from './tableMeta';

/**
 * tableMeta ↔ migration parity.
 *
 * `deltaApplier` filters every delta's row_data against `TABLE_META[table].columns` before
 * building SQL. That allow-list is a security boundary — but it is also a silent one: a
 * column present in the migrations and absent from `columns` is dropped from every delta
 * with no error, and a column present in `columns` and absent from the migrations blows up
 * only at apply time, in production, on the first delta that carries it.
 *
 * Both directions are guarded here because the producer (factory `readModel.matchUpRow`)
 * lives in a DIFFERENT REPO, so nothing else makes the three-way agreement visible.
 */

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'storage', 'migrations');

/** Migration file contents in APPLY order — the order the runner uses, and the order in which
 *  ADD COLUMN and DROP COLUMN must be replayed for the final shape to be correct. */
function migrationsInOrder(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b))
    .map((file) => readFileSync(join(MIGRATIONS_DIR, file), 'utf-8'));
}

/** The columns `query_<table>` ends up with after every migration is applied in order.
 *  Replays CREATE TABLE, ALTER TABLE ADD COLUMN and ALTER TABLE DROP COLUMN — a column added
 *  and later dropped must NOT appear, or the parity assertions below report phantom drift. */
function declaredColumns(migrations: string[], table: string): Set<string> {
  const columns = new Set<string>();
  const physical = `query_${table}`;

  for (const sql of migrations) {
    const createMatch = new RegExp(`CREATE TABLE IF NOT EXISTS ${physical}\\s*\\(([\\s\\S]*?)\\n\\);`, 'i').exec(sql);
    if (createMatch) {
      for (const line of createMatch[1].split('\n')) {
        const withoutComment = line.split('--')[0].trim();
        const column = /^([a-z_][a-z0-9_]*)\s+/i.exec(withoutComment);
        // skip table-level constraint clauses, which start with a keyword rather than a column
        if (column && !['primary', 'unique', 'foreign', 'constraint', 'check'].includes(column[1].toLowerCase())) {
          columns.add(column[1]);
        }
      }
    }

    const addColumn = new RegExp(
      `ALTER TABLE ${physical}\\s+ADD COLUMN(?: IF NOT EXISTS)?\\s+([a-z_][a-z0-9_]*)`,
      'gi',
    );
    let added: RegExpExecArray | null;
    while ((added = addColumn.exec(sql)) !== null) columns.add(added[1]);

    const dropColumn = new RegExp(`ALTER TABLE ${physical}\\s+DROP COLUMN(?: IF EXISTS)?\\s+([a-z_][a-z0-9_]*)`, 'gi');
    let dropped: RegExpExecArray | null;
    while ((dropped = dropColumn.exec(sql)) !== null) columns.delete(dropped[1]);
  }

  return columns;
}

/** SQL with `--` comments stripped. Essential here rather than cosmetic: migration 021's
 *  header discusses `PRIMARY KEY (event_id)` in prose, and a parser that read comments would
 *  take the defect being described as the schema. */
function withoutComments(sql: string): string {
  return sql
    .split('\n')
    .map((line) => line.split('--')[0])
    .join('\n');
}

/** The PRIMARY KEY `query_<table>` ends up with after every migration is applied in order.
 *  Handles the three forms these migrations use: an inline `col text PRIMARY KEY`, a
 *  table-level `PRIMARY KEY (a, b)`, and a later `ALTER TABLE … ADD CONSTRAINT … PRIMARY KEY
 *  (a, b)` which REPLACES whatever came before. */
function declaredPrimaryKey(migrations: string[], table: string): string[] {
  const physical = `query_${table}`;
  let pk: string[] = [];

  for (const raw of migrations) {
    const sql = withoutComments(raw);

    const createMatch = new RegExp(`CREATE TABLE IF NOT EXISTS ${physical}\\s*\\(([\\s\\S]*?)\\n\\);`, 'i').exec(sql);
    if (createMatch) {
      const body = createMatch[1];
      const tableLevel = /^\s*PRIMARY KEY\s*\(([^)]*)\)/im.exec(body);
      if (tableLevel) {
        pk = tableLevel[1].split(',').map((column) => column.trim());
      } else {
        const inline = /^\s*([a-z_][a-z0-9_]*)\s+[a-z]+\s+PRIMARY KEY/im.exec(body);
        if (inline) pk = [inline[1]];
      }
    }

    const altered = new RegExp(
      `ALTER TABLE ${physical}\\s+ADD CONSTRAINT\\s+[a-z_][a-z0-9_]*\\s+PRIMARY KEY\\s*\\(([^)]*)\\)`,
      'i',
    ).exec(sql);
    if (altered) pk = altered[1].split(',').map((column) => column.trim());
  }

  return pk;
}

describe('tableMeta ↔ migrations parity', () => {
  const migrations = migrationsInOrder();

  // falsify the parser before trusting it: a table we know the shape of must come back
  // with known-present and known-absent columns, or every assertion below is vacuous
  it('extracts real column names from the migrations', () => {
    const columns = declaredColumns(migrations, 'match_ups');
    expect(columns.has('match_up_id')).toBe(true); // CREATE TABLE (001)
    expect(columns.has('score_source')).toBe(true); // ADD COLUMN (016)
    expect(columns.has('column_that_does_not_exist')).toBe(false);
    expect(columns.size).toBeGreaterThan(10);
  });

  // DROP COLUMN must be replayed too: round_segment was created in 001 and dropped in 014,
  // and a parser that ignored the drop reported it as drift against the allow-list
  it('excludes a column that a later migration dropped', () => {
    const columns = declaredColumns(migrations, 'scheduling_profile');
    expect(columns.has('round_segment')).toBe(false);
    expect(columns.has('round_segment_number')).toBe(true);
    expect(columns.has('round_segments_count')).toBe(true);
  });

  it.each(Object.keys(TABLE_META))('every %s column in the allow-list exists in the migrations', (table) => {
    const declared = declaredColumns(migrations, table);
    expect(declared.size).toBeGreaterThan(0);

    const missing = TABLE_META[table].columns.filter((column) => !declared.has(column));
    expect(missing).toEqual([]);
  });

  it.each(Object.keys(TABLE_META))('every %s column in the migrations is in the allow-list', (table) => {
    const declared = [...declaredColumns(migrations, table)];
    const allowed = new Set([...TABLE_META[table].columns, 'updated_at', 'created_at']);

    // a declared column missing from the allow-list is silently dropped from every delta
    const unlisted = declared.filter((column) => !allowed.has(column));
    expect(unlisted).toEqual([]);
  });

  it.each(Object.keys(TABLE_META))('every %s primary key column is in the allow-list', (table) => {
    const { pk, columns } = TABLE_META[table];
    expect(pk.length).toBeGreaterThan(0);
    expect(pk.filter((column) => !columns.includes(column))).toEqual([]);
  });

  /**
   * `TABLE_META[t].pk` IS the `ON CONFLICT` target `buildUpsert` emits, so it has to name the
   * real constraint. Disagreement fails in production on the first delta for that table —
   * "there is no unique or exclusion constraint matching the ON CONFLICT specification" — and
   * nothing before this checked it.
   *
   * Worth more than the failure it prevents. The registry saying one thing while the schema
   * says another is the shape of the defect migration 021 exists to fix: `pk: ['event_id']`
   * was faithful to a constraint that was itself wrong, and both agreed with each other for
   * as long as nobody compared them to what the data needed.
   */
  it('falsifies the primary-key parser before the parity assertion trusts it', () => {
    // inline `venue_id text PRIMARY KEY` (001) — a table no re-key has touched, so this
    // case keeps testing the inline FORM rather than drifting with the schema
    expect(declaredPrimaryKey(migrations, 'venues')).toEqual(['venue_id']);
    // table-level composite (001)
    expect(declaredPrimaryKey(migrations, 'entries')).toEqual(['tournament_id', 'event_id', 'participant_id']);
    // ALTER TABLE … ADD CONSTRAINT replacing an earlier inline PK (006 → 021)
    expect(declaredPrimaryKey(migrations, 'events')).toEqual(['tournament_id', 'event_id']);
    // and replacing an earlier TABLE-LEVEL composite (001 → 022)
    expect(declaredPrimaryKey(migrations, 'match_up_competitors')).toEqual([
      'tournament_id',
      'match_up_id',
      'side_number',
      'competitor_index',
    ]);
    // a table that does not exist yields nothing rather than a false positive
    expect(declaredPrimaryKey(migrations, 'table_that_does_not_exist')).toEqual([]);
  });

  it.each(Object.keys(TABLE_META))('%s primary key matches the migrations', (table) => {
    const declared = declaredPrimaryKey(migrations, table);
    expect(declared.length).toBeGreaterThan(0);
    expect(TABLE_META[table].pk).toEqual(declared);
  });
});

import { Pool } from 'pg';

import { TABLE_META } from './tableMeta';

/**
 * Refuse to run against a schema this build does not match.
 *
 * `TABLE_META[t].pk` IS the `ON CONFLICT` target `buildUpsert` emits. When the registry and the
 * database disagree, every upsert for that table fails with *"there is no unique or exclusion
 * constraint matching the ON CONFLICT specification"* — and `applyBatch` is skip-and-surface, so
 * it logs, skips, and ADVANCES THE CURSOR. The projection then proceeds, quietly applying the
 * deletes and dropping the inserts.
 *
 * That is not hypothetical. A build with pre-022 `pk` values once drained a post-022 database:
 * well over a million failures, and `query_structures` lost most of its rows because its rebuild
 * emits a delete immediately before each upsert. The failures were real and logged — where nobody
 * was reading.
 *
 * A stale build cannot be trusted to notice its own staleness once it is running, so the check
 * belongs at BOOT, before a single delta is applied. Two consumers made that incident destructive,
 * but one stale consumer is sufficient to cause it, which is why this guard is independent of the
 * singleton lock.
 *
 * Deliberately compares only the PRIMARY KEY, not the full column set: columns are already
 * allow-listed by `pickColumns`, and an unknown column is dropped rather than fatal. The primary
 * key is the one piece of schema the SQL text hard-codes.
 */

export interface PkMismatch {
  table: string;
  expected: string[];
  actual: string[];
}

/** The real primary-key columns of each `query_*` table, in ordinal order. */
export async function readPrimaryKeys(pool: Pool): Promise<Map<string, string[]>> {
  const { rows } = await pool.query(`
    SELECT c.conrelid::regclass::text AS table_name,
           -- ::text is load-bearing. pg_attribute.attname is type "name", so array_agg yields
           -- name[] -- for which node-postgres has NO parser, handing back the raw literal
           -- {tournament_id,structure_id} as a STRING. Array length then measures characters (a
           -- false mismatch on every table) and join() is undefined. Caught only on a real
           -- database: the unit mocks returned genuine JS arrays and agreed with each other
           -- while disagreeing with the driver.
           array_agg(a.attname::text ORDER BY k.ord) AS columns
      FROM pg_constraint c
      JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
     WHERE c.contype = 'p'
       AND c.connamespace = 'public'::regnamespace
       AND c.conrelid::regclass::text LIKE 'query\\_%'
     GROUP BY 1`);

  return new Map(
    rows.map((row: any) => {
      if (!Array.isArray(row.columns)) {
        throw new Error(
          `expected a text[] of primary-key columns for ${row.table_name}, got ` +
            `${typeof row.columns} (${String(row.columns)}). The driver did not parse the array — ` +
            `check the ::text cast in this query.`,
        );
      }
      return [row.table_name, row.columns as string[]];
    }),
  );
}

/**
 * Every table whose declared pk disagrees with the database.
 *
 * A table that does not exist yet is NOT a mismatch: migrations run at boot and a fresh database
 * legitimately lacks them. Absence fails later and loudly on its own (`42P01`), whereas treating
 * it as a mismatch here would refuse to start the very process that creates the tables.
 */
export async function findPkMismatches(pool: Pool): Promise<PkMismatch[]> {
  const actual = await readPrimaryKeys(pool);
  const mismatches: PkMismatch[] = [];

  for (const [table, meta] of Object.entries(TABLE_META)) {
    const physical = `query_${table}`;
    const found = actual.get(physical);
    if (!found) continue; // table not created yet — see above
    if (found.length !== meta.pk.length || found.some((col, i) => col !== meta.pk[i])) {
      mismatches.push({ table: physical, expected: [...meta.pk], actual: found });
    }
  }

  return mismatches;
}

/** Human-readable, with the remedy — this text is what someone reads at 3am. */
export function describeMismatches(mismatches: PkMismatch[]): string {
  const lines = mismatches.map(
    (m) => `  ${m.table}: this build expects (${m.expected.join(', ')}), database has (${m.actual.join(', ')})`,
  );
  return (
    `read-model schema does not match this build:\n${lines.join('\n')}\n` +
    `Every upsert for those tables would fail on its ON CONFLICT target and be SKIPPED while the ` +
    `cursor advanced — deletes applying and inserts vanishing. Deploy the build that matches this ` +
    `database, or run the pending migrations.`
  );
}

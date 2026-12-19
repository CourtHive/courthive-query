import { Pool } from 'pg';

import { TABLE_META } from './tableMeta';

/**
 * Whether the read-model tables are written to the WAL (READ_MODEL_TABLES).
 *
 *   follow (default)  unlogged exactly when CFS's outbox (`projection_queue`) is. CFS sets the outbox from its own
 *                     READ_MODEL_TABLES (unlogged by default) and recovers a crash: its sentinel is emptied with the
 *                     outbox, and Projection-Producer requests a rebuild of every tournament under a new epoch.
 *   logged            always logged: crash-safe and carried by streaming replicas and base backups, for a deployment
 *                     that reads them from a replica or wants every table crash-safe.
 *
 * There is no plain `unlogged`: read-model tables that are unlogged while the outbox is logged are the one combination
 * where a crash empties them and nothing requests the rebuild. Following the outbox rules it out.
 *
 * The cursor (`query_projection_cursor`) is not a read-model table and always stays logged: it holds the epoch that
 * tells this consumer the outbox restarted.
 */
export type ReadModelPersistence = 'follow' | 'logged';

export function readModelPersistenceSetting(
  env: Record<string, string | undefined> = process.env,
): ReadModelPersistence {
  const value = (env.READ_MODEL_TABLES ?? 'follow').trim().toLowerCase();
  if (value === 'follow' || value === 'logged') return value;
  throw new Error(`READ_MODEL_TABLES must be 'follow' or 'logged', not '${env.READ_MODEL_TABLES}'`);
}

/** The physical read-model tables: every table the consumer writes. */
export function readModelTables(): string[] {
  return Object.keys(TABLE_META).map((table) => `query_${table}`);
}

/** 'u' or 'p' for the read-model tables under this setting, given the outbox's own persistence (undefined: absent). */
export function wantedPersistence(setting: ReadModelPersistence, outbox: string | undefined): 'u' | 'p' {
  return setting === 'follow' && outbox === 'u' ? 'u' : 'p';
}

export interface PersistenceResult {
  wanted: 'u' | 'p';
  switched: string[];
}

/**
 * Bring the read-model tables to the setting, switching only those that differ. Refuses, altering nothing, if a table
 * outside the read model references one (a logged table cannot reference an unlogged one, so the switch would fail
 * part-way). Inside the read model, a referencing table must change before (to unlogged) or after (to logged) the
 * table it references; each pass switches what it can, and a pass that switches nothing fails.
 */
export async function reconcileReadModelPersistence(
  pool: Pool,
  setting: ReadModelPersistence,
): Promise<PersistenceResult> {
  const tables = readModelTables();
  const outbox = await pool.query(
    `SELECT relpersistence FROM pg_class
      WHERE relname = 'projection_queue' AND relkind = 'r' AND relnamespace = current_schema()::regnamespace`,
  );
  const wanted = wantedPersistence(setting, outbox.rows[0]?.relpersistence);

  const outside = await pool.query(
    `SELECT c.conrelid::regclass::text AS referencing, c.confrelid::regclass::text AS referenced
       FROM pg_constraint c
      WHERE c.contype = 'f' AND c.confrelid::regclass::text = ANY($1) AND NOT (c.conrelid::regclass::text = ANY($1))`,
    [tables],
  );
  if (outside.rows.length) {
    const references = outside.rows.map((r) => `${r.referencing} → ${r.referenced}`).join(', ');
    throw new Error(`READ_MODEL_TABLES refused: tables outside the read model reference it (${references})`);
  }

  const differing = await pool.query(
    `SELECT relname FROM pg_class
      WHERE relkind = 'r' AND relnamespace = current_schema()::regnamespace AND relname = ANY($1) AND relpersistence <> $2
      ORDER BY relname`,
    [tables, wanted],
  );
  let pending: string[] = differing.rows.map((r) => r.relname);
  const switched: string[] = [];
  while (pending.length) {
    const failed: string[] = [];
    let lastError = '';
    for (const table of pending) {
      try {
        // table comes from the catalog and is one of readModelTables()
        await pool.query(`ALTER TABLE ${table} SET ${wanted === 'u' ? 'UNLOGGED' : 'LOGGED'}`);
        switched.push(table);
      } catch (err: any) {
        failed.push(table);
        lastError = err?.message ?? String(err);
      }
    }
    if (failed.length === pending.length) {
      throw new Error(`READ_MODEL_TABLES could not switch ${failed.join(', ')}: ${lastError}`);
    }
    pending = failed;
  }
  return { wanted, switched };
}

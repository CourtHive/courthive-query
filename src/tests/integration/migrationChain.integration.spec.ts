// The migration chain itself, executed end to end.
//
// Every other integration spec runs this chain as a side effect of asking for a
// scratch database, so a broken migration fails all of them. What this file adds
// is the part that has never been checked at all: that the runner records what
// it applied, that a SECOND run is a no-op, and that the chain is complete rather
// than merely non-throwing.
//
// Idempotence is not a theoretical property here. `MigrationRunnerService` runs
// on `onModuleInit` of every boot, against a shared `courthive` database that
// CFS also migrates, under an advisory lock. Every production start re-enters
// this code, so "applies cleanly the second time" is the normal case and not the
// edge one — and until now nothing anywhere asserted it.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { readdirSync } from 'fs';
import { join } from 'path';
import { Pool } from 'pg';

import { MigrationRunnerService } from '../../storage/migration-runner.service';
import { createScratchDatabase, Scratch } from './harness';

const MIGRATIONS_DIR = join(process.cwd(), 'src', 'storage', 'migrations');

function migrationFilesOnDisk(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));
}

describe('MigrationRunnerService — the chain, through the runner production uses', () => {
  let scratch: Scratch;
  let pool: Pool;

  beforeAll(async () => {
    scratch = await createScratchDatabase('migrations');
    pool = scratch.pool;
  }, 60000);

  afterAll(async () => {
    await scratch?.drop();
  });

  it('applies EVERY migration on disk and records each one', async () => {
    // Counted from the directory rather than hard-coded, so adding a migration
    // does not silently leave this assertion measuring the old chain.
    const onDisk = migrationFilesOnDisk();
    expect(onDisk.length).toBeGreaterThan(0);

    const { rows } = await pool.query(`SELECT name FROM query_schema_migrations ORDER BY name`);
    expect(rows.map((row: any) => row.name)).toEqual(onDisk);
  });

  it('is a no-op on a second run — which is what every production boot does', async () => {
    // ASSERTED FROM THE RUNNER'S OWN LOG, not from the tracking table.
    //
    // The first version of this test compared `name, applied_at` before and
    // after and asserted they were equal. That passes even when every migration
    // re-executes: `applyMigration` inserts its tracking row `ON CONFLICT DO
    // NOTHING`, so `applied_at` never moves, and the DDL is `CREATE ... IF NOT
    // EXISTS`, so re-running it changes nothing observable in the schema either.
    // Falsified by deleting the runner's `.filter((f) => !applied.has(f))` —
    // every migration then re-ran and the test stayed green.
    //
    // The one place the difference IS visible is what the runner says it did.
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

    await new MigrationRunnerService(pool).onModuleInit();

    const lines = log.mock.calls.map((call) => String(call[0]));
    expect(lines).toContain('All migrations up to date');
    // Not one migration executed. `Applied: <name>` is logged per migration, so
    // its absence is the assertion; `Applying N pending` would appear too.
    expect(lines.filter((line) => line.startsWith('Applied:'))).toEqual([]);
    expect(lines.filter((line) => /pending migration/.test(line))).toEqual([]);

    log.mockRestore();

    // And the record is still exactly the chain, unchanged.
    const { rows } = await pool.query(`SELECT name FROM query_schema_migrations ORDER BY name`);
    expect(rows.map((row: any) => row.name)).toEqual(migrationFilesOnDisk());
  });

  it('uses a tracking table DISTINCT from the one CFS owns', async () => {
    // Both services migrate the same
    // `courthive` database. Sharing `schema_migrations` would make each service
    // believe the other's migrations were its own and skip its whole chain.
    const { rows } = await pool.query(
      `SELECT to_regclass('query_schema_migrations') AS ours, to_regclass('schema_migrations') AS cfs`,
    );
    expect(rows[0].ours).toBe('query_schema_migrations');
    // On a scratch database CFS's table is absent, which is the point: this
    // service creates its own and never touches the other name.
    expect(rows[0].cfs).toBeNull();
  });

  it('built the read-model tables the query surface reads', async () => {
    // A chain that applied without error can still have applied the wrong
    // things. These four are what `QueryService` and `ProjectionConsumerService`
    // actually select from.
    const { rows } = await pool.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = ANY($1::text[])
        ORDER BY table_name`,
      [['query_entries', 'query_match_up_competitors', 'query_match_ups', 'query_tournaments']],
    );
    expect(rows.map((row: any) => row.table_name)).toEqual([
      'query_entries',
      'query_match_up_competitors',
      'query_match_ups',
      'query_tournaments',
    ]);
  });
});

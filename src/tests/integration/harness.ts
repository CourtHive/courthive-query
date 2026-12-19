// Integration-test harness — a REAL Postgres, a REAL migration chain.
//
// WHY THIS EXISTS. `courthive-query` once issued SQL with no database in CI. That
// read as "no database-backed tests exist", and that is not quite what was true: two specs
// already drove a real Postgres, and they were **16 tests that never ran** —
// gated behind `PROJECTION_CONSUMER_VERIFY=true` and skipped on every CI run
// since they were written. Evidence that never executes is worth nothing, and
// it is worse than nothing when it makes a repo look covered.
//
// Switching them on first required fixing two things, because both would have
// turned "never runs" into "runs and lies":
//
//   1. THE DEFAULT DATABASE WAS THE DEVELOPER'S REAL ONE. Those specs read
//      `PG_DATABASE || 'courthive'` and `PG_USER || 'charlesallen'`, then
//      `DELETE FROM query_tournaments`, `query_match_ups` and `query_entries`
//      in a `beforeEach`. The shared `courthive` database is where CFS and this
//      service both live. `TEST_DATABASE_URL` below has no such default, for
//      the same reason courthive-rankings' harness refuses one: a harness that
//      drops databases must never be one typo away from the one with data in
//      it.
//
//   2. THEY APPLIED TWO MIGRATIONS OUT OF NINETEEN, by reading `001` and `002`
//      off disk and executing them. So they asserted against a hand-picked
//      subset of the schema, which drifts from the real one silently — the
//      exact class of defect migration checks exist to catch, reintroduced inside the tests
//      meant to catch it. This harness runs `MigrationRunnerService`, the
//      service that migrates production, so the schema under test is the schema
//      that ships and the chain is executed in full on every CI run.
//
// Each spec gets its OWN scratch database, created and dropped per file, so
// specs cannot see each other's rows and need no ordering — and no `DELETE
// FROM` against a shared table, which is what made the old specs dangerous.

import { Pool } from 'pg';

import { MigrationRunnerService } from '../../storage/migration-runner.service';
import { requireTestDatabaseUrl } from './testDatabaseUrl';

// Where the scratch databases live. CI pointed this at the service container; a
// developer points it at a throwaway cluster
// (`TEST_DATABASE_URL=postgres://<user>@<host>:<port>/postgres`).
//
// It has NO default at all. The previous specs defaulted to `courthive` and then
// deleted rows from it; unset, this harness throws here, at import, before any
// spec can open a connection (see ./testDatabaseUrl.ts).
const ADMIN_URL = requireTestDatabaseUrl();

function urlFor(database: string): string {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${database}`;
  return url.toString();
}

export interface Scratch {
  pool: Pool;
  databaseName: string;
  drop: () => Promise<void>;
}

/**
 * Create a uniquely-named scratch database and apply the migration chain
 * through the SAME runner production uses.
 *
 * `MigrationRunnerService` is a Nest provider whose only dependency is the
 * pool, so it is constructed directly rather than through a testing module:
 * fewer moving parts, and `onModuleInit` is the whole of its public surface.
 * Calling it here means all nineteen migrations run against every scratch
 * database — the first time this chain has been executed by anything but a
 * developer's hand or a production boot.
 */
export async function createScratchDatabase(label: string): Promise<Scratch> {
  const databaseName = `query_it_${label}_${Math.random().toString(36).slice(2, 10)}`.toLowerCase();

  const admin = new Pool({ connectionString: urlFor('postgres') });
  try {
    await admin.query(`CREATE DATABASE ${databaseName}`);
  } finally {
    await admin.end();
  }

  const pool = new Pool({ connectionString: urlFor(databaseName) });
  await new MigrationRunnerService(pool).onModuleInit();
  await createCfsOwnedTables(pool);

  return {
    pool,
    databaseName,
    drop: async () => {
      await pool.end();
      const cleanup = new Pool({ connectionString: urlFor('postgres') });
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
      } finally {
        await cleanup.end();
      }
    },
  };
}

/**
 * The CFS-OWNED tables this service READS, which the harness has to build
 * itself: `projection_queue` (the outbox it drains) and `users` (which
 * `QueryService.resolvePersonId` joins for userId → personId).
 *
 * courthive-query READS this queue and never migrates it — CFS owns the outbox and this service owns
 * the read-model tables, one writer per table. So its DDL does not live in
 * `src/storage/migrations/` and the production runner cannot create it.
 *
 * THE COPY BELOW CAN DRIFT FROM CFS'S REAL DDL, and nothing here would notice —
 * which is precisely the risk for any service that reads a schema another
 * service owns (`courthive-hiveid` reads CFS's). It
 * is written out rather than hidden because a reader has to know which half of
 * this schema is authoritative. The columns are only those
 * `ProjectionConsumerService` actually selects; a CFS-side addition it does not
 * read cannot break these tests, and one it DOES read would fail them here
 * before production.
 */
async function createCfsOwnedTables(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS projection_queue (
      seq           BIGSERIAL PRIMARY KEY,
      tournament_id TEXT NOT NULL,
      op            TEXT NOT NULL,
      table_name    TEXT NOT NULL,
      row_key       JSONB NOT NULL,
      row_data      JSONB,
      topic         TEXT,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);

  // CFS migration 075: the outbox's crash marker, one row whose epoch the consumer follows. Reproduced whole.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS projection_outbox_sentinel (
      id         SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      epoch      UUID NOT NULL DEFAULT gen_random_uuid(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query('INSERT INTO projection_outbox_sentinel DEFAULT VALUES ON CONFLICT (id) DO NOTHING');

  // `users` lives in CFS's own migration 001 and is much wider than this. Only
  // the two columns `resolvePersonId` selects are reproduced, and `user_id` is
  // UUID because CFS types it that way — a TEXT stand-in would accept the
  // malformed ids the real column rejects, so the test would be laxer than
  // production rather than equal to it.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      user_id   UUID PRIMARY KEY,
      person_id TEXT
    )`);
}

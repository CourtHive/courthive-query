import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

import { MigrationRunnerService } from '../../storage/migration-runner.service';
import { PUBLIC_READ_ROLE } from '../../modules/query/publicVisibility';
import { requireTestDatabaseUrl } from './testDatabaseUrl';

/**
 * Migration 025 runs at service boot, and a failed migration stops the service. Production's login
 * may lack CREATEROLE, and the role may have been created by an operator, so the migration must
 * succeed for a login that can do neither: it reports a NOTICE and the public reads stay unable to
 * SET ROLE (they fail closed). This runs the whole chain as such a login.
 */

const ADMIN_URL = requireTestDatabaseUrl();
const suffix = Math.random().toString(36).slice(2, 10);
const LOGIN = `query_it_unpriv_${suffix}`;
const DATABASE = `query_it_unpriv_${suffix}`;

function urlFor(database: string, user?: string): string {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${database}`;
  if (user) {
    url.username = user;
    url.password = 'it';
  }
  return url.toString();
}

describe('migration 025 for a login without CREATEROLE', () => {
  let admin: Pool;

  beforeAll(async () => {
    admin = new Pool({ connectionString: urlFor('postgres') });
    // The role is cluster-wide: make sure it exists, as it will on any cluster an operator prepared.
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${PUBLIC_READ_ROLE}') THEN
        CREATE ROLE ${PUBLIC_READ_ROLE} NOLOGIN;
      END IF; END $$`);
    await admin.query(`CREATE ROLE ${LOGIN} LOGIN PASSWORD 'it' NOCREATEROLE NOSUPERUSER`);
    await admin.query(`CREATE DATABASE ${DATABASE} OWNER ${LOGIN}`);
  });

  afterAll(async () => {
    // On CI the test login's backend can still be connected here, after pool.end() has resolved. A FORCE
    // drop then terminates it, and the closing client reports 57P01 as an unhandled error that fails the run.
    // Wait until the database has no backends; FORCE stays as the backstop if one never leaves.
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const open = await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1', [DATABASE]);
      if (open.rows[0].n === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.query(`DROP ROLE IF EXISTS ${LOGIN}`);
    await admin.end();
  });

  it('boots, and the login cannot SET to the public role it was never given', async () => {
    const pool = new Pool({ connectionString: urlFor(DATABASE, LOGIN) });
    try {
      await expect(new MigrationRunnerService(pool).onModuleInit()).resolves.toBeUndefined();

      const applied = await pool.query(`SELECT name FROM query_schema_migrations WHERE name LIKE '025-%'`);
      expect(applied.rows).toHaveLength(1);

      const membership = await pool.query(`SELECT pg_has_role(current_user, $1, 'SET') AS can_set`, [PUBLIC_READ_ROLE]);
      expect(membership.rows[0].can_set).toBe(false);
      await expect(pool.query(`SET ROLE ${PUBLIC_READ_ROLE}`)).rejects.toThrow(/permission denied/);
    } finally {
      await pool.end();
    }
  });
});

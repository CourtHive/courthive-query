/**
 * Postgres schema migration runner for courthive-query.
 *
 * On module init, reads `src/storage/migrations/*.sql`, compares against a
 * tracking table, and applies pending migrations in filename order — each in its
 * own transaction. If any fails, the service does NOT start (fail loud, never run
 * against a half-migrated schema). Idempotent DDL (`CREATE ... IF NOT EXISTS`).
 *
 * ⚠ SHARED-DB ISOLATION: courthive-query and
 * CFS both run a migration runner against the SAME `courthive` DB. This runner
 * uses a DISTINCT tracking table (`query_schema_migrations`) and a DISTINCT
 * advisory lock so the two never collide on `schema_migrations` or race DDL.
 * courthive-query owns the read-model tables; CFS owns its own + the projection
 * outbox. One writer per table.
 */
import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { readdir, readFile } from 'fs/promises';
import { join } from 'path';
import { Pool } from 'pg';

import { PG_POOL } from './postgres.config';

// Resolve the .sql dir relative to THIS compiled file, not process.cwd(): in dev
// __dirname is src/storage (the .sql live beside it); in prod it is build/storage,
// where nest-cli copies storage/migrations/**/*.sql (see nest-cli.json assets). A
// cwd-based path only worked when launched from the repo root and silently applied
// NO migrations in a deployed release (cwd = release dir, which has no src/).
const MIGRATIONS_DIR = join(__dirname, 'migrations');

// Distinct from CFS's 728041 — a separate advisory-lock keyspace on the shared DB.
const MIGRATION_ADVISORY_LOCK_KEY = 728051;
const TRACKING_TABLE = 'query_schema_migrations';

@Injectable()
export class MigrationRunnerService implements OnModuleInit {
  private readonly logger = new Logger(MigrationRunnerService.name);

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async onModuleInit() {
    await this.ensureTrackingTable();
    await this.withAdvisoryLock(async () => {
      const applied = await this.getAppliedMigrations();
      const pending = await this.getPendingMigrations(applied);
      if (pending.length === 0) {
        this.logger.log('All migrations up to date');
        return;
      }
      this.logger.log(`Applying ${pending.length} pending migration(s)...`);
      for (const migration of pending) {
        await this.applyMigration(migration);
      }
      this.logger.log('All migrations applied successfully');
    });
  }

  private async withAdvisoryLock(fn: () => Promise<void>): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
      await fn();
    } finally {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
      } finally {
        client.release();
      }
    }
  }

  private async ensureTrackingTable(): Promise<void> {
    await this.pool.query(
      `CREATE TABLE IF NOT EXISTS ${TRACKING_TABLE} (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT NOW())`,
    );
  }

  private async getAppliedMigrations(): Promise<Set<string>> {
    const result = await this.pool.query(`SELECT name FROM ${TRACKING_TABLE} ORDER BY name`);
    return new Set(result.rows.map((row) => row.name));
  }

  private async getPendingMigrations(applied: Set<string>): Promise<{ name: string; path: string }[]> {
    let files: string[];
    try {
      files = await readdir(MIGRATIONS_DIR);
    } catch {
      this.logger.warn(`Migrations directory not found: ${MIGRATIONS_DIR}`);
      return [];
    }
    return files
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .filter((f) => !applied.has(f))
      .map((f) => ({ name: f, path: join(MIGRATIONS_DIR, f) }));
  }

  private async applyMigration(migration: { name: string; path: string }): Promise<void> {
    const sql = await readFile(migration.path, 'utf-8');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query(`INSERT INTO ${TRACKING_TABLE} (name) VALUES ($1) ON CONFLICT DO NOTHING`, [migration.name]);
      await client.query('COMMIT');
      this.logger.log(`Applied: ${migration.name}`);
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => undefined);
      this.logger.error(`Migration failed: ${migration.name}`, err.stack || err.message);
      throw new Error(`Migration ${migration.name} failed — service cannot start. Fix the migration and restart.`, {
        cause: err,
      });
    } finally {
      client.release();
    }
  }
}

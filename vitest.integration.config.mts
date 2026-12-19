/**
 * `pnpm test:integration` — the specs that talk to a REAL Postgres.
 *
 * `courthive-query` had no database in CI while
 * carrying two specs that DID drive one, behind `PROJECTION_CONSUMER_VERIFY=true`
 * and skipped on every run: 16 tests' worth of evidence nobody collected. They
 * now live in `src/tests/integration/` and run here, always, against a scratch
 * database per spec (`src/tests/integration/harness.ts`).
 *
 * Run locally with a cluster you do not mind writing to:
 *   TEST_DATABASE_URL=postgres://<user>@<host>:<port>/postgres pnpm test:integration
 */
import { defineConfig, mergeConfig } from 'vitest/config';

import base from './vitest.config.mts';

const config = mergeConfig(
  base,
  defineConfig({
    test: {
      // Each spec owns its scratch database, so files do not contend for rows —
      // but they each run the full 19-migration chain against one server, and
      // the base project is serial already.
      fileParallelism: false,
      // The default cannot cover creating a database and migrating it.
      testTimeout: 60000,
      hookTimeout: 60000,
    },
  }),
);

// Assigned AFTER the merge, deliberately: mergeConfig CONCATENATES arrays rather
// than replacing them, so passing these through `defineConfig` above would
// produce include = [unit, integration] and an exclude carrying the base's
// integration exclusion — i.e. it would run the unit suite and exclude every
// integration file, the exact inverse of this project. Falsified by reading the
// collected file count: it must report the integration specs, not the unit
// suite's.
config.test.include = ['src/**/*.integration.spec.ts'];
config.test.exclude = ['**/node_modules/**', '**/build/**', '**/dist/**', '**/.claude/**'];

export default config;

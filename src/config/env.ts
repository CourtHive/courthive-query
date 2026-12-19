// Typed environment loader for courthive-query.
//
// The read-model / query service connects to the SHARED `courthive` DB via the
// same PG_* vars competition-factory-server + courthive-hiveid use. It OWNS the
// read-model tables there; CFS writes the projection outbox this service consumes.

import 'dotenv/config';

export interface AppEnv {
  port: number;
  nodeEnv: 'development' | 'production' | 'test';
  pgDatabase: string;
}

export function loadEnv(): AppEnv {
  const nodeEnv = (process.env.NODE_ENV ?? 'development') as AppEnv['nodeEnv'];
  const port = Number(process.env.PORT ?? 3150);
  const pgDatabase = process.env.PG_DATABASE ?? 'courthive';

  if (!Number.isFinite(port) || port <= 0) {
    throw new Error(`courthive-query: invalid PORT '${process.env.PORT}'`);
  }

  return { port, nodeEnv, pgDatabase };
}

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

/**
 * `PUBLIC_VIEWS_ENABLED` — serves the query-native public views (today: the draw bracket).
 *
 * DEFAULT OFF, and fail-closed: only an explicit truthy value enables it; unset, empty, or a typo
 * serves nothing. The views side-load `participant_name`, which the projection stores RAW — no
 * participant privacy policy runs at projection time yet. Until one does, these views must not be on
 * by accident.
 *
 * Read per call rather than captured at boot, so the flag is testable without re-importing modules.
 */
export function publicViewsEnabled(): boolean {
  return TRUTHY.has((process.env.PUBLIC_VIEWS_ENABLED ?? '').trim().toLowerCase());
}

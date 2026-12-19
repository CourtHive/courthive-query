// Types for the durable per-matchUp point-by-point history SOURCE store.

/**
 * One point. Structurally the factory `Point`
 * (competition-factory `src/types/scoring/types.ts` — the CODES scoring
 * schema). courthive-query has NO factory dependency, so this is a
 * local structural mirror, kept permissive (`[key: string]: unknown`) so any
 * `Point` decoration rides along without a schema change. The canonical fields:
 *
 *   • `winningSide` (1|2)          — TODS side number of the point winner
 *   • `serverSideNumber` (1|2)     — side that served (sufficient for singles)
 *   • `serverParticipantId`        — specific serving participant (doubles rotation)
 *
 * Validation of the shape is the ingest endpoint's job; the store is agnostic.
 */
export interface MatchUpPoint {
  pointNumber?: number;
  winningSide?: 1 | 2;
  serverSideNumber?: 1 | 2;
  serverParticipantId?: string;
  timestamp?: string;
  score?: string;
  [key: string]: unknown;
}

/** Provenance of a stored history — official scoring, or a promoted crowd session. */
export type PointHistoryProvenance = 'official' | 'crowd-promoted';

/** A stored row, mapped to camelCase. */
export interface MatchUpPointHistoryDocument {
  matchUpId: string;
  parentMatchUpId: string | null;
  tournamentId: string;
  eventId: string | null;
  drawId: string | null;
  matchUpFormat: string | null;
  provenance: PointHistoryProvenance;
  version: number;
  points: MatchUpPoint[];
  /**
   * Sport-agnostic runtime envelope — the client-owned snapshot needed to resume
   * a matchUp on a fresh device: engine state, clock remainders, timeouts,
   * competition profile, and any format-specific runtime (bolt state is
   * one case; other timed formats shape their own). courthive-query stores it
   * opaquely — it's the client/factory that interprets it. Distinct from the
   * relay-fed `points` stream (points are the queryable log; this is the resume
   * blob). Written via `saveRuntimeState`, never touched by the point append.
   */
  runtimeState: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

/** Identity fields carried on any write (used to populate a freshly-created row). */
export interface PointHistoryIdentity {
  matchUpId: string;
  tournamentId: string;
  parentMatchUpId?: string | null;
  eventId?: string | null;
  drawId?: string | null;
  matchUpFormat?: string | null;
}

/** Per-point append (ingest path). */
export interface AppendPointInput extends PointHistoryIdentity {
  point: MatchUpPoint;
}

/** Full replace — crowd-promote materialize / backfill / relay correction. */
export interface ReplaceHistoryInput extends PointHistoryIdentity {
  points: MatchUpPoint[];
  provenance?: PointHistoryProvenance;
  /** Omit to keep the stored envelope; `null` clears it. */
  runtimeState?: Record<string, unknown> | null;
  /** Optimistic guard: reject if the stored version differs. Omit to force-replace. */
  expectedVersion?: number;
}

/**
 * Save/update the sport-agnostic runtime envelope for a matchUp (client save).
 * Touches `runtime_state` (+ identity) only — never the relay-fed `points` stream.
 */
export interface SaveRuntimeStateInput extends PointHistoryIdentity {
  runtimeState: Record<string, unknown>;
  /** Optimistic guard: reject if the stored version differs. Omit to force-save. */
  expectedVersion?: number;
}

/** Sentinel returned on an optimistic-version mismatch. */
export const VERSION_CONFLICT = 'VERSION_CONFLICT' as const;

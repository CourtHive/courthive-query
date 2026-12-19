// PointHistoryStorage — data access for the durable per-matchUp point-by-point
// SOURCE table `match_up_point_history` (migration 004). Written by the
// score-relay (per-point ingest) and by crowd-promotion. This is a
// SOURCE store, NOT a `query_*` projection — the projection consumer never
// touches it (absent from tableMeta.ts) and rebuild/prune never sweep it.

import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';

import { PG_POOL } from '../../storage/postgres.config';
import {
  AppendPointInput,
  MatchUpPointHistoryDocument,
  ReplaceHistoryInput,
  SaveRuntimeStateInput,
  VERSION_CONFLICT,
} from './types';

interface Row {
  match_up_id: string;
  parent_match_up_id: string | null;
  tournament_id: string;
  event_id: string | null;
  draw_id: string | null;
  match_up_format: string | null;
  provenance: MatchUpPointHistoryDocument['provenance'];
  version: number;
  points: MatchUpPointHistoryDocument['points'];
  runtime_state: Record<string, unknown> | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const asIso = (v: Date | string): string => (v instanceof Date ? v.toISOString() : String(v));

function mapRow(row: Row): MatchUpPointHistoryDocument {
  return {
    matchUpId: row.match_up_id,
    parentMatchUpId: row.parent_match_up_id,
    tournamentId: row.tournament_id,
    eventId: row.event_id,
    drawId: row.draw_id,
    matchUpFormat: row.match_up_format,
    provenance: row.provenance,
    version: Number(row.version),
    points: row.points ?? [],
    runtimeState: row.runtime_state,
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

@Injectable()
export class PointHistoryStorage {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /**
   * Append one point (ingest). Creates the row on first point, then appends to
   * `points[]` and bumps `version`. Identity columns are filled on create and
   * back-filled with COALESCE if they were unknown at first write. Returns the new
   * version and running point count.
   */
  async appendPoint(input: AppendPointInput): Promise<{ version: number; pointCount: number }> {
    const pointJson = JSON.stringify(input.point);
    // Monotonic idempotency ($8): scoring produces strictly increasing
    // pointNumbers, so on an existing row we append only when the incoming
    // pointNumber is greater than the last stored one — dropping re-broadcasts
    // and reload/handoff re-sends. Points without a pointNumber ($8 NULL) are
    // always appended (no dedup possible). The producer also dedups per session.
    const pointNumber = typeof input.point?.pointNumber === 'number' ? input.point.pointNumber : null;
    const isDuplicate = `$8::int IS NOT NULL AND COALESCE(NULLIF(match_up_point_history.points -> -1 ->> 'pointNumber','')::int, 0) >= $8::int`;
    const result = await this.pool.query(
      `INSERT INTO match_up_point_history
         (match_up_id, parent_match_up_id, tournament_id, event_id, draw_id, match_up_format, provenance, version, points)
       VALUES ($1, $2, $3, $4, $5, $6, 'official', 1, jsonb_build_array($7::jsonb))
       ON CONFLICT (match_up_id) DO UPDATE SET
         points             = CASE WHEN ${isDuplicate}
                                THEN match_up_point_history.points
                                ELSE match_up_point_history.points || $7::jsonb END,
         version            = CASE WHEN ${isDuplicate}
                                THEN match_up_point_history.version
                                ELSE match_up_point_history.version + 1 END,
         parent_match_up_id = COALESCE(match_up_point_history.parent_match_up_id, EXCLUDED.parent_match_up_id),
         event_id           = COALESCE(match_up_point_history.event_id, EXCLUDED.event_id),
         draw_id            = COALESCE(match_up_point_history.draw_id, EXCLUDED.draw_id),
         match_up_format    = COALESCE(EXCLUDED.match_up_format, match_up_point_history.match_up_format),
         updated_at         = now()
       RETURNING version, jsonb_array_length(points) AS point_count`,
      [
        input.matchUpId,
        input.parentMatchUpId ?? null,
        input.tournamentId,
        input.eventId ?? null,
        input.drawId ?? null,
        input.matchUpFormat ?? null,
        pointJson,
        pointNumber,
      ],
    );
    const row = result.rows[0];
    return { version: Number(row.version), pointCount: Number(row.point_count) };
  }

  /**
   * Full replace of the history (crowd-promote materialize / backfill, and
   * the relay's correction route). With `expectedVersion`, rejects on mismatch
   * (optimistic concurrency) by returning `{ error: VERSION_CONFLICT }`;
   * otherwise force-replaces. The runtime envelope is the scorer client's (PUT
   * /state): an absent `runtimeState` keeps it, `null` clears it.
   */
  async replaceHistory(
    input: ReplaceHistoryInput,
  ): Promise<{ version: number } | { error: typeof VERSION_CONFLICT }> {
    const pointsJson = JSON.stringify(input.points ?? []);
    const stateJson = input.runtimeState == null ? null : JSON.stringify(input.runtimeState);
    const replacesState = input.runtimeState !== undefined;
    const provenance = input.provenance ?? 'official';
    const expected = input.expectedVersion ?? null;

    const result = await this.pool.query(
      `INSERT INTO match_up_point_history
         (match_up_id, parent_match_up_id, tournament_id, event_id, draw_id, match_up_format, provenance, version, points, runtime_state)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8::jsonb, $9::jsonb)
       ON CONFLICT (match_up_id) DO UPDATE SET
         points             = EXCLUDED.points,
         runtime_state      = CASE WHEN $11::boolean
                                THEN EXCLUDED.runtime_state
                                ELSE match_up_point_history.runtime_state END,
         provenance         = EXCLUDED.provenance,
         parent_match_up_id = COALESCE(EXCLUDED.parent_match_up_id, match_up_point_history.parent_match_up_id),
         event_id           = COALESCE(EXCLUDED.event_id, match_up_point_history.event_id),
         draw_id            = COALESCE(EXCLUDED.draw_id, match_up_point_history.draw_id),
         match_up_format    = COALESCE(EXCLUDED.match_up_format, match_up_point_history.match_up_format),
         version            = match_up_point_history.version + 1,
         updated_at         = now()
       WHERE $10::int IS NULL OR match_up_point_history.version = $10::int
       RETURNING version`,
      [
        input.matchUpId,
        input.parentMatchUpId ?? null,
        input.tournamentId,
        input.eventId ?? null,
        input.drawId ?? null,
        input.matchUpFormat ?? null,
        provenance,
        pointsJson,
        stateJson,
        expected,
        replacesState,
      ],
    );

    // Empty result with an expectedVersion means the ON CONFLICT WHERE guard
    // filtered the update out — the stored version differs.
    if (result.rows.length === 0) return { error: VERSION_CONFLICT };
    return { version: Number(result.rows[0].version) };
  }

  /**
   * Save/update the sport-agnostic runtime envelope (client save). Touches
   * `runtime_state` (+ identity) only — never the relay-fed `points` stream, so a
   * client snapshot and the point log stay independent. Creates the row (with
   * empty points) if absent. Optimistic `expectedVersion` → VERSION_CONFLICT.
   */
  async saveRuntimeState(
    input: SaveRuntimeStateInput,
  ): Promise<{ version: number } | { error: typeof VERSION_CONFLICT }> {
    const stateJson = JSON.stringify(input.runtimeState ?? {});
    const expected = input.expectedVersion ?? null;

    const result = await this.pool.query(
      `INSERT INTO match_up_point_history
         (match_up_id, parent_match_up_id, tournament_id, event_id, draw_id, match_up_format, provenance, version, runtime_state)
       VALUES ($1, $2, $3, $4, $5, $6, 'official', 1, $7::jsonb)
       ON CONFLICT (match_up_id) DO UPDATE SET
         runtime_state      = EXCLUDED.runtime_state,
         parent_match_up_id = COALESCE(EXCLUDED.parent_match_up_id, match_up_point_history.parent_match_up_id),
         event_id           = COALESCE(EXCLUDED.event_id, match_up_point_history.event_id),
         draw_id            = COALESCE(EXCLUDED.draw_id, match_up_point_history.draw_id),
         match_up_format    = COALESCE(EXCLUDED.match_up_format, match_up_point_history.match_up_format),
         version            = match_up_point_history.version + 1,
         updated_at         = now()
       WHERE $8::int IS NULL OR match_up_point_history.version = $8::int
       RETURNING version`,
      [
        input.matchUpId,
        input.parentMatchUpId ?? null,
        input.tournamentId,
        input.eventId ?? null,
        input.drawId ?? null,
        input.matchUpFormat ?? null,
        stateJson,
        expected,
      ],
    );

    if (result.rows.length === 0) return { error: VERSION_CONFLICT };
    return { version: Number(result.rows[0].version) };
  }

  async getByMatchUpId(matchUpId: string): Promise<MatchUpPointHistoryDocument | null> {
    const result = await this.pool.query(
      `SELECT * FROM match_up_point_history WHERE match_up_id = $1`,
      [matchUpId],
    );
    return result.rows.length ? mapRow(result.rows[0] as Row) : null;
  }

  async listByTournamentId(tournamentId: string): Promise<MatchUpPointHistoryDocument[]> {
    const result = await this.pool.query(
      `SELECT * FROM match_up_point_history WHERE tournament_id = $1 ORDER BY updated_at DESC`,
      [tournamentId],
    );
    return result.rows.map((r) => mapRow(r as Row));
  }

  async remove(matchUpId: string): Promise<{ removed: boolean }> {
    const result = await this.pool.query(
      `DELETE FROM match_up_point_history WHERE match_up_id = $1`,
      [matchUpId],
    );
    return { removed: (result.rowCount ?? 0) > 0 };
  }
}

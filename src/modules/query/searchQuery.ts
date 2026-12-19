/**
 * The tournament SEARCH query — built here as a pure function so the predicates, the paging clamp and
 * the ORDER BY can be tested without a database, and executed by `QueryService.searchTournaments`.
 *
 * Two properties this file exists to guarantee, both learned the hard way:
 *
 * 1. **Paging is bounded and never unbounded.** An unbounded calendar read returned 49,912 tournaments
 *    to a browser on 2026-09-15. A bad `limit` clamps to the default, never to "everything".
 * 2. **The ORDER BY ends in a UNIQUE column.** `start_date` is neither unique nor NOT NULL, and without
 *    a unique final sort key LIMIT/OFFSET repeats a row on one page and skips it on the next — found the
 *    hard way in CFS migration 047.
 */

import { tournamentPubliclyVisible } from './publicVisibility';

export const SEARCH_DEFAULT_LIMIT = 25;
export const SEARCH_MAX_LIMIT = 100;

export interface TournamentSearchParams {
  /** substring of tournament_name, matched case-insensitively (trigram-indexed; migration 023) */
  q?: string;
  providerId?: string;
  /** ISO calendar days — compared against start_date, which is a DATE */
  startAfter?: string;
  startBefore?: string;
  /** "still open for entries as of this instant" — entries_close is a timestamptz */
  entriesCloseAfter?: string;
  tournamentLevel?: string;
  levelSystem?: string;
  levelValue?: string;
  /** array facets: a row matches when it carries ANY of the requested values */
  genders?: string[];
  ageCodes?: string[];
  categoryTypes?: string[];
  /** a cancelled tournament is struck through rather than dropped, so it is included unless excluded */
  excludeCancelled?: boolean;
  limit?: number;
  offset?: number;
}

export interface BuiltSearchQuery {
  text: string;
  values: any[];
  limit: number;
  offset: number;
}

/** Clamp to [1, SEARCH_MAX_LIMIT]; anything unusable becomes the default rather than "no limit". */
export function clampLimit(limit: unknown): number {
  const value = Number(limit);
  if (!Number.isFinite(value) || value < 1) return SEARCH_DEFAULT_LIMIT;
  return Math.min(Math.floor(value), SEARCH_MAX_LIMIT);
}

export function clampOffset(offset: unknown): number {
  const value = Number(offset);
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

const SELECTED_COLUMNS = `
    t.tournament_id,
    t.tournament_name,
    d.provider_id,
    d.start_date::text AS start_date,
    d.end_date::text   AS end_date,
    d.venue_name,
    d.city,
    d.state,
    d.country_code,
    d.latitude,
    d.longitude,
    d.tournament_level,
    d.level_system,
    d.level_value,
    d.recognition,
    d.ranking_eligible,
    d.entries_open,
    d.entries_close,
    d.fee_min,
    d.fee_max,
    d.fee_currency,
    d.fee_unit,
    d.event_count,
    d.category_types,
    d.genders,
    d.age_codes,
    d.rating_types,
    d.cancelled_at,
    count(*) OVER () AS total_count`;

/**
 * `start_date` / `end_date` are DATE columns and are cast to text in the SELECT above, deliberately:
 * node-postgres maps DATE to a JS Date at LOCAL midnight, and `toISOString()` on that reports the
 * PREVIOUS day for any process east of UTC. A calendar day is not an instant.
 */
export function buildTournamentSearchQuery(params: TournamentSearchParams): BuiltSearchQuery {
  const values: any[] = [];
  const where: string[] = [];
  const add = (value: any): string => {
    values.push(value);
    return `$${values.length}`;
  };

  // The publish gate. STRICT: only `true` passes, so a NULL or absent flag withholds. Since factory
  // 7.0.0 this is the factory's full roll-up — a published event draw, the order of play, the
  // participant list, or the tournament's information (the registration phase).
  //
  // Since 7.1.0 it also carries the read-time half: a tournament whose information publish is
  // embargoed, and whose information is the ONLY reason it is published, is withheld until the
  // embargo lifts. `visible_from IS NULL` means "now" and is the case for almost every row.
  where.push(tournamentPubliclyVisible('t'));

  if (params.q) where.push(`t.tournament_name ILIKE ${add(`%${params.q}%`)}`);
  if (params.providerId) where.push(`d.provider_id = ${add(params.providerId)}`);
  if (params.startAfter) where.push(`d.start_date >= ${add(params.startAfter)}::date`);
  if (params.startBefore) where.push(`d.start_date <= ${add(params.startBefore)}::date`);
  if (params.entriesCloseAfter) where.push(`d.entries_close > ${add(params.entriesCloseAfter)}::timestamptz`);
  if (params.tournamentLevel) where.push(`d.tournament_level = ${add(params.tournamentLevel)}`);
  if (params.levelSystem) where.push(`d.level_system = ${add(params.levelSystem)}`);
  if (params.levelValue) where.push(`d.level_value = ${add(params.levelValue)}`);

  // Postgres arrays, queried natively with && (overlap) — no shredding into child tables.
  if (params.genders?.length) where.push(`d.genders && ${add(params.genders)}::text[]`);
  if (params.ageCodes?.length) where.push(`d.age_codes && ${add(params.ageCodes)}::text[]`);
  if (params.categoryTypes?.length) where.push(`d.category_types && ${add(params.categoryTypes)}::text[]`);
  if (params.excludeCancelled) where.push('d.cancelled_at IS NULL');

  const limit = clampLimit(params.limit);
  const offset = clampOffset(params.offset);

  const text = `SELECT ${SELECTED_COLUMNS}
     FROM query_tournament_discovery d
     JOIN query_tournaments t ON t.tournament_id = d.tournament_id
    WHERE ${where.join('\n      AND ')}
    ORDER BY d.start_date DESC NULLS LAST, t.tournament_id
    LIMIT ${add(limit)} OFFSET ${add(offset)}`;

  return { text, values, limit, offset };
}

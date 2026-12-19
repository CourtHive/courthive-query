import { matchUpPubliclyVisible, SET_PUBLIC_READ_ROLE, tournamentPubliclyVisible } from './publicVisibility';
import { BRACKET_SQL, buildBracketView, competitorParticipantIds } from './bracketQuery';
import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';

import { buildTournamentSearchQuery, type TournamentSearchParams } from './searchQuery';
import { PG_POOL } from '../../storage/postgres.config';
import type { BracketView } from '../../contract';

export interface ParticipationRow {
  tournamentId: string;
  tournamentName: string;
  startDate: string | null;
  endDate: string | null;
  participantId: string;
  participantName: string;
  eventCount: number;
}

export interface TeamDualRow {
  tournamentId: string;
  tournamentName: string;
  startDate: string | null;
  endDate: string | null;
  providerId: string | null;
  teamName: string;
}

export interface ProgramRow {
  teamId: string;
  teamName: string;
  dualCount: number;
}

export interface MatchRow {
  tournamentId: string;
  tournamentName: string;
  startDate: string | null;
  matchUpId: string;
  eventType: string | null;
  roundName: string | null;
  matchUpStatus: string | null;
  winningSide: number | null;
  scoreString: string | null;
  sideNumber: number;
}

export interface TournamentSearchRow {
  tournamentId: string;
  tournamentName: string;
  providerId: string | null;
  startDate: string | null;
  endDate: string | null;
  venueName: string | null;
  city: string | null;
  state: string | null;
  countryCode: string | null;
  latitude: number | null;
  longitude: number | null;
  tournamentLevel: string | null;
  levelSystem: string | null;
  levelValue: string | null;
  recognition: string | null;
  rankingEligible: boolean | null;
  entriesOpen: string | null;
  entriesClose: string | null;
  feeMin: string | null;
  feeMax: string | null;
  feeCurrency: string | null;
  feeUnit: string | null;
  eventCount: number;
  categoryTypes: string[];
  genders: string[];
  ageCodes: string[];
  ratingTypes: string[];
  cancelledAt: string | null;
}

export interface TournamentSearchResult {
  tournaments: TournamentSearchRow[];
  paging: { total: number; returned: number; limit: number; offset: number; hasMore: boolean };
}

/**
 * The outcome of a bracket read. `not-found` covers an unknown tournament or draw, one that is not
 * publicly visible, and a draw with no publicly visible matchUp — deliberately indistinguishable, so
 * the response never confirms that something unpublished exists. `not-completed` is reported only
 * for a tournament that IS publicly visible, so it discloses nothing the public cannot already see.
 */
export type DrawBracketResult =
  { status: 'ok'; view: BracketView } | { status: 'not-found' } | { status: 'not-completed' };

export { matchUpPubliclyVisible, tournamentPubliclyVisible } from './publicVisibility';

/**
 * The CQRS read-side query API — pure SQL over the `query_*` read tables (never
 * deserializes a CODES/TODS record). Every method is person-scoped and bounded
 * by an indexed `person_id` predicate (no unbounded cross-tournament scan). Physical tables are `query_`-prefixed (they share the
 * `courthive` DB with CFS's own `public.tournaments` record storage).
 */
@Injectable()
export class QueryService {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  // The directory query is a full GROUP BY over all competitor rows (~seconds at scale) and the
  // result changes only as new duals are projected. A short in-memory TTL keeps the browse page
  // snappy without a materialized view; single PM2 instance, so one cache is authoritative.
  private static readonly PROGRAMS_TTL_MS = 120_000;
  private programsCache: { at: number; rows: ProgramRow[] } | null = null;

  /**
   * Resolve a HiveID userId → canonical personId via the shared `users` table
   * (single indexed lookup — NOT a scan). Used when the token doesn't already
   * carry personId.
   */
  async resolvePersonId(userId: string): Promise<string | null> {
    const res = await this.pool.query('SELECT person_id FROM users WHERE user_id = $1 LIMIT 1', [userId]);
    return res.rows.length ? (res.rows[0].person_id ?? null) : null;
  }

  /**
   * A person's tournament participation — entries ∪ matchUps (a person can be
   * entered without yet having a matchUp: alternates, un-drawn RR, first-round
   * BYE). Drop-in for CFS's former `getMyParticipations` ParticipationRow shape;
   * eventCount = distinct events entered; participantName from a competitor row.
   */
  async getParticipations(personId: string): Promise<ParticipationRow[]> {
    const res = await this.pool.query(
      `WITH participation AS (
         SELECT e.tournament_id, e.participant_id
           FROM query_entries e WHERE e.person_id = $1
         UNION
         SELECT m.tournament_id, mc.individual_participant_id
           FROM query_match_up_competitors mc
           JOIN query_match_ups m ON m.tournament_id = mc.tournament_id AND m.match_up_id = mc.match_up_id
          WHERE mc.person_id = $1
       )
       SELECT t.tournament_id, t.tournament_name, t.start_date, t.end_date,
              p.participant_id,
              (SELECT mc.participant_name FROM query_match_up_competitors mc
                 WHERE mc.individual_participant_id = p.participant_id AND mc.person_id = $1 LIMIT 1) AS participant_name,
              (SELECT count(DISTINCT e.event_id) FROM query_entries e
                 WHERE e.tournament_id = p.tournament_id AND e.participant_id = p.participant_id) AS event_count
         FROM participation p
         JOIN query_tournaments t ON t.tournament_id = p.tournament_id
        ORDER BY t.start_date DESC NULLS LAST, t.tournament_name`,
      [personId],
    );
    return res.rows.map((r) => ({
      tournamentId: r.tournament_id,
      tournamentName: r.tournament_name ?? '',
      startDate: r.start_date ? toDate(r.start_date) : null,
      endDate: r.end_date ? toDate(r.end_date) : null,
      participantId: r.participant_id,
      participantName: r.participant_name ?? '',
      eventCount: Number(r.event_count ?? 0),
    }));
  }

  /**
   * A TEAM's PUBLISHED participations — the read-side of a public program page (a college program's season).
   * Bounded by indexed `team_id` predicates (query_muc_team_idx, query_entries_team_idx — no unbounded
   * scan) and gated for an UNAUTHENTICATED view. One row per tournament, **regardless of which provider owns
   * the record** — this is how an away dual (owned by the host) surfaces on the visiting team's page.
   *
   * TWO LEGS, because a team has two id spaces (migration 019):
   *
   * 1. **Competitors**, keyed on `query_match_up_competitors.team_id` = `participant.teamId ?? participantId`,
   *    which falls back to a TOURNAMENT-LOCAL id. Gated per matchUp, unchanged.
   * 2. **Entries**, keyed on `query_entries.team_id` = the id an organisation ISSUED. Added 2026-09-03.
   *
   * Without leg 2 the public route could only be reached by the local id, so asking with the id the issuing
   * body actually uses returned nothing while the operator route returned the full season. In today's data
   * almost every issued id happens to coincide with a competitor id, but that holds for a producer only until
   * it assigns tournament-local participantIds.
   *
   * PUBLICATION PREDICATE FOR LEG 2 — a product decision: *"an entry is public when its tournament is
   * public, for ingested data"*. Both disjuncts below implement that one rule:
   *
   *   - `t.published` is the literal flag — order-of-play OR participant list published (migration 011).
   *   - `EXISTS(publicly visible matchUp)` is the same intent for ingested records, which never perform the
   *     TMX operator publish actions that set the flag. In practice the flag is true for only a small
   *     fraction of tournaments, while nearly all ingested ones have publicly visible matchUps without it. On
   *     the flag alone this leg would be inert for the entire ingested corpus it exists to serve.
   *
   * Leg 2 is self-scoping to that corpus: it can only ever surface rows carrying an ISSUED team id, and an
   * operator's own tournaments carry none. It does widen one thing deliberately — a team that ENTERED a
   * tournament whose matchUps are public, but has not played, now appears. For a fixture list that is the
   * point; `query-verify.e2e.spec.ts` pins that nothing published still yields nothing.
   */
  async getTeamDuals(teamId: string): Promise<TeamDualRow[]> {
    const res = await this.pool.query(
      // team_name from TEAM-type (TIE) rows, not a plain max() over rubbers (which would surface an
      // individual/pair name); fall back to any name if a dual somehow lacks a TEAM competitor row.
      // The name lookup also matches on the entry's participant_id, because a tournament reached
      // through leg 2 carries its competitor rows under the LOCAL id — keying the name on $1 alone
      // would render those rows nameless.
      `WITH visible AS (
         SELECT m.tournament_id, NULL::text AS participant_id
           FROM query_match_up_competitors mc
           JOIN query_match_ups m ON m.tournament_id = mc.tournament_id AND m.match_up_id = mc.match_up_id
          WHERE mc.team_id = $1 AND ${matchUpPubliclyVisible('m')}
         UNION ALL
         SELECT e.tournament_id, e.participant_id
           FROM query_entries e
           JOIN query_tournaments pt ON pt.tournament_id = e.tournament_id
          WHERE e.team_id = $1
            AND ((${tournamentPubliclyVisible('pt')})
                 OR EXISTS (SELECT 1 FROM query_match_ups pm
                             WHERE pm.tournament_id = e.tournament_id AND ${matchUpPubliclyVisible('pm')}))
       ),
       scoped AS (
         SELECT tournament_id, max(participant_id) AS participant_id FROM visible GROUP BY tournament_id
       )
       SELECT t.tournament_id, t.tournament_name, t.start_date, t.end_date, t.provider_id,
              (SELECT coalesce(
                        max(mc.participant_name) FILTER (WHERE mc.participant_type = 'TEAM'),
                        max(mc.participant_name))
                 FROM query_match_up_competitors mc
                 JOIN query_match_ups m2 ON m2.tournament_id = mc.tournament_id AND m2.match_up_id = mc.match_up_id
                WHERE m2.tournament_id = s.tournament_id
                  AND (mc.team_id = $1 OR mc.side_participant_id = s.participant_id)) AS team_name
         FROM scoped s
         JOIN query_tournaments t ON t.tournament_id = s.tournament_id
        ORDER BY t.start_date DESC NULLS LAST, t.tournament_name`,
      [teamId],
    );
    return res.rows.map((r) => ({
      tournamentId: r.tournament_id,
      tournamentName: r.tournament_name ?? '',
      startDate: r.start_date ? toDate(r.start_date) : null,
      endDate: r.end_date ? toDate(r.end_date) : null,
      providerId: r.provider_id ?? null,
      teamName: r.team_name ?? '',
    }));
  }

  /**
   * A TEAM's FULL participation — every competition it took part in, published or not.
   *
   * The OPERATOR tier, and the counterpart to `getTeamDuals`, which is the public one. Three things
   * separate them and all three are deliberate:
   *
   * 1. **No publication predicate.** An operator inspecting a programme's season needs the fixtures
   *    that are not public yet; that is the entire reason the route exists. It is gated by
   *    `AdminRoleGuard` instead — the same predicate CFS's own `@Roles([ADMIN, SUPER_ADMIN])` uses.
   *    Never mount this without that guard.
   * 2. **Entries UNION competitors, not competitors alone.** A competitor row exists only once
   *    matchUps are projected, so a dual that has been ENTERED but not played — or whose matchUps
   *    have not been projected — is invisible to `getTeamDuals`. Entries exist on entry. This is the
   *    same union `getParticipations` uses for a person, for the same reason.
   * 3. **Entries are keyed on the ISSUED team id** (`query_entries.team_id`, migration 019), whereas
   *    competitors are keyed on `query_match_up_competitors.team_id`, which falls back to a
   *    tournament-local participantId. The two coincide wherever a producer sets participantId to
   *    the issued id and diverge otherwise, so this reads BOTH and lets the UNION dedupe — a team
   *    whose record states an issued id is found by the entries leg regardless.
   *
   * Bounded by two indexed predicates (`query_entries_team_idx`, `query_muc_team_idx`): no
   * unbounded cross-tournament scan.
   */
  async getTeamParticipations(teamId: string): Promise<TeamDualRow[]> {
    const res = await this.pool.query(
      `WITH participation AS (
         SELECT e.tournament_id FROM query_entries e WHERE e.team_id = $1
         UNION
         SELECT m.tournament_id
           FROM query_match_up_competitors mc
           JOIN query_match_ups m ON m.tournament_id = mc.tournament_id AND m.match_up_id = mc.match_up_id
          WHERE mc.team_id = $1
       )
       SELECT t.tournament_id, t.tournament_name, t.start_date, t.end_date, t.provider_id,
              (SELECT coalesce(
                        max(mc.participant_name) FILTER (WHERE mc.participant_type = 'TEAM'),
                        max(mc.participant_name))
                 FROM query_match_up_competitors mc
                 JOIN query_match_ups m2 ON m2.tournament_id = mc.tournament_id AND m2.match_up_id = mc.match_up_id
                WHERE m2.tournament_id = p.tournament_id AND mc.team_id = $1) AS team_name
         FROM participation p
         JOIN query_tournaments t ON t.tournament_id = p.tournament_id
        ORDER BY t.start_date DESC NULLS LAST, t.tournament_name`,
      [teamId],
    );
    return res.rows.map((r) => ({
      tournamentId: r.tournament_id,
      tournamentName: r.tournament_name ?? '',
      startDate: r.start_date ? toDate(r.start_date) : null,
      endDate: r.end_date ? toDate(r.end_date) : null,
      providerId: r.provider_id ?? null,
      // NULL when the team reached this tournament only through an entry — there is no competitor
      // row to take a name from yet, and inventing one from the entry would assert a name the read
      // model does not hold.
      teamName: r.team_name ?? '',
    }));
  }

  /**
   * The public program DIRECTORY — every TEAM that competed in at least one publicly-visible dual,
   * with its dual count, ordered by name. Powers the browse/search page that links into each
   * program's season. Gated by the same public-visibility predicate as getTeamDuals, so a team with
   * no published duals never appears. One row per team_id regardless of which provider owns the duals.
   *
   * ── KEYED ON THE COMPETITOR ID, DELIBERATELY (2026-09-03) ────────────────────────────────────
   *
   * `getTeamDuals` answers for BOTH id spaces (competitor and issued), but this directory lists only
   * the competitor key. So a programme is browsable under its tournament-local id, while its ISSUED id
   * resolves as a direct link without appearing as a row.
   *
   * **Do not "fix" this by unioning entries in here.** That is the obvious change and it is wrong: it
   * emits a second row per programme, one per id space, turning a 2,602-row directory into a
   * near-duplicate list. The measured state on 2026-09-03 is that this asymmetry costs nothing —
   * ZERO teams have a different count between this directory and their page.
   *
   * The intended path, in order: (1) leave it; (2) add `issuedTeamId` + `organisationId` as ADDITIVE fields so
   * consumers can adopt the canonical identity without new rows; (3) re-key on (issuer, issued id)
   * only once a second body issues ids — migration 019 is explicit that an issued id is unique only
   * within its issuer, and all of them today come from one, so a global re-key looks safe and is not.
   *
   * Known consequence of (1): a team that only ENTERED and never played has a page but no row here.
   * Step (2) does not fix that; step (3) does.
   */
  async getPrograms(): Promise<ProgramRow[]> {
    const now = Date.now();
    if (this.programsCache && now - this.programsCache.at < QueryService.PROGRAMS_TTL_MS) {
      return this.programsCache.rows;
    }
    // team_name comes ONLY from TEAM-type (TIE-level) rows — RUBBER rows carry individual/pair names,
    // so a plain max() would surface a player or doubles pair as the "team". HAVING a TEAM row also
    // keeps the directory to real programs: every dual has a TIE with two TEAM competitors, so a
    // stray pair/individual that picked up a team_id but never played a tie is excluded.
    const res = await this.pool.query(
      `SELECT mc.team_id,
              max(mc.participant_name) FILTER (WHERE mc.participant_type = 'TEAM') AS team_name,
              count(DISTINCT m.tournament_id) AS dual_count
         FROM query_match_up_competitors mc
         JOIN query_match_ups m ON m.tournament_id = mc.tournament_id AND m.match_up_id = mc.match_up_id
        WHERE mc.team_id IS NOT NULL AND ${matchUpPubliclyVisible('m')}
        GROUP BY mc.team_id
       HAVING count(*) FILTER (WHERE mc.participant_type = 'TEAM') > 0
        ORDER BY team_name`,
    );
    const rows = res.rows.map((r) => ({
      teamId: r.team_id,
      teamName: r.team_name ?? '',
      dualCount: Number(r.dual_count) || 0,
    }));
    this.programsCache = { at: now, rows };
    return rows;
  }

  /**
   * PUBLIC tournament search over the discovery projection.
   *
   * Published-only, paged with a hard ceiling, and ordered with a UNIQUE final key so paging cannot
   * repeat or skip a row. The predicates and the clamp live in `searchQuery.ts`; this runs them and
   * shapes the rows.
   *
   * `total` comes from a window count in the same statement rather than a second query, so the count
   * and the page can never disagree about which rows matched.
   *
   * Registration state is NOT stored or returned: "open" / "closing soon" is a function of NOW, and
   * `entriesOpen` / `entriesClose` are the facts a caller derives it from (migration 018's own rule).
   */
  async searchTournaments(params: TournamentSearchParams): Promise<TournamentSearchResult> {
    const { text, values, limit, offset } = buildTournamentSearchQuery(params);
    const res = await this.pool.query(text, values);

    const total = res.rows.length ? Number(res.rows[0].total_count) : 0;
    const tournaments = res.rows.map((r) => ({
      tournamentId: r.tournament_id,
      tournamentName: r.tournament_name ?? '',
      providerId: r.provider_id ?? null,
      startDate: r.start_date ?? null,
      endDate: r.end_date ?? null,
      venueName: r.venue_name ?? null,
      city: r.city ?? null,
      state: r.state ?? null,
      countryCode: r.country_code ?? null,
      latitude: r.latitude ?? null,
      longitude: r.longitude ?? null,
      tournamentLevel: r.tournament_level ?? null,
      levelSystem: r.level_system ?? null,
      levelValue: r.level_value ?? null,
      recognition: r.recognition ?? null,
      rankingEligible: r.ranking_eligible ?? null,
      entriesOpen: r.entries_open ?? null,
      entriesClose: r.entries_close ?? null,
      feeMin: r.fee_min ?? null,
      feeMax: r.fee_max ?? null,
      feeCurrency: r.fee_currency ?? null,
      feeUnit: r.fee_unit ?? null,
      eventCount: Number(r.event_count ?? 0),
      categoryTypes: r.category_types ?? [],
      genders: r.genders ?? [],
      ageCodes: r.age_codes ?? [],
      ratingTypes: r.rating_types ?? [],
      cancelledAt: r.cancelled_at ?? null,
    }));

    return {
      tournaments,
      paging: { total, returned: tournaments.length, limit, offset, hasMore: offset + tournaments.length < total },
    };
  }

  /**
   * The public draw BRACKET of a completed tournament (statements and shaping in `bracketQuery.ts`).
   *
   * Every statement runs in ONE `REPEATABLE READ, READ ONLY` transaction, so the rows and the
   * projection cursor come from a single database snapshot. Without that, the consumer could apply a
   * batch between two of these reads, and the view would pair a matchUp with competitors from a
   * different moment — and `projectionPosition` would describe neither.
   */
  async getDrawBracket(tournamentId: string, drawId: string): Promise<DrawBracketResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      // Every statement below runs as the public role: it can read only what migration 025 grants.
      await client.query(SET_PUBLIC_READ_ROLE);
      const params = [tournamentId, drawId];

      const tournament = await client.query(BRACKET_SQL.tournament, [tournamentId]);
      if (!tournament.rows.length) return { status: 'not-found' };

      const draw = await client.query(BRACKET_SQL.draw, params);
      if (!draw.rows.length) return { status: 'not-found' };

      const matchUps = await client.query(BRACKET_SQL.matchUps, params);
      if (!matchUps.rows.length) return { status: 'not-found' };

      // Checked after visibility on purpose: a 409 for a tournament or draw the public cannot see
      // would confirm that it exists.
      if (tournament.rows[0].completed !== true) return { status: 'not-completed' };

      const structures = await client.query(BRACKET_SQL.structures, params);
      const competitors = await client.query(BRACKET_SQL.competitors, params);
      const seeds = await client.query(BRACKET_SQL.seeds, params);
      const profiles = await client.query(BRACKET_SQL.profiles, [
        tournamentId,
        competitorParticipantIds(competitors.rows),
      ]);
      const cursor = await client.query(BRACKET_SQL.cursor);

      const view = buildBracketView({
        tournamentId,
        draw: draw.rows[0],
        projectionPosition: cursor.rows[0]?.last_seq ?? 0,
        structures: structures.rows,
        matchUps: matchUps.rows,
        competitors: competitors.rows,
        profiles: profiles.rows,
        seeds: seeds.rows,
      });
      return { status: 'ok', view };
    } finally {
      // Read-only: there is nothing to commit, and ROLLBACK also releases the snapshot on every
      // early return above.
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  }

  /** A person's match history (matchUps they competed in), newest first. */
  async getPersonMatches(personId: string): Promise<MatchRow[]> {
    const res = await this.pool.query(
      `SELECT t.tournament_id, t.tournament_name, t.start_date, m.match_up_id, m.event_type,
              m.round_name, m.match_up_status, m.winning_side, m.score_string, mc.side_number
         FROM query_match_up_competitors mc
         JOIN query_match_ups m ON m.tournament_id = mc.tournament_id AND m.match_up_id = mc.match_up_id
         JOIN query_tournaments t ON t.tournament_id = m.tournament_id
        WHERE mc.person_id = $1
        ORDER BY t.start_date DESC NULLS LAST, m.scheduled_date DESC NULLS LAST`,
      [personId],
    );
    return res.rows.map((r) => ({
      tournamentId: r.tournament_id,
      tournamentName: r.tournament_name ?? '',
      startDate: r.start_date ? toDate(r.start_date) : null,
      matchUpId: r.match_up_id,
      eventType: r.event_type ?? null,
      roundName: r.round_name ?? null,
      matchUpStatus: r.match_up_status ?? null,
      winningSide: r.winning_side ?? null,
      scoreString: r.score_string ?? null,
      sideNumber: r.side_number,
    }));
  }
}

// pg returns DATE columns as JS Date (at local midnight); take the calendar-day
// portion without a timezone shift.
function toDate(value: any): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

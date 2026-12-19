/**
 * The public draw BRACKET — the SQL that reads one
 * draw out of the read model, and the pure function that shapes those rows into a `BracketView`.
 *
 * Split the same way as `searchQuery.ts`: the statements are constants so a test can assert what
 * gates them, and `buildBracketView` takes plain rows so every shaping rule is testable without a
 * database. `QueryService.getDrawBracket` runs the statements inside one snapshot and calls the
 * builder.
 *
 * GATING, and where each half lives:
 *
 * - The tournament must pass `tournamentPubliclyVisible`, and every matchUp `matchUpPubliclyVisible`.
 *   Both are the canonical clauses from `publicVisibility.ts`, composed into the SQL — never restated.
 * - There is no draw- or structure-level publish column. The factory projects a draw's publish state
 *   onto its matchUps (`published` under usePublishState), so "this draw is published" is "this draw
 *   has a publicly visible matchUp", and a structure is shown only when it has one. A draw with none is
 *   a 404, exactly as if it did not exist: an empty 200 would confirm an unpublished draw.
 * - Seeds and competitors are read only for visible matchUps (they join through the same predicate),
 *   so nothing about an unpublished structure reaches the builder.
 *
 * BOUNDED: every statement is keyed on one tournament_id, which every table indexes, and
 * narrowed to one draw. The matchUp read uses `query_match_ups_tournament_idx` and filters by draw;
 * a draw-scoped composite index was considered and not added, because the tournament bound already
 * caps the scan at one tournament's matchUps and a blocking CREATE INDEX on the largest shared table
 * is not free.
 */

import { matchUpPubliclyVisible, tournamentPubliclyVisible } from './publicVisibility';

// constants and types
import type {
  BracketMatchUp,
  BracketParticipant,
  BracketRound,
  BracketSide,
  BracketStructure,
  BracketView,
} from '../../contract';

const BYE = 'BYE';
const PAIR = 'PAIR';
const RUBBER = 'RUBBER';
const SIDE_NUMBERS = [1, 2];

/**
 * COMPLETED, for the purpose of serving a bracket without a live overlay: the tournament's end date is
 * at least one full day behind in EVERY timezone.
 *
 * `end_date` is a calendar day in the tournament's local time and the projection holds no timezone, so
 * "the end date has passed" in UTC is wrong by up to fourteen hours: a tournament in UTC-12 ending on
 * day D is still playing at D+1 11:00 UTC. Comparing against UTC today minus one closes that window for
 * any offset. A NULL end date is NOT completed — fail closed.
 *
 * Why the date and not "every published matchUp is terminal": a completed tournament routinely
 * leaves matchUps unplayed (a final abandoned to rain, a draw never finished), so a status test
 * would withhold finished tournaments forever. The gate exists for the OTHER risk — a snapshot of a
 * draw still being played is stale the moment it is served, and live views wait for the overlay
 * protocol. A late score correction after the end date is still served correctly, because the
 * view is read from the projection on every request.
 */
export function tournamentCompleted(alias = 't'): string {
  return `(${alias}.end_date IS NOT NULL AND ${alias}.end_date < (now() AT TIME ZONE 'UTC')::date - 1)`;
}

/**
 * The visible-matchUp predicate for one draw, shared by the matchUp and competitor reads so the two
 * can never disagree about which matchUps are in the view. RUBBER rows are excluded: a bracket of a
 * team event is drawn from its TIE matchUps, and rubbers are the lines inside a tie, not draw slots.
 * `$1` is tournament_id and `$2` draw_id.
 */
function visibleDrawMatchUps(alias: string): string {
  return `${alias}.tournament_id = $1
      AND ${alias}.draw_id = $2
      AND ${matchUpPubliclyVisible(alias)}
      AND (${alias}.match_up_level IS NULL OR ${alias}.match_up_level <> '${RUBBER}')`;
}

export const BRACKET_SQL = {
  /** `$1` tournament_id. No row: unknown or not publicly visible — the caller cannot tell which. */
  tournament: `SELECT t.tournament_id, ${tournamentCompleted('t')} AS completed
     FROM query_tournaments t
    WHERE t.tournament_id = $1 AND ${tournamentPubliclyVisible('t')}`,

  /** `$1` tournament_id, `$2` draw_id */
  draw: `SELECT d.draw_id, d.draw_name, d.draw_type
     FROM query_draws d
    WHERE d.tournament_id = $1 AND d.draw_id = $2`,

  /** `$1` tournament_id, `$2` draw_id */
  structures: `SELECT s.structure_id, s.structure_name, s.stage, s.stage_sequence, s.structure_type,
          s.structure_order, s.parent_structure_id
     FROM query_structures s
    WHERE s.tournament_id = $1 AND s.draw_id = $2`,

  /** `$1` tournament_id, `$2` draw_id */
  matchUps: `SELECT m.match_up_id, m.structure_id, m.round_number, m.round_position, m.round_name,
          m.match_up_status, m.winning_side, m.score_string, m.winner_match_up_id, m.loser_match_up_id
     FROM query_match_ups m
    WHERE ${visibleDrawMatchUps('m')}`,

  /** `$1` tournament_id, `$2` draw_id — competitors of VISIBLE matchUps only */
  competitors: `SELECT c.match_up_id, c.side_number, c.competitor_index, c.participant_type,
          c.side_participant_id, c.individual_participant_id, c.participant_name
     FROM query_match_up_competitors c
     JOIN query_match_ups m ON m.tournament_id = c.tournament_id AND m.match_up_id = c.match_up_id
    WHERE ${visibleDrawMatchUps('m')}`,

  /** `$1` tournament_id, `$2` draw_id */
  seeds: `SELECT q.structure_id, q.seed_number, q.seed_value, q.participant_id
     FROM query_seeds q
    WHERE q.tournament_id = $1 AND q.draw_id = $2 AND q.participant_id IS NOT NULL`,

  /**
   * `$1` tournament_id, `$2` participant ids (text[]) — the redacted documents of the participants
   * already in the view. Read through the visibility view, never the documents table: the public
   * role is not granted the table, so a document the view withholds cannot be read here at all.
   */
  profiles: `SELECT v.participant_id, v.document
     FROM query_public_participants_visible v
    WHERE v.tournament_id = $1 AND v.participant_id = ANY($2::text[])`,

  /** The projection position — read in the same snapshot as the rows; see `BracketView.projectionPosition`. */
  cursor: `SELECT last_seq FROM query_projection_cursor WHERE consumer_id = 'default'`,
} as const;

export interface BracketDrawRow {
  draw_id: string;
  draw_name: string | null;
  draw_type: string | null;
}

export interface BracketStructureRow {
  structure_id: string;
  structure_name: string | null;
  stage: string | null;
  stage_sequence: number | null;
  structure_type: string | null;
  structure_order: number | null;
  parent_structure_id: string | null;
}

export interface BracketMatchUpRow {
  match_up_id: string;
  structure_id: string | null;
  round_number: number | null;
  round_position: number | null;
  round_name: string | null;
  match_up_status: string | null;
  winning_side: number | null;
  score_string: string | null;
  winner_match_up_id: string | null;
  loser_match_up_id: string | null;
}

export interface BracketCompetitorRow {
  match_up_id: string;
  side_number: number;
  competitor_index: number;
  participant_type: string | null;
  side_participant_id: string | null;
  individual_participant_id: string | null;
  participant_name: string | null;
}

export interface BracketSeedRow {
  structure_id: string;
  seed_number: number;
  seed_value: string | null;
  participant_id: string;
}

export interface BracketProfileRow {
  participant_id: string;
  /** jsonb: the factory's `PublicParticipant` */
  document: BracketParticipant['profile'];
}

export interface BracketRows {
  tournamentId: string;
  draw: BracketDrawRow;
  /** `last_seq` arrives from pg as a string (bigint) */
  projectionPosition: number | string;
  structures: BracketStructureRow[];
  /** Already gated: only publicly visible, non-rubber matchUps of this draw. */
  matchUps: BracketMatchUpRow[];
  competitors: BracketCompetitorRow[];
  seeds: BracketSeedRow[];
  /** Redacted documents, read through the visibility view. Optional: the view renders without them. */
  profiles?: BracketProfileRow[];
}

/**
 * Shape gated rows into a `BracketView`. Pure, and deliberately defensive about its input: the SQL
 * gates visibility, and this function additionally refuses to emit anything not anchored to a
 * matchUp it was given — a competitor of an absent matchUp, an edge to an absent matchUp, a
 * structure with no matchUp under it. So a gating mistake upstream narrows the view; it cannot widen
 * it.
 */
export function buildBracketView(rows: BracketRows): BracketView {
  const matchUpRows = rows.matchUps.filter((row) => row.structure_id);
  const visibleIds = new Set(matchUpRows.map((row) => row.match_up_id));

  const competitorsByMatchUp = groupCompetitors(rows.competitors, visibleIds);
  const participants = sideLoadParticipants(competitorsByMatchUp);
  // A profile attaches only to a participant the view already holds, so a document can never add a
  // participant of its own.
  for (const profile of rows.profiles ?? []) {
    const participant = participants[profile.participant_id];
    if (participant && profile.document) participant.profile = profile.document;
  }
  const structureRows = rows.structures;
  const parentOf = new Map(structureRows.map((row) => [row.structure_id, row.parent_structure_id]));
  const seedOf = seedLookup(rows.seeds);

  const matchUps: Record<string, BracketMatchUp> = {};
  for (const row of matchUpRows) {
    const structureId = row.structure_id as string;
    const competitors = competitorsByMatchUp.get(row.match_up_id) ?? [];
    const sides = SIDE_NUMBERS.map((sideNumber) =>
      buildSide(sideNumber, row, competitors, (participantId) =>
        seedOf(participantId, structureId, parentOf.get(structureId) ?? undefined),
      ),
    );
    matchUps[row.match_up_id] = {
      matchUpId: row.match_up_id,
      structureId,
      roundNumber: row.round_number ?? undefined,
      roundPosition: row.round_position ?? undefined,
      matchUpStatus: row.match_up_status ?? undefined,
      scoreString: row.score_string ?? undefined,
      winningSide: row.winning_side ?? undefined,
      sides,
      // Edges are closed over the view: an edge to a matchUp the viewer cannot see is dropped, so a
      // client can always follow one, and it never names an unpublished matchUp.
      winnerMatchUpId: closedEdge(row.winner_match_up_id, visibleIds),
      loserMatchUpId: closedEdge(row.loser_match_up_id, visibleIds),
    };
  }

  return {
    tournamentId: rows.tournamentId,
    drawId: rows.draw.draw_id,
    drawName: rows.draw.draw_name ?? undefined,
    drawType: rows.draw.draw_type ?? undefined,
    projectionPosition: Number(rows.projectionPosition),
    structures: buildStructures(structureRows, matchUpRows),
    matchUps,
    participants,
  };
}

/** Every participant id the competitor rows name — the ids whose documents the view may side-load. */
export function competitorParticipantIds(rows: BracketCompetitorRow[]): string[] {
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.side_participant_id) ids.add(row.side_participant_id);
    if (row.individual_participant_id) ids.add(row.individual_participant_id);
  }
  return [...ids];
}

function groupCompetitors(rows: BracketCompetitorRow[], visibleIds: Set<string>): Map<string, BracketCompetitorRow[]> {
  const grouped = new Map<string, BracketCompetitorRow[]>();
  for (const row of rows) {
    if (!visibleIds.has(row.match_up_id) || !row.side_participant_id) continue;
    const list = grouped.get(row.match_up_id) ?? [];
    list.push(row);
    grouped.set(row.match_up_id, list);
  }
  for (const list of grouped.values()) list.sort((a, b) => a.competitor_index - b.competitor_index);
  return grouped;
}

/**
 * One entry per participant, however many matchUps it appears in. Competitor rows are per
 * INDIVIDUAL: a singles or team side is one row naming the side participant; a doubles side is one
 * row per player, each carrying the PAIR's id as `side_participant_id`. The pair gets an entry of its
 * own listing its individuals, and no name — the projection does not store one.
 */
function sideLoadParticipants(competitorsByMatchUp: Map<string, BracketCompetitorRow[]>) {
  const participants: Record<string, BracketParticipant> = {};
  const pairMembers = new Map<string, Set<string>>();
  for (const competitors of competitorsByMatchUp.values()) {
    for (const row of competitors) {
      const sideId = row.side_participant_id as string;
      const individualId = row.individual_participant_id;
      if (row.participant_type === PAIR) {
        participants[sideId] ??= { participantId: sideId, participantType: PAIR };
        const members = pairMembers.get(sideId) ?? new Set<string>();
        pairMembers.set(sideId, members);
        if (!individualId) continue;
        members.add(individualId);
        participants[individualId] ??= {
          participantId: individualId,
          participantType: 'INDIVIDUAL',
          participantName: row.participant_name ?? undefined,
        };
      } else {
        participants[sideId] ??= {
          participantId: sideId,
          participantType: row.participant_type ?? undefined,
          participantName: row.participant_name ?? undefined,
        };
      }
    }
  }
  // Insertion order is competitor order: each matchUp's rows are sorted by competitor_index.
  for (const [pairId, members] of pairMembers) participants[pairId].individualParticipantIds = [...members];
  return participants;
}

/** A seed is looked up in the matchUp's own structure, then its round-robin container: RR seeding
 *  may be recorded on either. */
function seedLookup(rows: BracketSeedRow[]) {
  const byKey = new Map(rows.map((row) => [`${row.structure_id}|${row.participant_id}`, row]));
  return (participantId: string, structureId: string, parentStructureId?: string) => {
    const row =
      byKey.get(`${structureId}|${participantId}`) ??
      (parentStructureId ? byKey.get(`${parentStructureId}|${participantId}`) : undefined);
    if (!row) return undefined;
    return { seedNumber: row.seed_number, seedValue: row.seed_value ?? undefined };
  };
}

function buildSide(
  sideNumber: number,
  matchUp: BracketMatchUpRow,
  competitors: BracketCompetitorRow[],
  seedFor: (participantId: string) => BracketSide['seed'],
): BracketSide {
  const participantId = competitors.find((row) => row.side_number === sideNumber)?.side_participant_id ?? undefined;
  if (participantId) return { sideNumber, participantId, seed: seedFor(participantId) };
  // An empty side of a BYE matchUp IS the bye. An empty side of anything else is unfilled, and the
  // projection cannot say more than that, so the side says nothing more.
  if (matchUp.match_up_status === BYE) return { sideNumber, bye: true };
  return { sideNumber };
}

function closedEdge(target: string | null, visibleIds: Set<string>): string | undefined {
  return target && visibleIds.has(target) ? target : undefined;
}

/**
 * Structures that hold a visible matchUp, plus the containers of visible round-robin groups. A
 * structure with nothing visible under it is omitted rather than listed empty, so an unpublished
 * structure's name and stage are not disclosed.
 */
function buildStructures(structureRows: BracketStructureRow[], matchUpRows: BracketMatchUpRow[]): BracketStructure[] {
  const byStructure = new Map<string, BracketMatchUpRow[]>();
  for (const row of matchUpRows) {
    const structureId = row.structure_id as string;
    const list = byStructure.get(structureId) ?? [];
    list.push(row);
    byStructure.set(structureId, list);
  }

  const included = new Set(byStructure.keys());
  for (const row of structureRows) {
    if (included.has(row.structure_id) && row.parent_structure_id) included.add(row.parent_structure_id);
  }

  return structureRows
    .filter((row) => included.has(row.structure_id))
    .sort(compareStructures)
    .map((row) => ({
      structureId: row.structure_id,
      structureName: row.structure_name ?? undefined,
      stage: row.stage ?? undefined,
      stageSequence: row.stage_sequence ?? undefined,
      structureType: row.structure_type ?? undefined,
      parentStructureId: row.parent_structure_id ?? undefined,
      rounds: buildRounds(byStructure.get(row.structure_id) ?? []),
    }));
}

function compareStructures(a: BracketStructureRow, b: BracketStructureRow): number {
  return (
    nullsLast(a.structure_order, b.structure_order) ||
    nullsLast(a.stage_sequence, b.stage_sequence) ||
    a.structure_id.localeCompare(b.structure_id, 'en')
  );
}

function buildRounds(matchUpRows: BracketMatchUpRow[]): BracketRound[] {
  const byRound = new Map<number | null, BracketMatchUpRow[]>();
  for (const row of matchUpRows) {
    const list = byRound.get(row.round_number) ?? [];
    list.push(row);
    byRound.set(row.round_number, list);
  }

  return [...byRound.entries()]
    .sort(([a], [b]) => nullsLast(a, b))
    .map(([roundNumber, rows]) => {
      const names = new Set(rows.map((row) => row.round_name));
      const [onlyName] = names;
      return {
        roundNumber: roundNumber ?? undefined,
        roundName: names.size === 1 && onlyName ? onlyName : undefined,
        // `rows` is this function's own grouping array, so sorting it in place disturbs nothing.
        matchUpIds: rows
          .sort(
            (a, b) => nullsLast(a.round_position, b.round_position) || a.match_up_id.localeCompare(b.match_up_id, 'en'),
          )
          .map((row) => row.match_up_id),
      };
    });
}

function nullsLast(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

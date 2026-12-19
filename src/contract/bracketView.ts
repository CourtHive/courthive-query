/**
 * `BracketView` — the public draw bracket, assembled by courthive-query from the read model.
 *
 * courthive-query OWNS this shape (PUBLIC_READ_MODEL_VIEWS.md, ruling 4): it is not a factory engine
 * view and is not a copy of `getEventData`. Three properties are load-bearing, all from the provider
 * survey (PUBLIC_VIEWS_PROVIDER_SURVEY.md):
 *
 * 1. **matchUps are keyed by id**, so a future live overlay patches one matchUp by whole replacement.
 * 2. **The bracket is feeder EDGES, not positional ids** (`winnerMatchUpId` / `loserMatchUpId`), so
 *    feed-in, consolation, playoff and qualifying topologies render without positional encoding.
 * 3. **Participants are side-loaded once**, so whatever privacy redaction is settled on runs once per
 *    participant and never per embedding.
 *
 * Every field is something the projection holds. A field the projection lacks is ABSENT, never
 * guessed — see the gaps listed on each type.
 *
 * TYPES ONLY. Nothing in `src/contract/` may carry a runtime value: consumers import it for types,
 * and a value here would drag service code into a browser bundle.
 */

import type { readModel } from 'competition-factory';

export interface BracketView {
  tournamentId: string;
  drawId: string;
  drawName?: string;
  /** factory drawType code, e.g. SINGLE_ELIMINATION, ROUND_ROBIN, FEED_IN_CHAMPIONSHIP */
  drawType?: string;
  /**
   * The projection position this view was built from: `query_projection_cursor.last_seq`, read in
   * the SAME database snapshot as every row below.
   *
   * It is a LOWER BOUND. The consumer applies a batch of outbox deltas and only then advances the
   * cursor, so the view contains every delta with `seq <= projectionPosition` and may also contain
   * some later ones. That is the guarantee an overlay needs: a relay message with
   * `seq <= projectionPosition` is already in the view and is dropped; a later one is applied, and
   * re-applying a change the view already holds is harmless because overlay messages are whole-matchUp
   * replacements.
   *
   * It is the GLOBAL outbox sequence, not a per-tournament one: monotonic for every tournament, but
   * not gap-free per tournament. Per-tournament `prevSeq` gap detection is W5's to define.
   */
  projectionPosition: number;
  /** Ordered by structure order, then stage sequence. Only structures with a visible matchUp, plus
   *  the round-robin containers of visible groups. */
  structures: BracketStructure[];
  matchUps: Record<string, BracketMatchUp>;
  participants: Record<string, BracketParticipant>;
}

export interface BracketStructure {
  structureId: string;
  structureName?: string;
  /** MAIN | QUALIFYING | CONSOLATION | PLAY_OFF | ... */
  stage?: string;
  stageSequence?: number;
  /** ITEM | CONTAINER — a round-robin CONTAINER holds groups, which name it as `parentStructureId` */
  structureType?: string;
  parentStructureId?: string;
  /** Ascending roundNumber; a round's matchUpIds ascend by roundPosition. Empty for a container. */
  rounds: BracketRound[];
}

export interface BracketRound {
  /** Absent only for matchUps the projection holds without a round number; that round sorts last. */
  roundNumber?: number;
  /**
   * The stored display name (e.g. "QF"), present only when every matchUp in the round agrees on it.
   * GAP: this is a display string from the record, not a locale-neutral round code.
   */
  roundName?: string;
  matchUpIds: string[];
}

export interface BracketMatchUp {
  matchUpId: string;
  structureId: string;
  roundNumber?: number;
  /** Absent for round-robin and ad-hoc matchUps, which have no position within a round. */
  roundPosition?: number;
  /** factory matchUpStatus code: COMPLETED, BYE, WALKOVER, RETIRED, DEFAULTED, ... */
  matchUpStatus?: string;
  /**
   * Winner-perspective score string (e.g. "6-3 7-6(4)").
   * GAP: per-set scores, tiebreaks and the side-perspective score are not projected.
   */
  scoreString?: string;
  winningSide?: number;
  /** Always two entries, sideNumber 1 then 2. */
  sides: BracketSide[];
  /** Where the winner plays next. Present only when that matchUp is in this view. */
  winnerMatchUpId?: string;
  /** Where the loser plays next (feed-in / consolation). Present only when that matchUp is in this view. */
  loserMatchUpId?: string;
}

export interface BracketSide {
  sideNumber: number;
  /** The side's participant: INDIVIDUAL, PAIR or TEAM. Absent when the side is empty. */
  participantId?: string;
  /** True only for the empty side of a matchUp whose status is BYE. An empty side that is not a BYE
   *  is unknown/unfilled, and is left without either field. */
  bye?: true;
  seed?: BracketSeed;
}

export interface BracketSeed {
  seedNumber: number;
  /** display value, which may be a range such as "3-4" */
  seedValue?: string;
}

export interface BracketParticipant {
  participantId: string;
  /** INDIVIDUAL | PAIR | TEAM */
  participantType?: string;
  /**
   * The projected participant name. ABSENT for a PAIR: the projection stores each individual's name
   * but not the pair's own name, so a client composes it from `individualParticipantIds`.
   *
   * Names are public under every provider policy, so this comes from the competitor
   * row and is present even before the participant's `profile` has been projected.
   */
  participantName?: string;
  /**
   * The participant as a public reader may see it: the redacted document the factory built under
   * the privacy policy attached to the tournament (`readModel.publicParticipantDocuments`). Holds
   * only what that policy allows, such as nationality, ratings and rankings.
   *
   * ABSENT until the document has been projected, which follows a participant change by a few
   * seconds, and absent when it is not publicly visible. Render from `participantName` without it.
   */
  profile?: readModel.PublicParticipant;
  /** PAIR only — in competitor order. Each individual is itself an entry in `participants`. */
  individualParticipantIds?: string[];
}

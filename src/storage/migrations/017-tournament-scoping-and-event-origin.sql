-- 017-tournament-scoping-and-event-origin.sql
--
-- Two independent additions, one migration because both are pure column adds that the
-- same factory release starts populating.
--
-- ── 1. query_match_up_competitors.tournament_id ──────────────────────────────
--
-- The competitors fact had NO tournament column; its tournament linkage was transitive
-- only, via match_up_id → query_match_ups.tournament_id. That is fine for reads (join)
-- but not for WRITES: `buildUpdate` cannot express a join, so the incremental producer's
-- two participant-driven UPDATE paths were emitting table-wide statements keyed on a
-- participantId alone —
--
--   UPDATE query_match_up_competitors SET participant_name = $1 WHERE individual_participant_id = $2
--   UPDATE query_match_up_competitors SET person_id = $1, link_source = $2 WHERE individual_participant_id = $3
--
-- — whose correctness rested entirely on participantIds being globally unique. True for
-- factory-generated UUIDs; NOT true for mocksEngine seeds with nonRandom:1, for TODS
-- imports that reuse participantIds across tournaments, or for an ingest pipeline that
-- assigns deterministic ids. In those cases a rename in tournament A rewrote competitor
-- rows in tournament B.
--
-- NULLABLE ON PURPOSE, and it must stay nullable until the whole fleet is on the CFS
-- release that populates it. `buildUpsert` emits only the columns present in row_data, so
-- a NOT NULL column would make every competitor insert from an older CFS violate the
-- constraint and stall the consumer at that seq. Migration 018 tightens it to NOT NULL
-- (+ FK to query_tournaments, mirroring query_match_ups) once a rebuild has confirmed
-- zero nulls.
--
-- The backfill below is exact, not a guess: match_up_id is the competitors PK prefix and
-- FKs query_match_ups, which already carries the authoritative tournament_id.

ALTER TABLE query_match_up_competitors ADD COLUMN IF NOT EXISTS tournament_id text;

UPDATE query_match_up_competitors AS c
   SET tournament_id = m.tournament_id
  FROM query_match_ups AS m
 WHERE m.match_up_id = c.match_up_id
   AND c.tournament_id IS DISTINCT FROM m.tournament_id;

-- Scoped participant lookups are the whole point of the column: every rename / claim
-- UPDATE now filters (tournament_id, individual_participant_id) or
-- (tournament_id, side_participant_id).
CREATE INDEX IF NOT EXISTS query_muc_tournament_idx
  ON query_match_up_competitors (tournament_id);
CREATE INDEX IF NOT EXISTS query_muc_tournament_individual_idx
  ON query_match_up_competitors (tournament_id, individual_participant_id);
CREATE INDEX IF NOT EXISTS query_muc_tournament_side_idx
  ON query_match_up_competitors (tournament_id, side_participant_id);

-- ── 2. query_events origin columns ───────────────────────────────────────────
--
-- An event's SANCTIONING ORIGIN. One tournamentRecord can carry events sanctioned by
-- several different organisations, each holding its own internal tournamentId — so
-- `tournament_id` (the record that carries the event) cannot answer "where was this
-- event sanctioned". These three columns flatten the factory `Event.eventOtherIds[]`
-- entry flagged `isOrigin` (readModel.eventOrigin).
--
-- origin_tournament_id is the ORIGIN ORGANISATION'S tournamentId, and the column is a
-- UNION of two kinds of id, which is precisely why it is deliberately NOT an FK to
-- query_tournaments:
--
--   EXTERNAL origin — the sanctioning body is outside this ecosystem. The id is theirs
--     and will frequently resolve to nothing here; they may hold no record that carries
--     the event at all.
--   INTERNAL origin — the sanctioning workflow linked to a tournament ALREADY sanctioned
--     within this ecosystem. The id then does resolve to a query_tournaments row.
--
-- An FK would be satisfiable for the internal case and impossible for the external one,
-- so it cannot be declared. Joining is a read-time choice (LEFT JOIN), never a
-- write-time constraint — the same reasoning that keeps query_match_ups.event_id free of
-- an FK to query_events.
--
-- origin_event_id is null until the event exists in the origin system — it is written
-- back after a copy-back or an external API integration lands.
--
-- Sparse: null on every event with no declared origin, which is the ordinary
-- single-sanction case. Columns mirror the factory `readModel.eventRow` builder and
-- tableMeta.ts EXACTLY (a column absent from tableMeta's allow-list is silently dropped
-- from every delta — see the parity guard in tableMeta.spec.ts).

ALTER TABLE query_events ADD COLUMN IF NOT EXISTS origin_organisation_id text;
ALTER TABLE query_events ADD COLUMN IF NOT EXISTS origin_tournament_id   text;
ALTER TABLE query_events ADD COLUMN IF NOT EXISTS origin_event_id        text;

-- Partial: "every event sanctioned by X" / "this sanctioning body's tournament's events across all our
-- records" are the queries this exists for, and both filter to rows that HAVE an origin.
CREATE INDEX IF NOT EXISTS query_events_origin_idx
  ON query_events (origin_organisation_id, origin_tournament_id)
  WHERE origin_organisation_id IS NOT NULL;

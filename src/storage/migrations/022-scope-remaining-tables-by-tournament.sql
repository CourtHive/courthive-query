-- 022-scope-remaining-tables-by-tournament.sql
--
-- Finishes what 021 started: re-key `query_match_ups`, `query_match_up_competitors`,
-- `query_draws`, `query_structures` and `query_seeds` on their tournament.
--
-- 021 re-keyed `query_events`, where the damage was (tens of thousands of collided events,
-- because every college dual carries the literal `eventId = 'dual'`). These five
-- share the defect at a far smaller scale — a matchUpId, drawId or structureId is a UUID in
-- practice, so they collide only where a whole tournament was re-pushed under a new
-- tournamentId. Measured on a live database: **193 competitor rows whose `tournament_id`
-- disagrees with their parent matchUp's**, which is that damage, sitting in a live-read table.
--
-- They are re-keyed anyway, and BEFORE the events backfill rather than after, because a mass
-- re-projection is exactly the event that makes single-keyed rows change owner: the upsert's
-- ON CONFLICT rewrites `tournament_id`. Re-projecting 47,287 tournaments against the old keys
-- would have shuffled these rows further. Order matters here and it is not arbitrary.
--
-- ── PRE-FLIGHT, MEASURED ON PROD BEFORE THIS WAS WRITTEN ─────────────────────
--
--   duplicate (tournament_id, <id>) tuples, all five tables          0  (so every
--       constraint below can be created without first deduplicating)
--   structures whose tournament_id disagrees with their draw         0
--   competitors whose tournament_id disagrees with their matchUp   193  -> repaired in step 1
--   competitors with NULL tournament_id                              4  -> all have a parent
--   building a unique index on query_match_ups (717,019 rows)     3.1s
--
-- 3.1s is the shape of the lock: seconds, not minutes, so this is a short window rather than
-- an outage. `query_match_up_competitors` is 1.5M rows / 840 MB and is the long pole.
--
-- ── STEP 1 IS A REPAIR, AND IT IS LOSSLESS RELATIVE TO TODAY ─────────────────
--
-- `match_up_competitors.tournament_id` is denormalised from the parent matchUp (017). Where
-- the parent changed owner under the old key, the child's stamp went stale. Adopting the
-- parent's value is precisely what a re-projection would write for the winning tournament;
-- the LOSING tournament's competitor rows were overwritten long ago and are not recoverable
-- from here — they come back only with that tournament's own re-projection.
--
-- Without this repair the composite FK in step 5 would reject those 197 rows.

-- ============================================================================
-- 1) Repair: every competitor adopts its parent matchUp's tournament
-- ============================================================================

UPDATE query_match_up_competitors c
   SET tournament_id = m.tournament_id
  FROM query_match_ups m
 WHERE m.match_up_id = c.match_up_id
   AND c.tournament_id IS DISTINCT FROM m.tournament_id;

-- The column has been nullable since 017 as a rollout state ("until every CFS in the fleet
-- populates it"). Every CFS does now, and the 4 remaining NULLs were repaired above, so the
-- rollout state ends here rather than being carried indefinitely.
ALTER TABLE query_match_up_competitors ALTER COLUMN tournament_id SET NOT NULL;

-- ============================================================================
-- 2) Drop the FKs that pin the old single-column keys
-- ============================================================================

ALTER TABLE query_match_up_competitors DROP CONSTRAINT IF EXISTS query_match_up_competitors_match_up_id_fkey;
ALTER TABLE query_structures DROP CONSTRAINT IF EXISTS query_structures_draw_id_fkey;

-- ============================================================================
-- 3) Re-key the parents
-- ============================================================================

ALTER TABLE query_match_ups DROP CONSTRAINT IF EXISTS query_match_ups_pkey;
ALTER TABLE query_match_ups ADD CONSTRAINT query_match_ups_pkey PRIMARY KEY (tournament_id, match_up_id);

ALTER TABLE query_draws DROP CONSTRAINT IF EXISTS query_draws_pkey;
ALTER TABLE query_draws ADD CONSTRAINT query_draws_pkey PRIMARY KEY (tournament_id, draw_id);

-- ============================================================================
-- 4) Re-key the children
-- ============================================================================

ALTER TABLE query_match_up_competitors DROP CONSTRAINT IF EXISTS query_match_up_competitors_pkey;
ALTER TABLE query_match_up_competitors ADD CONSTRAINT query_match_up_competitors_pkey
  PRIMARY KEY (tournament_id, match_up_id, side_number, competitor_index);

ALTER TABLE query_structures DROP CONSTRAINT IF EXISTS query_structures_pkey;
ALTER TABLE query_structures ADD CONSTRAINT query_structures_pkey PRIMARY KEY (tournament_id, structure_id);

ALTER TABLE query_seeds DROP CONSTRAINT IF EXISTS query_seeds_pkey;
ALTER TABLE query_seeds ADD CONSTRAINT query_seeds_pkey PRIMARY KEY (tournament_id, structure_id, seed_number);

-- ============================================================================
-- 5) Restore the FKs, now composite
-- ============================================================================
-- Each references the new PK, so the cascade is tournament-scoped by construction: deleting
-- one tournament's matchUp can no longer reach another tournament's competitors.

ALTER TABLE query_match_up_competitors
  ADD CONSTRAINT query_match_up_competitors_match_up_fkey
  FOREIGN KEY (tournament_id, match_up_id)
  REFERENCES query_match_ups (tournament_id, match_up_id) ON DELETE CASCADE;

ALTER TABLE query_structures
  ADD CONSTRAINT query_structures_draw_fkey
  FOREIGN KEY (tournament_id, draw_id)
  REFERENCES query_draws (tournament_id, draw_id) ON DELETE CASCADE;

-- ============================================================================
-- 6) Preserve the bare-id lookups the old primary keys were serving
-- ============================================================================
-- THIS IS NOT HOUSEKEEPING. A composite PK's index only serves lookups that supply its
-- LEADING column, and `query.service.ts` joins `query_match_ups m ON m.match_up_id =
-- mc.match_up_id` in six places. Without these, every one of those joins degrades to a
-- sequential scan over 717,019 rows / 379 MB the moment this migration lands — the re-key
-- would have traded a correctness bug for a production performance incident.
--
-- The service's joins are ALSO being tournament-scoped in the same change, which makes them
-- use the new PK directly; these indexes cover every other caller, present and future, that
-- still has only an id in hand.

CREATE INDEX IF NOT EXISTS query_match_ups_match_up_idx ON query_match_ups (match_up_id);
CREATE INDEX IF NOT EXISTS query_match_up_competitors_match_up_idx ON query_match_up_competitors (match_up_id);
CREATE INDEX IF NOT EXISTS query_draws_draw_idx ON query_draws (draw_id);
CREATE INDEX IF NOT EXISTS query_structures_structure_idx ON query_structures (structure_id);
CREATE INDEX IF NOT EXISTS query_seeds_structure_idx ON query_seeds (structure_id);

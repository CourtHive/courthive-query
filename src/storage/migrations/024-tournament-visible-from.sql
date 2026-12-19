-- 024-tournament-visible-from.sql
--
-- WHEN a published tournament may be listed — the read-time information embargo, factory 7.1.0
-- (`getTournamentVisibleFrom`).
--
-- ── WHAT THE COLUMN MEANS ────────────────────────────────────────────────────
--
-- NULL means "now", and that is the value for almost every row: a tournament is withheld only
-- while an information embargo is pending AND information is the ONLY reason it is published. A
-- tournament whose draw is out was announced by the draw, so an embargoed information page does
-- not hide it — hiding it would retract something already public.
--
-- The factory computes this, deliberately. The obvious alternative was to project the embargo
-- itself and let each reader apply `embargo IS NULL OR embargo <= now()`, which is what the original
-- design note proposed; that predicate hides the published-draw case above, because from
-- `published` + `embargo` alone a reader cannot tell which reason applied. Re-deriving the publish
-- roll-up in readers is how three different definitions of "published" came to exist.
--
-- ── WHY timestamptz, AND WHY NO BACKFILL ─────────────────────────────────────
--
-- `timestamptz`, matching `query_match_ups.embargo`, so the comparison against `now()` needs no
-- cast and no timezone reasoning at the call site.
--
-- No backfill and no projection rebuild: NULL is already the correct answer for every existing
-- row. The value becomes non-null only when a director publishes information with a FUTURE
-- embargo, which is a mutation that re-projects the tournament anyway.
--
-- ── ORDERING ─────────────────────────────────────────────────────────────────
--
-- This migration and `readModelColumns.generated.ts` must move together: `tableMeta.spec` checks
-- migrations against the allow-list in BOTH directions, so a column here that the factory does not
-- emit fails the suite, and a column the factory emits that is missing here is dropped silently by
-- `deltaApplier` (which is how six `origin_*` columns were lost once). Both halves are in this
-- commit, against factory 7.1.0.

ALTER TABLE query_tournaments
  ADD COLUMN IF NOT EXISTS visible_from timestamptz;

-- Partial, because the column is NULL for all but a handful of rows: the index exists to make the
-- "is this one withheld" test cheap on the few that are, not to catalogue the many that are not.
CREATE INDEX IF NOT EXISTS query_tournaments_visible_from_idx
  ON query_tournaments (visible_from)
  WHERE visible_from IS NOT NULL;

-- 026-order-of-play-date-embargoes.sql
--
-- A release time per scheduled date of the order of play, factory 7.40.0 (`publishOrderOfPlay`'s
-- `dateEmbargoes`, factory #6401).
--
-- ── WHAT THE COLUMN MEANS ────────────────────────────────────────────────────
--
-- A map from a scheduled date ('2026-06-16') to the ISO time that date's schedule is released
-- ('2026-06-15T18:00:00Z'). A date absent from the map has no embargo of its own; the whole-schedule
-- `embargo` still applies to every date. NULL means no date has its own embargo, which is the value
-- for every existing row.
--
-- jsonb, not two parallel arrays: the factory emits the map as one object, and `public_participants.
-- document` already carries an object through `deltaApplier` the same way. Nothing reads this table
-- yet (the public schedule is served through CFS, which applies the embargo itself), so the column
-- mirrors the producer and adds no index.
--
-- ── WHY NO BACKFILL ──────────────────────────────────────────────────────────
--
-- NULL is correct for every existing row: a per-date embargo exists only once a director sets one,
-- and that publish re-projects the tournament's order of play.
--
-- ── ORDERING ─────────────────────────────────────────────────────────────────
--
-- This migration and `readModelColumns.generated.ts` move together (see 024): `tableMeta.spec` checks
-- the migrations against the allow-list in both directions. Both halves are in this commit, against
-- factory 7.40.0.

ALTER TABLE query_order_of_play
  ADD COLUMN IF NOT EXISTS date_embargoes jsonb;

-- 028-matchup-placement-and-operator-time-zone.sql
--
-- Seven columns the factory's read model emits from 8.6.0 (factory #7198, thin-client scheduling,
-- check-in and attendance): a matchUp's full court placement and the tournament's time zone.
--
-- ── WHAT THE COLUMNS MEAN ────────────────────────────────────────────────────
--
-- query_tournaments.operator_time_zone: the tournament's IANA time zone ('America/New_York'), as
-- `getTournamentTimeZone` resolves it. NULL when the record names none.
--
-- query_match_ups:
--   court_id             the court the matchUp is assigned to; NULL = none. 013 already names it as
--                        a column readers gate on schedule_embargo; it now exists.
--   scheduled_time       the scheduled start as the record holds it (a time or an ISO datetime)
--   called_at            when the matchUp was called to court (ISO); NULL = not called
--   court_order          the matchUp's position in its court's order; NULL = none
--   schedule_projected   true on every row the factory writes from 8.6.0. A row written before
--                        cannot tell "no court" from "court never projected", so a NULL court_id
--                        on it does not mean unassigned until the tournament is re-projected.
--
-- text, not timestamptz, for scheduled_time and called_at: the factory types both as strings and a
-- scheduled time need not be a full timestamp; a cast at write time would refuse the row. This
-- follows schedule_embargo (013).
--
-- ── WHY NO BACKFILL ──────────────────────────────────────────────────────────
--
-- NULL is the honest value for the six nullable columns until a tournament is next projected.
-- schedule_projected defaults to false for exactly that reason: it marks the existing rows as
-- written before the placement columns existed. Nothing in this service reads these columns yet.
--
-- ── ORDERING ─────────────────────────────────────────────────────────────────
--
-- This migration and `readModelColumns.generated.ts` move together (see 024): `tableMeta.spec`
-- checks the migrations against the allow-list in both directions. Both halves are in this commit,
-- against factory 8.6.0.

ALTER TABLE query_tournaments ADD COLUMN IF NOT EXISTS operator_time_zone text;

ALTER TABLE query_match_ups ADD COLUMN IF NOT EXISTS court_id text;
ALTER TABLE query_match_ups ADD COLUMN IF NOT EXISTS scheduled_time text;
ALTER TABLE query_match_ups ADD COLUMN IF NOT EXISTS called_at text;
ALTER TABLE query_match_ups ADD COLUMN IF NOT EXISTS court_order integer;
ALTER TABLE query_match_ups ADD COLUMN IF NOT EXISTS schedule_projected boolean NOT NULL DEFAULT false;

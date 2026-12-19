-- 013-add-matchup-format-schedule-embargo.sql
-- Two match_ups columns closing read-model disclosure/loss gaps:
--   match_up_format   — a per-matchUp scoring-format override (e.g. a best-of-5
--     final in a best-of-3 draw). Previously unprojected, so the override was
--     unrecoverable from the read model (a join returned only the draw default).
--   schedule_embargo  — the round-level (scheduledRounds) embargo release. While
--     active, getEventData redacts the round's placement (venue/court/time) though
--     the matchUp stays visible. Stored as a read-time gate: a consumer must expose
--     venue_id/court_id only when schedule_embargo IS NULL OR schedule_embargo <= now()
--     (the same read-time model as `embargo` for whole-matchUp visibility).
--
-- Idempotent DDL. Columns mirror the factory `readModel` matchUp row builder and
-- tableMeta.ts EXACTLY. Both nullable text (schedule_embargo an ISO timestamp).

ALTER TABLE query_match_ups ADD COLUMN IF NOT EXISTS match_up_format  text;
ALTER TABLE query_match_ups ADD COLUMN IF NOT EXISTS schedule_embargo text;

-- 020-tournament-and-draw-origin.sql
--
-- The other two grains of sanctioning origin.
--
-- Migration 017 added origin columns to `query_events` and stopped there, but the factory projects
-- origin at THREE grains, not one — `readModel.tournamentRow` emits two origin columns and
-- `readModel.drawRow` emits four. Both have been emitted on every delta since; both were being
-- thrown away on arrival, because `deltaApplier.pickColumns` writes only the columns `TABLE_META`
-- names and the columns did not exist here to be named.
--
-- Nothing failed. `buildUpsert` throws for an unknown TABLE, but an unknown COLUMN is filtered
-- silently — so the read model has been dropping six fields with no error, no log line, and no
-- NULL that looked suspicious, because the column was simply absent. Found 2026-09-08 by driving
-- CFS's real producer and this service's real consumer over one database (Guidon's `outbox`
-- fixture) and comparing what was emitted against what would be applied.
--
-- Sparse by nature: NULL on every record and draw with no declared origin, which is the ordinary
-- case. `tournamentOtherIds[] / drawOtherIds[]` carry the flagged `isOrigin` entry.
--
-- The origin ids are the ORIGIN organisation's, and are deliberately independent of the
-- `tournament_id` / `draw_id` columns beside them: a record acquired wholesale from one
-- organisation can carry events and draws sanctioned by others. Text, not FKs — the origin
-- organisation is outside this database.

ALTER TABLE query_tournaments ADD COLUMN IF NOT EXISTS origin_organisation_id text;
ALTER TABLE query_tournaments ADD COLUMN IF NOT EXISTS origin_tournament_id   text;

ALTER TABLE query_draws ADD COLUMN IF NOT EXISTS origin_organisation_id text;
ALTER TABLE query_draws ADD COLUMN IF NOT EXISTS origin_tournament_id   text;
ALTER TABLE query_draws ADD COLUMN IF NOT EXISTS origin_event_id        text;
ALTER TABLE query_draws ADD COLUMN IF NOT EXISTS origin_draw_id         text;

-- Answering "what did this body sanction" is the reason the columns exist, and it is the query the
-- discovery surface will issue. Partial: the vast majority of rows are NULL.
CREATE INDEX IF NOT EXISTS idx_query_tournaments_origin_org
  ON query_tournaments (origin_organisation_id)
  WHERE origin_organisation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_query_draws_origin_org
  ON query_draws (origin_organisation_id)
  WHERE origin_organisation_id IS NOT NULL;

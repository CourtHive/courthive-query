-- 011-add-query-publish-state.sql
-- The last of the publish-state surface:
--   query_tournaments.published — the AGGREGATE tournament publish flag (order-of-play
--     OR participant list published; the same condition that drives UNPUBLISH_TOURNAMENT)
--   query_participant_publish   — the participant-list PUBLICATION state
--
-- Fed by CFS: publish/unpublish-order-of-play, publish/unpublish-participants, and
-- unpublish-tournament all touch the tournaments row to refresh `published`;
-- publish/unpublish-participants also upsert/delete the participant-publish row.
--
-- Idempotent DDL. Columns mirror the factory `readModel.tournamentRow` /
-- `participantPublishRow` builders and tableMeta.ts EXACTLY.

ALTER TABLE query_tournaments ADD COLUMN IF NOT EXISTS published boolean;

CREATE TABLE IF NOT EXISTS query_participant_publish (
  tournament_id text PRIMARY KEY REFERENCES query_tournaments(tournament_id) ON DELETE CASCADE,
  published     boolean,
  embargo       text,         -- ISO release timestamp; NULL = none
  updated_at    timestamptz DEFAULT now()
);

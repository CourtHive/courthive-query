-- 008-add-query-draws-structures.sql
-- The draw + structure dimensions of the read model. Previously draw_id /
-- structure_id were bare columns on query_match_ups with no draw name/type/
-- matchUpFormat or structure name/stage/type stored anywhere. Fed by CFS's
-- add-draw-definition / modify-draw-definition subscription handlers, which
-- re-project a draw + its top-level structures (delete-by-draw + re-insert, so a
-- removed structure leaves no stale row).
--
-- Idempotent DDL (CREATE ... IF NOT EXISTS). Columns mirror the factory
-- `readModel.drawRow` / `structureRow` builders and tableMeta.ts EXACTLY.
--
-- FK chain: query_tournaments <- query_draws <- query_structures (both ON DELETE
-- CASCADE). So a tournament delete cascades draws -> structures, and a draw delete
-- (CFS emits `delete query_draws WHERE draw_id`) cascades its structures. Nested
-- round-robin group sub-structures are NOT projected (a known limitation shared
-- with query_seeds); playoff/qualifying structures are top-level and ARE covered.

CREATE TABLE IF NOT EXISTS query_draws (
  draw_id         text PRIMARY KEY,
  tournament_id   text NOT NULL REFERENCES query_tournaments(tournament_id) ON DELETE CASCADE,
  event_id        text,
  provider_id     text,
  draw_name       text,
  draw_type       text,
  match_up_format text,
  updated_at      timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS query_draws_tournament_idx ON query_draws (tournament_id);
CREATE INDEX IF NOT EXISTS query_draws_event_idx      ON query_draws (event_id);

CREATE TABLE IF NOT EXISTS query_structures (
  structure_id    text PRIMARY KEY,
  draw_id         text NOT NULL REFERENCES query_draws(draw_id) ON DELETE CASCADE,
  tournament_id   text,
  event_id        text,
  provider_id     text,
  structure_name  text,
  stage           text,          -- MAIN | QUALIFYING | CONSOLATION | PLAY_OFF | ...
  stage_sequence  integer,
  structure_type  text,          -- ITEM | CONTAINER
  structure_order integer,
  match_up_format text
);
CREATE INDEX IF NOT EXISTS query_structures_draw_idx       ON query_structures (draw_id);
CREATE INDEX IF NOT EXISTS query_structures_tournament_idx ON query_structures (tournament_id);

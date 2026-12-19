-- 007-add-query-seeds.sql
-- The seeds dimension of the read model: one row per participant-holding seed
-- assignment. Previously seed assignments were unrepresented anywhere. Fed by
-- CFS's MODIFY_SEED_ASSIGNMENTS subscription handler, which re-projects a
-- structure's seeds as delete-by-structure + re-insert (a cleared seed must not
-- leave a stale row).
--
-- Idempotent DDL (CREATE ... IF NOT EXISTS). Columns mirror the factory
-- `readModel.seedRow` builder and tableMeta.ts EXACTLY. A fine-grained fact like
-- query_entries / query_match_up_competitors — no updated_at (rows are replaced
-- wholesale on re-projection).
--
-- The draw_id / event_id indexes back the producer's cleanup deletes (a draw or
-- event delete drops the structure's seeds — there is no structures table to
-- cascade from). structure_id is the PK prefix, so delete-by-structure is covered.

CREATE TABLE IF NOT EXISTS query_seeds (
  structure_id   text NOT NULL,
  seed_number    integer NOT NULL,
  tournament_id  text NOT NULL REFERENCES query_tournaments(tournament_id) ON DELETE CASCADE,
  event_id       text,
  draw_id        text,
  seed_value     text,          -- display value; may be a range e.g. "3-4"
  participant_id text,
  provider_id    text,
  PRIMARY KEY (structure_id, seed_number)
);
CREATE INDEX IF NOT EXISTS query_seeds_tournament_idx  ON query_seeds (tournament_id);
CREATE INDEX IF NOT EXISTS query_seeds_draw_idx        ON query_seeds (draw_id);
CREATE INDEX IF NOT EXISTS query_seeds_event_idx       ON query_seeds (event_id);
CREATE INDEX IF NOT EXISTS query_seeds_participant_idx ON query_seeds (participant_id);

-- 010-add-query-schedule.sql
-- The SCHEDULE surface of the read model — distinct from the per-matchUp scheduling
-- already on query_match_ups (scheduled_date / venue_id). Two tables:
--   query_order_of_play  — the tournament-level order-of-play PUBLICATION state
--   query_scheduling_profile — the admin scheduling PLAN (per date/venue ordered rounds)
--
-- Fed by CFS: publish/unpublish-order-of-play -> query_order_of_play (published upserts a
-- row, unpublished deletes it); modify-scheduling-profile -> query_scheduling_profile
-- (delete-by-tournament + re-insert, so a shrinking plan leaves no stale row).
--
-- Idempotent DDL. Columns mirror the factory `readModel.orderOfPlayRow` /
-- `schedulingProfileRows` builders and tableMeta.ts EXACTLY. scheduled_dates / event_ids
-- are text[] (native pg array mapping from the JS string arrays the producer emits;
-- NULL = "all", i.e. the publish did not scope them).

CREATE TABLE IF NOT EXISTS query_order_of_play (
  tournament_id   text PRIMARY KEY REFERENCES query_tournaments(tournament_id) ON DELETE CASCADE,
  published       boolean,
  scheduled_dates text[],       -- published dates; NULL = all
  event_ids       text[],       -- published events; NULL = all
  embargo         text,         -- ISO release timestamp; NULL = none
  updated_at      timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS query_scheduling_profile (
  tournament_id                   text NOT NULL REFERENCES query_tournaments(tournament_id) ON DELETE CASCADE,
  schedule_date                   date NOT NULL,
  venue_id                        text NOT NULL,
  round_order                     integer NOT NULL,   -- position of the round in the venue's plan for the date
  event_id                        text,
  draw_id                         text,
  structure_id                    text,
  round_number                    integer,
  round_segment                   integer,
  winner_finishing_position_range text,
  PRIMARY KEY (tournament_id, schedule_date, venue_id, round_order)
);
CREATE INDEX IF NOT EXISTS query_scheduling_profile_venue_idx ON query_scheduling_profile (venue_id);
CREATE INDEX IF NOT EXISTS query_scheduling_profile_draw_idx  ON query_scheduling_profile (draw_id);

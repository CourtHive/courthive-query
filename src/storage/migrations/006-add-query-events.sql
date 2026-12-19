-- 006-add-query-events.sql
-- The events dimension of the read model. Previously `event_id` was a bare FK
-- column on query_match_ups / query_entries with no event name / type / gender /
-- category / matchUpFormat / dates / publish state stored anywhere. This table
-- gives those a home, fed by CFS's ADD_EVENT / MODIFY_EVENT / DELETE_EVENT (and
-- PUBLISH/UNPUBLISH_EVENT for the published flag) subscription handlers.
--
-- Idempotent DDL (CREATE ... IF NOT EXISTS) so the runner is safe to re-apply.
-- Columns mirror the factory `readModel.eventRow` builder (the single source cast()
-- and the CFS incremental producer share) and tableMeta.ts EXACTLY.
--
-- NOTE: query_match_ups.event_id / query_entries.event_id are deliberately NOT
-- given an FK to query_events(event_id). Cross-table delta apply order is not
-- guaranteed (a match_up upsert can arrive before its event row), so such an FK
-- would fail those upserts. event_id stays a bare column on those tables.

CREATE TABLE IF NOT EXISTS query_events (
  event_id        text PRIMARY KEY,
  tournament_id   text NOT NULL REFERENCES query_tournaments(tournament_id) ON DELETE CASCADE,
  provider_id     text,          -- tenant boundary (parentOrganisation.organisationId)
  event_name      text,
  event_type      text,          -- SINGLES | DOUBLES | TEAM | HYBRID
  gender          text,          -- MALE | FEMALE | MIXED | ANY
  category_name   text,          -- categoryName, else ageCategoryCode
  match_up_format text,          -- null on TEAM events (format lives in the tieFormat)
  start_date      date,
  end_date        date,
  published       boolean,
  updated_at      timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS query_events_tournament_idx ON query_events (tournament_id);
CREATE INDEX IF NOT EXISTS query_events_provider_idx   ON query_events (provider_id);

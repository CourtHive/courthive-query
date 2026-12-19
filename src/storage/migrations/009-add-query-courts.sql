-- 009-add-query-courts.sql
-- The courts dimension of the read model: one row per court of a placed venue.
-- Previously MODIFY_VENUE projected only the parent venues row, dropping all court
-- detail (name, surface, indoor/outdoor, geo). Fed by CFS's venue projection, which
-- re-projects a venue's courts as delete-by-venue + re-insert (a removed court
-- leaves no stale row).
--
-- Idempotent DDL (CREATE ... IF NOT EXISTS). Columns mirror the factory
-- `readModel.courtRow` builder and tableMeta.ts EXACTLY. Fine-grained fact (no
-- updated_at; rows are replaced wholesale on re-projection).
--
-- FK court -> query_venues ON DELETE CASCADE. The read model does not delete the
-- venues row on DELETE_VENUE (it only drops the tournament_venues link — venues may
-- be shared), so courts persist with their venue; they are cleaned up only if the
-- venue row itself is ever removed.

CREATE TABLE IF NOT EXISTS query_courts (
  court_id         text PRIMARY KEY,
  venue_id         text NOT NULL REFERENCES query_venues(venue_id) ON DELETE CASCADE,
  tournament_id    text,
  provider_id      text,
  court_name       text,
  indoor_outdoor   text,          -- INDOOR | OUTDOOR
  surface_category text,          -- HARD | CLAY | GRASS | CARPET | ...
  surface_type     text,
  latitude         text,
  longitude        text
);
CREATE INDEX IF NOT EXISTS query_courts_venue_idx      ON query_courts (venue_id);
CREATE INDEX IF NOT EXISTS query_courts_tournament_idx ON query_courts (tournament_id);

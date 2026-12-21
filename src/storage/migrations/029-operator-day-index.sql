-- Migration 028 owns placement, the projection marker and the tournament clock.
-- Narrow the ordered day read to the requested date within one tournament.
CREATE INDEX IF NOT EXISTS idx_query_match_ups_operator_day
  ON query_match_ups (tournament_id, scheduled_date, match_up_id);

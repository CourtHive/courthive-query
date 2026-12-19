-- 014-round-segment-columns.sql
--
-- `round_segment integer` could never hold what the producer sent. A round's segment
-- is a PAIR — "segment 2 of 3" — and factory assigned the whole
-- `{ segmentsCount, segmentNumber }` object to the column. Postgres rejected every
-- such row with `invalid input syntax for type integer`.
--
-- That made it data LOSS rather than a missing value: the scheduling plan re-projects
-- as delete-by-tournament THEN re-insert, the delete succeeded, the insert was
-- rejected, and the consumer's skip-and-surface advanced the cursor past it. Every
-- segmented round was removed from this table and never restored, while
-- /health/projection stayed green — the delete succeeded, so lag never rose.
--
-- Two scalar columns, so the pair is preserved and both halves stay queryable
-- ("which rounds are split", "how many segments"). Storing only segmentNumber would
-- discard the denominator; jsonb would keep the shape but lose the querying.
--
-- Safe to drop the old column outright: no row carrying a segment ever inserted
-- successfully, so there is nothing in it to migrate.

ALTER TABLE query_scheduling_profile ADD COLUMN IF NOT EXISTS round_segment_number integer;
ALTER TABLE query_scheduling_profile ADD COLUMN IF NOT EXISTS round_segments_count integer;
ALTER TABLE query_scheduling_profile DROP COLUMN IF EXISTS round_segment;

-- "Which rounds in this plan are segmented" is the query this exists to answer.
CREATE INDEX IF NOT EXISTS query_scheduling_profile_segment_idx
  ON query_scheduling_profile (tournament_id, round_segment_number)
  WHERE round_segment_number IS NOT NULL;

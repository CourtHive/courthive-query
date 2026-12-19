-- 005-runtime-state-column.sql
-- Rename the generic envelope column `history_meta` → `runtime_state`.
-- It now carries the sport-agnostic RUNTIME ENVELOPE — the client-owned snapshot
-- needed to resume a matchUp on a fresh device (engine state, clock remainders,
-- timeouts, competition profile, format-specific runtime). Not specific to one
-- format: any timed format shapes its own envelope. Stored opaquely; distinct
-- from the relay-fed `points` stream.
--
-- Idempotent: only renames if the old column is still present.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'match_up_point_history' AND column_name = 'history_meta'
  ) THEN
    ALTER TABLE match_up_point_history RENAME COLUMN history_meta TO runtime_state;
  END IF;
END $$;

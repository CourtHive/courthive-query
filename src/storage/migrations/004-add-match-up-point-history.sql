-- 004-add-match-up-point-history.sql
-- Durable per-matchUp POINT-BY-POINT history — a SOURCE table, NOT a projection.
--
-- ⚠ SOURCE, not read-model. Unlike the `query_*` tables (rebuildable projections
-- flattened from the CODES record via the projection consumer), point-by-point
-- history exists NOWHERE ELSE: CODES strips it, CFS never stores it. It is written
-- by the score-relay (per-point ingest) and, once gone, is unrecoverable. Therefore:
--   • it is NOT `query_`-prefixed (that prefix denotes disposable projections);
--   • it is NOT in projection/tableMeta.ts TABLE_META, so the consumer never writes it;
--   • it is NEVER swept by the read-model rebuild or the retention prune.
-- It co-locates in the shared `courthive` DB so it JOINs `query_match_ups` on
-- match_up_id ("this matchUp + its points" in one query). courthive-query owns it.
--
-- Idempotent DDL (CREATE ... IF NOT EXISTS) — the runner may re-apply safely.

CREATE TABLE IF NOT EXISTS match_up_point_history (
  match_up_id         text PRIMARY KEY,
  parent_match_up_id  text,              -- generic tie/team parent (nullable; not format-specific)
  tournament_id       text NOT NULL,
  event_id            text,
  draw_id             text,
  match_up_format     text,
  provenance          text NOT NULL DEFAULT 'official',  -- 'official' | 'crowd-promoted'
  version             integer NOT NULL DEFAULT 1,        -- optimistic concurrency (full replace)
  points              jsonb NOT NULL DEFAULT '[]'::jsonb, -- array of factory `Point` (append-per-point)
  history_meta        jsonb,             -- substitutions[], clock snapshots, format extras
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS match_up_point_history_tournament_idx ON match_up_point_history (tournament_id);
CREATE INDEX IF NOT EXISTS match_up_point_history_updated_at_idx ON match_up_point_history (updated_at DESC);

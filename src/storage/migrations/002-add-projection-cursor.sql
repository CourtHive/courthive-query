-- 002-add-projection-cursor.sql
-- The consumer's durable watermark over the CFS-written `projection_queue`
-- outbox (created + written by competition-factory-server migration 039).
--
-- Single writer per table: CFS owns/writes projection_queue; courthive-query
-- owns/writes THIS cursor. The consumer drains rows with seq > last_seq in
-- order, applies them idempotently to the read tables, then advances last_seq —
-- so a restart resumes exactly where it left off (idempotent re-apply covers the
-- crash window between apply and cursor-advance).
--
-- projection_queue itself is intentionally NOT created here — CFS is its DDL
-- owner. The consumer tolerates its absence (skips quietly until CFS creates it).

CREATE TABLE IF NOT EXISTS query_projection_cursor (
  consumer_id text PRIMARY KEY,
  last_seq    bigint NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

INSERT INTO query_projection_cursor (consumer_id) VALUES ('default') ON CONFLICT DO NOTHING;

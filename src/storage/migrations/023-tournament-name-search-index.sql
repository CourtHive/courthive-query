-- 023-tournament-name-search-index.sql
--
-- A trigram index for the public tournament search's NAME predicate.
--
-- ── WHY, MEASURED RATHER THAN ASSUMED ────────────────────────────────────────
--
-- `tournament_name ILIKE '%…%'` cannot use a btree index, so it is a sequential scan of
-- query_tournaments. Measured on a production-sized table (~50k rows, average name 47 characters):
--
--   with the published gate selective (177 published rows):   10 ms
--   with the gate NOT selective — the post-rebuild shape:    107 ms  (seq scan, 138 matches)
--
-- The second number is the one that matters: once `published` carries the factory's full roll-up,
-- nearly every row passes the gate, so the name predicate is what does the work, and its cost grows
-- with the corpus. A GIN trigram index turns that scan into an index lookup.
--
-- ── WHY pg_trgm IS SAFE TO CREATE HERE ───────────────────────────────────────
--
-- `pg_trgm` is a TRUSTED extension (every available version reports trusted = t),
-- so a non-superuser with CREATE on the database may install it — which the service role has
-- (`has_database_privilege(current_user, current_database(), 'CREATE')` = true, measured the same day).
-- The migration runner therefore does not need elevated rights.
--
-- gin_trgm_ops serves ILIKE '%x%' AND the equivalent case-insensitive LIKE; it does not serve
-- prefix-anchored btree lookups, which nothing here issues.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS query_tournaments_name_trgm_idx
  ON query_tournaments USING gin (tournament_name gin_trgm_ops);

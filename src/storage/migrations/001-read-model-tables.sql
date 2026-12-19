-- 001-read-model-tables.sql
-- The flattened read-model (CQRS read-side). CODES/TODS records are the source
-- of truth; these tables are DISPOSABLE, rebuildable projections. Populated by
-- the queue consumer applying per-row deltas that CFS subscription handlers
-- enqueue on mutation (never re-projected).
--
-- Idempotent DDL (CREATE ... IF NOT EXISTS) so the runner is safe to re-apply.
-- Owned by courthive-query; tracked in its own `query_schema_migrations` under a
-- distinct advisory lock (separate from CFS's runner on the shared DB).
--
-- ⚠ NAMING: every read-model table is `query_`-prefixed. The shared `courthive`
-- DB already contains CFS's own `public.tournaments` (tournament-RECORD storage,
-- a `data JSONB NOT NULL` blob) — an unprefixed read-model `tournaments` would
-- silently collide with it (CREATE IF NOT EXISTS no-ops onto CFS's table and the
-- consumer's upserts fail the `data` NOT NULL constraint). The `query_` prefix
-- isolates this service's tables from CFS's and from any future collision. CFS's
-- projection outbox emits SCHEMA-AGNOSTIC logical table names (`tournaments`,
-- `match_ups`, …); the consumer maps logical → physical (`query_<name>`).

-- ── FACT: query_tournaments ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS query_tournaments (
  tournament_id   text PRIMARY KEY,
  tournament_name text,
  provider_id     text,          -- tenant boundary (parentOrganisation.organisationId)
  start_date      date,
  end_date        date,
  city            text,
  updated_at      timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS query_tournaments_provider_idx ON query_tournaments (provider_id);

-- ── FACT: query_match_ups (STANDARD | TIE | RUBBER) ──────────────────────────
CREATE TABLE IF NOT EXISTS query_match_ups (
  match_up_id         text PRIMARY KEY,
  tournament_id       text NOT NULL REFERENCES query_tournaments(tournament_id) ON DELETE CASCADE,
  provider_id         text,
  parent_match_up_id  text,      -- rubber -> its TEAM/tie matchUp (dual-match nesting)
  collection_id       text,      -- tie collection (factory collectionId)
  collection_position int,
  match_up_level      text,      -- STANDARD | TIE | RUBBER
  draw_id             text,
  event_id            text,
  structure_id        text,
  venue_id            text,      -- MatchUp.venueId (object-level venue link)
  event_type          text,      -- SINGLES | DOUBLES | TEAM
  round_name          text,
  round_number        int,
  match_up_status     text,      -- incl. BYE/WALKOVER/DEFAULTED/RETIRED/DEAD_RUBBER/NOT_PLAYED
  winning_side        int,
  score_string        text,      -- winner-perspective; identical rule in both projection paths
  tie_value           numeric,   -- TEAM/tie collection weighting (TieFormat); NULL for STANDARD
  scheduled_date      date,
  published           boolean,   -- projected under usePublishState:true; visibility, not silent omission
  updated_at          timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS query_match_ups_tournament_idx ON query_match_ups (tournament_id);
CREATE INDEX IF NOT EXISTS query_match_ups_provider_idx   ON query_match_ups (provider_id);
CREATE INDEX IF NOT EXISTS query_match_ups_parent_idx     ON query_match_ups (parent_match_up_id);
CREATE INDEX IF NOT EXISTS query_match_ups_venue_idx      ON query_match_ups (venue_id);

-- ── FACT: query_match_up_competitors — PER-INDIVIDUAL grain ──────────────────
-- doubles = 2 rows/side (pair id + each individual + each person); TEAM side =
-- the team row; rubber competitor rows carry the team_id of their dual.
-- person_id is populated ONLY when personId != participantId (a real canonical
-- person; equal ids are synthetic/local — leave NULL, link_source='unresolved').
CREATE TABLE IF NOT EXISTS query_match_up_competitors (
  match_up_id               text NOT NULL REFERENCES query_match_ups(match_up_id) ON DELETE CASCADE,
  side_number               int  NOT NULL,   -- 1 | 2
  competitor_index          int  NOT NULL,   -- 0 (singles/team) | 0,1 (doubles)
  participant_type          text,            -- INDIVIDUAL | PAIR | TEAM
  side_participant_id       text,            -- the side's participantId (pair/team/individual)
  individual_participant_id text,            -- the human's participantId (== side id for singles)
  person_id                 text,            -- canonical; NULL when personId == participantId
  link_source               text,            -- canonical | federationId | name+dob | unresolved
  team_id                   text,            -- set on rubber + team rows (enables GROUP BY team_id)
  provider_id               text,
  participant_name          text,
  PRIMARY KEY (match_up_id, side_number, competitor_index)
);
CREATE INDEX IF NOT EXISTS query_muc_person_idx          ON query_match_up_competitors (person_id);
CREATE INDEX IF NOT EXISTS query_muc_provider_person_idx ON query_match_up_competitors (provider_id, person_id);
CREATE INDEX IF NOT EXISTS query_muc_team_idx            ON query_match_up_competitors (team_id);

-- ── FACT: query_entries — participation != matchUps ──────────────────────────
-- alternates / withdrawn / first-round BYE / un-drawn round-robin are entered
-- but have no matchUp. "My participation" = entries UNION matchUps.
CREATE TABLE IF NOT EXISTS query_entries (
  tournament_id  text NOT NULL REFERENCES query_tournaments(tournament_id) ON DELETE CASCADE,
  event_id       text NOT NULL,
  participant_id text NOT NULL,
  person_id      text,
  provider_id    text,
  entry_status   text,          -- ACCEPTED | ALTERNATE | WITHDRAWN | ...
  PRIMARY KEY (tournament_id, event_id, participant_id)
);
CREATE INDEX IF NOT EXISTS query_entries_person_idx ON query_entries (person_id);

-- ── DIMENSION-ish: query_venues (projected from tournamentRecord.venues[]) + link ──
-- v1 projects venue attributes straight from records so "tournaments at venue X"
-- is a SQL join now. Canonical dedup of the same physical venue across
-- tournaments (facilityId / courthive-venues) is a later refinement.
CREATE TABLE IF NOT EXISTS query_venues (
  venue_id     text PRIMARY KEY,
  venue_name   text,
  facility_id  text,          -- future canonical-venue seam
  address      text,
  updated_at   timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS query_tournament_venues (
  tournament_id text NOT NULL REFERENCES query_tournaments(tournament_id) ON DELETE CASCADE,
  venue_id      text NOT NULL,
  PRIMARY KEY (tournament_id, venue_id)
);
CREATE INDEX IF NOT EXISTS query_tournament_venues_venue_idx ON query_tournament_venues (venue_id);

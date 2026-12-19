-- 018-add-query-tournament-discovery.sql
--
-- The discovery projection: one denormalised row per tournament, for faceted search
-- ("what can I play, near me, that I am eligible for").
--
-- THE FIRST AGGREGATE TABLE IN THE READ MODEL. Every other query_* fact is 1:1 with a
-- source object; this one summarises a tournament AND its events, because the questions
-- it answers are asked of the tournament while the answers live on the events. That is
-- why the producer emits it for the union of every tournament its intent batch touched
-- rather than on a specific mutation: an aggregate belongs to no single entity, so
-- attributing it to one would stale it the first time a seventh mutation was added.
--
-- Rows are produced by the factory's `readModel.tournamentDiscoveryRow()` — the SAME
-- builder `cast()` uses — so the incremental and rebuild paths cannot diverge.
--
-- ── WHAT IS DELIBERATELY ABSENT ──────────────────────────────────────────────
--
-- No `registration_state` column. "open" / "closing within a week" / "closed" is a
-- function of NOW, and the producer is a pure projection with no clock, so a stored
-- state would be wrong from the moment nothing re-ran it. `entries_open` / `entries_close`
-- are the FACTS; state is derived at read time. This mirrors the call the projection
-- already made for visibility, where `published` + `embargo` are stored and gated on read
-- "never a stale stored boolean".
--
-- ── WHY THE FEE COLUMNS ARE ALL-OR-NOTHING ───────────────────────────────────
--
-- fee_min / fee_max / fee_currency / fee_unit are written together or left NULL together.
-- A fee whose scale cannot be read, or fees spanning denominations, yield NO range — a
-- partial range is a wrong answer wearing a number, and a min/max taken across currencies
-- compares figures that are not comparable. The producer enforces this; the schema simply
-- does not pretend a partial range is meaningful.
--
-- ── SCOPE vs GRADE ───────────────────────────────────────────────────────────
--
-- tournament_level is ORGANISATIONAL SCOPE (CLUB / DISTRICT / REGIONAL / NATIONAL /
-- INTERNATIONAL). level_system + level_value are the competitive GRADE
-- ({system: 'NATIONAL-ASSOC', value: 'Level 5 Open'}). Two different facets — "show me national
-- events" and "show me Level 5 events" are separate questions — so they are separate
-- columns rather than one overloaded one.

-- ── FACT: query_tournament_discovery ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS query_tournament_discovery (
  tournament_id    text PRIMARY KEY REFERENCES query_tournaments(tournament_id) ON DELETE CASCADE,
  provider_id      text,          -- tenant boundary (parentOrganisation.organisationId)

  -- Denormalised from query_tournaments ON PURPOSE: date range is the hottest facet, and
  -- a discovery index that must join to filter on it is not an index.
  start_date       date,
  end_date         date,

  -- Geo, from the primary venue. Numeric because CODES types latitude/longitude as
  -- `string | number` and both forms occur; a column holding two representations of a
  -- coordinate cannot be indexed on it.
  latitude         double precision,
  longitude        double precision,
  venue_name       text,
  city             text,
  state            text,
  country_code     text,

  tournament_level text,          -- organisational SCOPE
  level_system     text,          -- competitive GRADE: the tier system
  level_value      text,          -- competitive GRADE: the tier value
  recognition      text,          -- what the body asserts (SANCTIONED | UNSANCTIONED | …)
  decision         text,          -- did the application succeed (APPROVED | DENIED | …)
  ranking_eligible boolean,       -- nullable: unknown is not the same as false

  entries_open     timestamptz,
  entries_close    timestamptz,

  fee_min          numeric,
  fee_max          numeric,
  fee_currency     text,
  fee_unit         text,          -- MINOR | MAJOR — never inferred from magnitude

  -- Facet aggregates over the tournament's events.
  event_count      int NOT NULL DEFAULT 0,
  category_types   text[],
  genders          text[],
  age_codes        text[],
  rating_types     text[],

  cancelled_at     timestamptz,   -- a cancelled tournament is struck through, never dropped

  updated_at       timestamptz DEFAULT now()
);

-- Provider scoping is the tenant boundary every read filters on first.
CREATE INDEX IF NOT EXISTS query_tournament_discovery_provider_idx
  ON query_tournament_discovery (provider_id);

-- The date-range facet, which every calendar query leads with.
CREATE INDEX IF NOT EXISTS query_tournament_discovery_dates_idx
  ON query_tournament_discovery (start_date, end_date);

-- "What is still open" — a range scan over a stored date, which is why no derived
-- registration_state column exists to index instead.
CREATE INDEX IF NOT EXISTS query_tournament_discovery_entries_close_idx
  ON query_tournament_discovery (entries_close);

-- Level faceting, scoped by provider because the facet lists are per-tenant.
CREATE INDEX IF NOT EXISTS query_tournament_discovery_level_idx
  ON query_tournament_discovery (provider_id, level_system, level_value);

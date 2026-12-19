-- 018-entries-team-identity.sql
--
-- Give the ENTRIES fact a durable TEAM identity, so "this programme's season" is
-- answerable from entries alone.
--
-- ── WHY ENTRIES AND NOT COMPETITORS ──────────────────────────────────────────
--
-- A team's season is read today from `query_match_up_competitors.team_id`, which
-- means a fixture becomes visible only once its matchUps are PROJECTED and, for
-- the public route, PUBLISHED. A college dual that has been entered but not yet
-- played, or whose matchUps are unpublished, is therefore invisible — and that is
-- not a corner case: measured against a full college-dual corpus, `/programs`
-- returned 0 programs and a team's `/duals` returned 0 duals while the same question
-- answered from the tournament records returned a full season.
--
-- Entries are the earlier and more complete fact: a competitor is entered before
-- it plays, and the entries row exists whether or not a matchUp ever does. That is
-- the same reason this table already carries `person_id` — "my participation" is
-- entries UNION matchUps, per the comment on the original table.
--
-- ── WHY NOT REUSE `participant_id` ───────────────────────────────────────────
--
-- `participant_id` is TOURNAMENT-LOCAL. The same programme carries a different one
-- in every record it appears in, so a season keyed on it would be exactly one
-- fixture long for every team — a plausible-looking answer that is wrong with
-- nothing to signal it. `team_id` here is the id an organisation ISSUED for that
-- team (factory `participantOtherIds`), which is stable across records by
-- construction, and `organisation_id` records WHICH body issued it because an
-- issued id is unique only within its issuer.
--
-- ⚠️ `query_match_up_competitors.team_id` uses a DIFFERENT rule —
-- `participant.teamId ?? participantId` — which falls back to the local id. The
-- two coincide wherever a producer sets `participantId` to the issued id (the
-- college-dual corpus does) and diverge elsewhere. This migration does not change
-- that column; reconciling the two id spaces is its own piece of work.
--
-- Both columns are NULLABLE and populated only for TEAM entries by a factory
-- release that ships after this migration. Existing rows stay NULL until the
-- tournament is next projected, so nothing here needs a backfill to be correct —
-- it needs one to be COMPLETE, which is an offline job, never a route.

ALTER TABLE query_entries ADD COLUMN IF NOT EXISTS team_id text;
ALTER TABLE query_entries ADD COLUMN IF NOT EXISTS organisation_id text;

-- The read path: "every tournament this team entered", which is the whole point of
-- the column. Partial, because only TEAM entries carry it and the index should not
-- pay for the individual entries that dominate the table.
CREATE INDEX IF NOT EXISTS query_entries_team_idx
  ON query_entries (team_id) WHERE team_id IS NOT NULL;

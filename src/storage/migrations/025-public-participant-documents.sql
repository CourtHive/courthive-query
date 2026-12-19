-- 025-public-participant-documents.sql
--
-- Public participant documents, the view that decides who may see them, and the database role
-- that public reads run as.
--
-- ── THE DOCUMENTS ────────────────────────────────────────────────────────────
--
-- One row per competitor per tournament, written by the projection consumer from a span CFS's
-- Projection-Producer builds off the tournament lock. `document` is what the factory's
-- `readModel.publicParticipantDocuments` emits under the privacy policy attached to the record,
-- so it already holds only what may be shown. `policy_hash` names that policy. A tournament's
-- documents are replaced as one span (`snapshot_begin` with `tables: ['public_participants']`),
-- so a removed participant's document does not survive.
--
-- Documents are built for EVERY tournament, published or not. Whether a reader may see one is
-- decided at read time, below, from the publish state the projection already holds; publishing
-- and unpublishing therefore need no rebuild.
--
-- ── THE VIEW ─────────────────────────────────────────────────────────────────
--
-- A document is visible when its tournament is publicly visible AND either the participant list
-- is published (and not embargoed) or the participant is a competitor in a publicly visible
-- matchUp. The clauses are the ones in `publicVisibility.ts`, spelled out here because a view
-- cannot call TypeScript; `publicParticipants.integration.spec` checks each branch, and the
-- clock gates are evaluated against now() so an embargo lifts with no re-projection.
-- `query_participant_publish.embargo` is ISO text (migration 011), hence its cast.
--
-- A view runs with its OWNER's privileges on the tables it reads, so the public role below is
-- granted the view and never the documents table.
--
-- ── THE ROLE ─────────────────────────────────────────────────────────────────
--
-- `courthive_query_public` is NOLOGIN. Public routes `SET LOCAL ROLE` to it inside their
-- read-only transaction, so a public read can reach only what is granted here. Column grants
-- withhold `person_id` and `link_source`: a public query that names them gets a permission
-- error, not the data. `query_entries` is not granted at all; grants are added as public routes
-- adopt the role, never by default.
--
-- Roles are cluster-wide and creating one needs CREATEROLE. This migration runs at service boot,
-- where a failure stops the service, so it creates the role only when the migrating user may.
-- Otherwise it leaves a NOTICE and the public routes refuse to serve (they cannot SET ROLE).
-- An operator then creates the role and applies the grants with:
--
--   CREATE ROLE courthive_query_public NOLOGIN;
--   GRANT courthive_query_public TO <service login> WITH INHERIT FALSE, SET TRUE;
--   SELECT query_grant_public_role();   -- as the owner of the query_* tables

CREATE TABLE IF NOT EXISTS query_public_participants (
  tournament_id   text        NOT NULL,
  participant_id  text        NOT NULL,
  policy_hash     text        NOT NULL,
  document        jsonb       NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tournament_id, participant_id)
);

CREATE OR REPLACE VIEW query_public_participants_visible AS
SELECT d.tournament_id, d.participant_id, d.policy_hash, d.document
  FROM query_public_participants d
  JOIN query_tournaments t ON t.tournament_id = d.tournament_id
 WHERE t.published = true
   AND (t.visible_from IS NULL OR t.visible_from <= now())
   AND (
         EXISTS (SELECT 1
                   FROM query_participant_publish pp
                  WHERE pp.tournament_id = d.tournament_id
                    AND pp.published = true
                    AND (pp.embargo IS NULL OR NULLIF(pp.embargo, '')::timestamptz <= now()))
      OR EXISTS (SELECT 1
                   FROM query_match_up_competitors c
                   JOIN query_match_ups m
                     ON m.tournament_id = c.tournament_id AND m.match_up_id = c.match_up_id
                  WHERE c.tournament_id = d.tournament_id
                    AND (c.side_participant_id = d.participant_id OR c.individual_participant_id = d.participant_id)
                    AND m.published = true
                    AND (m.embargo IS NULL OR m.embargo <= now()))
       );

-- Idempotent, so it can run again after an operator creates the role, or after a later migration
-- adds a column that should stay withheld (column grants never widen on their own).
CREATE OR REPLACE FUNCTION query_grant_public_role() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'courthive_query_public') THEN
    RAISE EXCEPTION 'role courthive_query_public does not exist';
  END IF;

  GRANT USAGE ON SCHEMA public TO courthive_query_public;
  GRANT SELECT ON query_public_participants_visible TO courthive_query_public;
  GRANT SELECT ON query_tournaments, query_draws, query_structures, query_match_ups, query_seeds,
                  query_projection_cursor
     TO courthive_query_public;
  GRANT SELECT (match_up_id, tournament_id, side_number, competitor_index, participant_type,
                side_participant_id, individual_participant_id, team_id, provider_id, participant_name)
     ON query_match_up_competitors TO courthive_query_public;

  -- The service's own login must be able to SET ROLE to it. INHERIT FALSE: the login never
  -- acquires these grants implicitly, only inside a public read.
  -- A role an operator created may not let this login grant itself membership; that must not
  -- stop the service from booting, so it is reported and left to the operator.
  IF NOT pg_has_role(current_user, 'courthive_query_public', 'SET') THEN
    BEGIN
      EXECUTE format('GRANT courthive_query_public TO %I WITH INHERIT FALSE, SET TRUE', current_user);
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE 'cannot grant courthive_query_public to %: run GRANT courthive_query_public TO % WITH INHERIT FALSE, SET TRUE', current_user, current_user;
    END;
  END IF;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'courthive_query_public') THEN
    IF (SELECT rolcreaterole OR rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      CREATE ROLE courthive_query_public NOLOGIN;
    ELSE
      RAISE NOTICE 'courthive_query_public not created: % lacks CREATEROLE. Public views stay off until an operator runs CREATE ROLE courthive_query_public NOLOGIN; SELECT query_grant_public_role();', current_user;
      RETURN;
    END IF;
  END IF;
  PERFORM query_grant_public_role();
END;
$$;

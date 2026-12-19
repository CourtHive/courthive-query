// The query API, against a REAL Postgres — participation and match history
// served as pure SQL over the `query_*` read-model tables.
//
// THESE TESTS ALREADY EXISTED AND NEVER RAN, behind
// `PROJECTION_CONSUMER_VERIFY=true`. See `projectionConsumer.integration.spec.ts`
// for the rest of that story and `harness.ts` for what had to be fixed before
// they could be switched on.
//
// The seed moves into `beforeAll` unchanged in content but not in kind: it used
// to open with `DELETE FROM query_tournaments WHERE tournament_id = 'qv-t1'`
// against the shared `courthive` database, and close with the same delete in
// `afterAll`. On a scratch database created and dropped by this file there is
// nothing to clean up and nothing to collide with, so both are gone.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';

import { QueryService } from '../../modules/query/query.service';
import { createScratchDatabase, Scratch } from './harness';

const PERSON = 'person-777';

describe('QueryService — the read surface, over a real read model', () => {
  let scratch: Scratch;
  let pool: Pool;
  let svc: QueryService;

  beforeAll(async () => {
    scratch = await createScratchDatabase('query');
    pool = scratch.pool;
    svc = new QueryService(pool);

    // Seed a tournament, an event entry, and a played matchUp for PERSON.
    await pool.query(
      `INSERT INTO query_tournaments (tournament_id, tournament_name, provider_id, start_date, end_date)
       VALUES ('qv-t1', 'Query Verify Open', 'PROVIDER-A', '2026-05-01', '2026-05-03')`,
    );
    await pool.query(
      `INSERT INTO query_entries (tournament_id, event_id, participant_id, person_id, provider_id, entry_status)
       VALUES ('qv-t1', 'qv-e1', 'qv-p1', $1, 'PROVIDER-A', 'ACCEPTED')`,
      [PERSON],
    );
    await pool.query(
      `INSERT INTO query_match_ups (match_up_id, tournament_id, provider_id, event_id, match_up_level, event_type, round_name, match_up_status, winning_side, score_string)
       VALUES ('qv-m1', 'qv-t1', 'PROVIDER-A', 'qv-e1', 'STANDARD', 'SINGLES', 'F', 'COMPLETED', 1, '6-2 6-2')`,
    );
    await pool.query(
      // tournament_id is part of the key since migration 022, and NOT NULL — the producer
      // has always emitted it (factory readModelRows), so a fixture without it was never
      // a faithful row.
      `INSERT INTO query_match_up_competitors (match_up_id, tournament_id, side_number, competitor_index, participant_type, side_participant_id, individual_participant_id, person_id, link_source, provider_id, participant_name)
       VALUES ('qv-m1', 'qv-t1', 1, 0, 'INDIVIDUAL', 'qv-p1', 'qv-p1', $1, 'providerId', 'PROVIDER-A', 'Query Verify Player')`,
      [PERSON],
    );
  }, 60000);

  afterAll(async () => {
    await scratch?.drop();
  });

  it('serves participation (entries ∪ matchUps) as one row with name + eventCount', async () => {
    const rows = await svc.getParticipations(PERSON);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      tournamentId: 'qv-t1',
      tournamentName: 'Query Verify Open',
      startDate: '2026-05-01',
      endDate: '2026-05-03',
      participantId: 'qv-p1',
      participantName: 'Query Verify Player',
      eventCount: 1,
    });  });

  it('serves match history for the person', async () => {
    const matches = await svc.getPersonMatches(PERSON);
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      matchUpId: 'qv-m1',
      tournamentName: 'Query Verify Open',
      eventType: 'SINGLES',
      matchUpStatus: 'COMPLETED',
      scoreString: '6-2 6-2',
      sideNumber: 1,
    });
  });

  it('returns no participation for an unknown person', async () => {
    expect(await svc.getParticipations('nobody')).toEqual([]);
  });

  /**
   * The two-tier team read. These assert the PAIR, because either alone is satisfiable by a bug:
   * an operator route that returns everything looks right until you notice the public one does too,
   * and a public route that returns nothing looks right until you notice it always does.
   *
   * `qv-t1` is deliberately UNPUBLISHED (query_match_ups.published defaults false), which is the
   * state an entire ingested corpus can be in.
   */
  describe('team participation — operator vs public', () => {
    const TEAM = 'qv-team-issued-1';

    beforeAll(async () => {
      // The team ENTERED qv-t1. No competitor row for it at all: this is the fixture shape the
      // competitor-derived public read structurally cannot see, and the reason entries carry the id.
      await pool.query(
        `INSERT INTO query_entries (tournament_id, event_id, participant_id, provider_id, entry_status, team_id, organisation_id)
         VALUES ('qv-t1', 'qv-dual', 'qv-local-team', 'PROVIDER-A', 'ACCEPTED', $1, 'ORG-C')
         ON CONFLICT DO NOTHING`,
        [TEAM],
      );
    });

    it('the OPERATOR read finds a team that only ENTERED, with no matchUps and nothing published', async () => {
      const rows = await svc.getTeamParticipations(TEAM);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ tournamentId: 'qv-t1', tournamentName: 'Query Verify Open' });
    });

    it('CONTROL — the PUBLIC read finds nothing for the same team, because nothing is published', async () => {
      expect(await svc.getTeamDuals(TEAM)).toEqual([]);
    });

    it('the operator read is still bounded — an unknown team returns nothing', async () => {
      expect(await svc.getTeamParticipations('no-such-team')).toEqual([]);
    });

    /**
     * The public read reaches an ENTRY by its ISSUED id once the tournament is public — the product
     * decision "an entry is public when its tournament is public, for ingested data".
     *
     * A separate tournament from qv-t1 on purpose: qv-t1 is the unpublished CONTROL above, and
     * publishing it in place would delete the assertion that nothing published yields nothing.
     *
     * Both disjuncts are asserted separately because in production they are not interchangeable —
     * the aggregate flag is set on a small fraction of tournaments while nearly all have publicly
     * visible matchUps without it, so a change tested only through the flag would look correct here and be
     * inert against the corpus it was written for.
     */
    describe('public read, once the tournament is public', () => {
      const TEAM2 = 'qv-team-issued-2';

      beforeAll(async () => {
        await pool.query(`DELETE FROM query_tournaments WHERE tournament_id IN ('qv-t2', 'qv-t3')`);
        await pool.query(
          `INSERT INTO query_tournaments (tournament_id, tournament_name, provider_id, start_date, end_date)
           VALUES ('qv-t2', 'Published Flag Open', 'PROVIDER-A', '2026-06-01', '2026-06-02'),
                  ('qv-t3', 'Published MatchUp Open', 'PROVIDER-A', '2026-06-10', '2026-06-11')`,
        );
        // qv-t2: the literal flag, no matchUps at all.
        await pool.query(`UPDATE query_tournaments SET published = true WHERE tournament_id = 'qv-t2'`);
        // qv-t3: no flag, but a publicly visible matchUp — the ingested-corpus shape.
        await pool.query(
          `INSERT INTO query_match_ups (match_up_id, tournament_id, provider_id, event_id, match_up_level, event_type, published)
           VALUES ('qv-m3', 'qv-t3', 'PROVIDER-A', 'qv-dual3', 'TIE', 'TEAM', true)`,
        );
        // The team ENTERED both under its issued id, and plays under a LOCAL id in qv-t3.
        await pool.query(
          `INSERT INTO query_entries (tournament_id, event_id, participant_id, provider_id, entry_status, team_id, organisation_id)
           VALUES ('qv-t2', 'qv-dual2', 'qv-local-2', 'PROVIDER-A', 'ACCEPTED', $1, 'ORG-C'),
                  ('qv-t3', 'qv-dual3', 'qv-local-3', 'PROVIDER-A', 'ACCEPTED', $1, 'ORG-C')
           ON CONFLICT DO NOTHING`,
          [TEAM2],
        );
        await pool.query(
          `INSERT INTO query_match_up_competitors (match_up_id, tournament_id, side_number, competitor_index, participant_type, side_participant_id, provider_id, participant_name, team_id)
           VALUES ('qv-m3', 'qv-t3', 1, 0, 'TEAM', 'qv-local-3', 'PROVIDER-A', 'Issued Id College', 'qv-local-3')`,
        );
      });

      afterAll(async () => {
        await pool.query(`DELETE FROM query_tournaments WHERE tournament_id IN ('qv-t2', 'qv-t3')`);
      });

      it('finds the entry when the tournament carries the published FLAG', async () => {
        const rows = await svc.getTeamDuals(TEAM2);
        expect(rows.map((r) => r.tournamentId)).toContain('qv-t2');
      });

      it('finds the entry when the tournament has a publicly visible MATCHUP but no flag', async () => {
        const rows = await svc.getTeamDuals(TEAM2);
        expect(rows.map((r) => r.tournamentId)).toContain('qv-t3');
      });

      it('names the team from its LOCAL competitor row, not from the issued id it was asked with', async () => {
        const row = (await svc.getTeamDuals(TEAM2)).find((r) => r.tournamentId === 'qv-t3');
        expect(row?.teamName).toBe('Issued Id College');
      });

      it('reports each tournament once, not once per leg', async () => {
        const ids = (await svc.getTeamDuals(TEAM2)).map((r) => r.tournamentId);
        expect(new Set(ids).size).toBe(ids.length);
      });

      it('CONTROL — an EMBARGOED matchUp does not make the entry public', async () => {
        await pool.query(
          `UPDATE query_match_ups SET embargo = now() + interval '30 days' WHERE match_up_id = 'qv-m3'`,
        );
        const ids = (await svc.getTeamDuals(TEAM2)).map((r) => r.tournamentId);
        await pool.query(`UPDATE query_match_ups SET embargo = NULL WHERE match_up_id = 'qv-m3'`);
        expect(ids).not.toContain('qv-t3');
        expect(ids).toContain('qv-t2');
      });
    });
  });

  describe('userId → personId, over the CFS-owned users table', () => {
    // This used to assert only that the query "runs without throwing", because
    // it ran against whatever the developer's `courthive` database happened to
    // contain and could not seed it. Its own comment said so. On a scratch
    // database the link can be seeded, so the resolution itself is asserted —
    // and the miss separately, which is the branch a profile page depends on
    // for a user who has never been linked to a person.
    const linkedUser = randomUUID();

    beforeAll(async () => {
      await pool.query(`INSERT INTO users (user_id, person_id) VALUES ($1, $2)`, [linkedUser, PERSON]);
    });

    it('resolves a linked user to their personId', async () => {
      expect(await svc.resolvePersonId(linkedUser)).toBe(PERSON);
    });

    it('returns null for a user with no person link', async () => {
      const unlinked = randomUUID();
      await pool.query(`INSERT INTO users (user_id, person_id) VALUES ($1, NULL)`, [unlinked]);
      expect(await svc.resolvePersonId(unlinked)).toBeNull();
    });

    it('returns null for a user that does not exist', async () => {
      expect(await svc.resolvePersonId('00000000-0000-4000-8000-000000000000')).toBeNull();
    });
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool, PoolClient } from 'pg';

import { ProjectionConsumerService } from '../../modules/projection/projection-consumer.service';
import { PUBLIC_READ_ROLE, SET_PUBLIC_READ_ROLE } from '../../modules/query/publicVisibility';
import { createScratchDatabase, Scratch } from './harness';

/**
 * Public participant documents against a real Postgres (migration 025): the role's grants, the
 * visibility view's branches, and the whole-tournament span that writes the documents.
 *
 * The harness connects as a superuser, so migration 025 creates the role here. Every read below
 * runs exactly as a public route does: inside a read-only transaction, after `SET LOCAL ROLE`.
 */

describe('public participant documents', () => {
  let scratch: Scratch;
  let pool: Pool;

  async function asPublic<T>(read: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query(SET_PUBLIC_READ_ROLE);
      return await read(client);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  }

  const visibleIds = (tournamentId: string) =>
    asPublic(async (client) => {
      const res = await client.query(
        `SELECT participant_id FROM query_public_participants_visible WHERE tournament_id = $1 ORDER BY participant_id`,
        [tournamentId],
      );
      return res.rows.map((row) => row.participant_id);
    });

  async function seedTournament(tournamentId: string, { published = true, visibleFrom = null as string | null } = {}) {
    await pool.query(
      `INSERT INTO query_tournaments (tournament_id, tournament_name, published, visible_from) VALUES ($1, $1, $2, $3)`,
      [tournamentId, published, visibleFrom],
    );
  }

  async function seedDocument(tournamentId: string, participantId: string) {
    await pool.query(
      `INSERT INTO query_public_participants (tournament_id, participant_id, policy_hash, document)
       VALUES ($1, $2, 'pp1:test', $3)`,
      [tournamentId, participantId, JSON.stringify({ participantId, participantName: participantId })],
    );
  }

  async function seedMatchUp(tournamentId: string, matchUpId: string, published: boolean, participantIds: string[]) {
    await pool.query(
      `INSERT INTO query_match_ups (tournament_id, match_up_id, draw_id, match_up_level, published)
       VALUES ($1, $2, 'd-1', 'STANDARD', $3)`,
      [tournamentId, matchUpId, published],
    );
    for (const [index, participantId] of participantIds.entries()) {
      await pool.query(
        `INSERT INTO query_match_up_competitors
           (tournament_id, match_up_id, side_number, competitor_index, participant_type, side_participant_id,
            individual_participant_id, person_id, participant_name)
         VALUES ($1, $2, $3, 0, 'INDIVIDUAL', $4, $4, $5, $4)`,
        [tournamentId, matchUpId, index + 1, participantId, `person-${participantId}`],
      );
    }
  }

  async function publishParticipants(tournamentId: string, embargo: string | null = null) {
    await pool.query(
      `INSERT INTO query_participant_publish (tournament_id, published, embargo) VALUES ($1, true, $2)`,
      [tournamentId, embargo],
    );
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('publicparticipants');
    pool = scratch.pool;
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  beforeEach(async () => {
    for (const table of [
      'query_public_participants',
      'query_participant_publish',
      'query_match_up_competitors',
      'query_match_ups',
      'query_tournaments',
    ]) {
      await pool.query(`DELETE FROM ${table}`);
    }
  });

  describe('the public role', () => {
    it('exists, and the service login can SET to it without inheriting it', async () => {
      const res = await pool.query(
        `SELECT pg_has_role(current_user, $1, 'SET') AS can_set, r.rolcanlogin
           FROM pg_roles r WHERE r.rolname = $1`,
        [PUBLIC_READ_ROLE],
      );
      expect(res.rows).toEqual([{ can_set: true, rolcanlogin: false }]);
    });

    it('cannot read person_id or link_source, and can read the public competitor columns', async () => {
      await seedTournament('t-role');
      await seedMatchUp('t-role', 'm-1', true, ['p-1']);

      const names = await asPublic((client) =>
        client.query(`SELECT participant_name FROM query_match_up_competitors WHERE tournament_id = 't-role'`),
      );
      expect(names.rows).toEqual([{ participant_name: 'p-1' }]);

      for (const column of ['person_id', 'link_source']) {
        await expect(
          asPublic((client) => client.query(`SELECT ${column} FROM query_match_up_competitors`)),
        ).rejects.toThrow(/permission denied/);
      }
      await expect(asPublic((client) => client.query(`SELECT * FROM query_match_up_competitors`))).rejects.toThrow(
        /permission denied/,
      );
    });

    it('goes red when person_id is granted (the check can fail)', async () => {
      await seedTournament('t-falsify');
      await seedMatchUp('t-falsify', 'm-1', true, ['p-1']);
      await pool.query(`GRANT SELECT (person_id) ON query_match_up_competitors TO ${PUBLIC_READ_ROLE}`);
      try {
        const res = await asPublic((client) =>
          client.query(`SELECT person_id FROM query_match_up_competitors WHERE tournament_id = 't-falsify'`),
        );
        expect(res.rows).toEqual([{ person_id: 'person-p-1' }]);
      } finally {
        await pool.query(`REVOKE SELECT (person_id) ON query_match_up_competitors FROM ${PUBLIC_READ_ROLE}`);
      }
    });

    it('cannot read the documents table or entries, only the visibility view', async () => {
      await expect(asPublic((client) => client.query(`SELECT 1 FROM query_public_participants`))).rejects.toThrow(
        /permission denied/,
      );
      await expect(asPublic((client) => client.query(`SELECT 1 FROM query_entries`))).rejects.toThrow(
        /permission denied/,
      );
      await expect(
        asPublic((client) => client.query(`SELECT 1 FROM query_public_participants_visible`)),
      ).resolves.toBeDefined();
    });

    it('re-grants idempotently', async () => {
      await pool.query('SELECT query_grant_public_role()');
      await pool.query('SELECT query_grant_public_role()');
      await expect(
        asPublic((client) => client.query(`SELECT person_id FROM query_match_up_competitors`)),
      ).rejects.toThrow(/permission denied/);
    });
  });

  describe('visibility', () => {
    beforeEach(async () => {
      await seedTournament('t-1');
      for (const participantId of ['p-listed', 'p-played', 'p-dark']) await seedDocument('t-1', participantId);
    });

    it('shows nothing for a tournament that is not published', async () => {
      await pool.query(`UPDATE query_tournaments SET published = false WHERE tournament_id = 't-1'`);
      await publishParticipants('t-1');
      expect(await visibleIds('t-1')).toEqual([]);
    });

    it('shows nothing while the tournament is withheld until a date', async () => {
      await pool.query(
        `UPDATE query_tournaments SET visible_from = now() + interval '1 day' WHERE tournament_id = 't-1'`,
      );
      await publishParticipants('t-1');
      expect(await visibleIds('t-1')).toEqual([]);
    });

    it('shows every document when the participant list is published', async () => {
      await publishParticipants('t-1');
      expect(await visibleIds('t-1')).toEqual(['p-dark', 'p-listed', 'p-played']);
    });

    it('waits for a participant-list embargo, and lifts with the clock', async () => {
      await publishParticipants('t-1', new Date(Date.now() + 86_400_000).toISOString());
      expect(await visibleIds('t-1')).toEqual([]);

      await pool.query(`UPDATE query_participant_publish SET embargo = $1 WHERE tournament_id = 't-1'`, [
        new Date(Date.now() - 60_000).toISOString(),
      ]);
      expect(await visibleIds('t-1')).toEqual(['p-dark', 'p-listed', 'p-played']);
    });

    it('without a published list, shows only competitors of publicly visible matchUps', async () => {
      await seedMatchUp('t-1', 'm-live', true, ['p-played']);
      await seedMatchUp('t-1', 'm-hidden', false, ['p-dark']);
      expect(await visibleIds('t-1')).toEqual(['p-played']);

      await pool.query(`UPDATE query_match_ups SET embargo = now() + interval '1 day' WHERE match_up_id = 'm-live'`);
      expect(await visibleIds('t-1')).toEqual([]);
    });

    it('unpublishing needs no rebuild: the documents stay and stop being visible', async () => {
      await publishParticipants('t-1');
      expect((await visibleIds('t-1')).length).toEqual(3);

      await pool.query(`DELETE FROM query_participant_publish WHERE tournament_id = 't-1'`);
      expect(await visibleIds('t-1')).toEqual([]);
      const stored = await pool.query(`SELECT count(*)::int AS n FROM query_public_participants`);
      expect(stored.rows[0].n).toEqual(3);
    });

    it('does not leak documents across tournaments', async () => {
      await seedTournament('t-2', { published: false });
      await seedDocument('t-2', 'p-listed');
      await publishParticipants('t-1');
      expect(await visibleIds('t-2')).toEqual([]);
    });
  });

  describe('the documents span', () => {
    async function enqueue(op: string, table: string, key: any, rowData: any) {
      await pool.query(
        `INSERT INTO projection_queue (tournament_id, op, table_name, row_key, row_data, topic)
         VALUES ('t-span', $1, $2, $3, $4, 'participant_documents')`,
        [op, table, JSON.stringify(key), JSON.stringify(rowData)],
      );
    }

    async function enqueueSpan(snapshotId: string, participantIds: string[]) {
      await enqueue('snapshot_begin', 'tournaments', { snapshotId }, { tables: ['public_participants'], source: 'it' });
      for (const participantId of participantIds) {
        await enqueue(
          'upsert',
          'public_participants',
          { tournament_id: 't-span', participant_id: participantId },
          {
            tournament_id: 't-span',
            participant_id: participantId,
            policy_hash: 'pp1:abc',
            document: { participantId, participantName: `Name ${participantId}`, person: { nationalityCode: 'FRA' } },
          },
        );
      }
      await enqueue('snapshot_end', 'tournaments', { snapshotId }, { deltaCount: participantIds.length });
    }

    it("replaces a tournament's documents and nothing else", async () => {
      await seedTournament('t-span');
      await seedMatchUp('t-span', 'm-1', true, ['p-a']);
      const svc = new ProjectionConsumerService(pool);

      await enqueueSpan('docs-1', ['p-a', 'p-b']);
      await svc.poll();
      let rows = await pool.query(
        `SELECT participant_id, policy_hash, document FROM query_public_participants ORDER BY participant_id`,
      );
      expect(rows.rows.map((row) => row.participant_id)).toEqual(['p-a', 'p-b']);
      expect(rows.rows[0]).toMatchObject({ policy_hash: 'pp1:abc', document: { person: { nationalityCode: 'FRA' } } });

      // p-b removed from the record: the next span must not leave its document behind
      await enqueueSpan('docs-2', ['p-a']);
      await svc.poll();
      rows = await pool.query(`SELECT participant_id FROM query_public_participants ORDER BY participant_id`);
      expect(rows.rows.map((row) => row.participant_id)).toEqual(['p-a']);

      // the span's purge scope is the documents table only
      const matchUps = await pool.query(
        `SELECT count(*)::int AS n FROM query_match_ups WHERE tournament_id = 't-span'`,
      );
      expect(matchUps.rows[0].n).toEqual(1);
      expect((await svc.getStatus()).lastError).toBeNull();
    });
  });
});

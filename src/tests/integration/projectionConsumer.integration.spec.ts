// The projection consumer, against a REAL Postgres — the write path that turns
// CFS's `projection_queue` outbox into this service's read-model tables.
//
// THESE TESTS ALREADY EXISTED AND NEVER RAN. They sat behind
// `PROJECTION_CONSUMER_VERIFY=true` and were skipped on every CI run since they
// were written: 16 tests across two files, counted as skipped on `main`. That
// was the gap here — not an absence of database-backed evidence, but evidence
// nobody ever collected.
//
// What changed, beyond deleting the gate:
//
//   * a SCRATCH DATABASE per spec file (see `harness.ts`), where this used to
//     default to `PG_DATABASE || 'courthive'` — the developer's real shared
//     database — and then `DELETE FROM query_tournaments` in a `beforeEach`;
//   * the FULL migration chain through `MigrationRunnerService`, the runner
//     production uses, where this used to hand-apply `001` and `002` out of
//     nineteen and assert against a subset of the schema that could drift.
//
// The assertions themselves are unchanged. They were the good part.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

import { ProjectionConsumerService } from '../../modules/projection/projection-consumer.service';
import { createScratchDatabase, Scratch } from './harness';

describe('ProjectionConsumerService — drains the CFS outbox into the read model', () => {
  let scratch: Scratch;
  let pool: Pool;

  beforeAll(async () => {
    scratch = await createScratchDatabase('projection');
    pool = scratch.pool;
  }, 60000);

  afterAll(async () => {
    await scratch?.drop();
  });

  // Safe now in a way it was not before: every DELETE below runs against a
  // database this file created and will drop, not against the shared
  // `courthive` one these statements used to target by default.
  beforeEach(async () => {
    // RESTART IDENTITY, not a bare DELETE: each test starts its consumer at cursor 0,
    // and a sequence left at the previous test's high-water mark would put a run of
    // missing seqs below the first row — which the seq-gap guard rightly holds on.
    await pool.query('TRUNCATE projection_queue RESTART IDENTITY');
    await pool.query('DELETE FROM query_match_up_competitors');
    await pool.query('DELETE FROM query_match_ups');
    await pool.query('DELETE FROM query_entries');
    await pool.query('DELETE FROM query_tournaments');
    await pool.query(`UPDATE query_projection_cursor SET last_seq = 0 WHERE consumer_id = 'default'`);
  });

  async function enqueue(op: string, table: string, key: any, rowData: any, tournamentId = 'tv-1') {
    await pool.query(
      `INSERT INTO projection_queue (tournament_id, op, table_name, row_key, row_data, topic)
       VALUES ($1, $2, $3, $4, $5, 'verify')`,
      [tournamentId, op, table, JSON.stringify(key), rowData === null ? null : JSON.stringify(rowData)],
    );
  }

  it('drains upserts into the read tables and advances the cursor', async () => {
    await enqueue(
      'upsert',
      'tournaments',
      { tournament_id: 'tv-1' },
      {
        tournament_id: 'tv-1',
        tournament_name: 'Verify Open',
        provider_id: 'PROVIDER-A',
        start_date: '2026-05-01',
        end_date: '2026-05-03',
        city: 'Town',
      },
    );
    await enqueue(
      'upsert',
      'match_ups',
      { tournament_id: 'tv-1', match_up_id: 'mv-1' },
      {
        match_up_id: 'mv-1',
        tournament_id: 'tv-1',
        provider_id: 'PROVIDER-A',
        match_up_level: 'STANDARD',
        event_type: 'SINGLES',
        match_up_status: 'COMPLETED',
        winning_side: 1,
        score_string: '6-2 6-2',
        published: false,
      },
    );
    await enqueue(
      'upsert',
      'match_up_competitors',
      { tournament_id: 'tv-1', match_up_id: 'mv-1', side_number: 1, competitor_index: 0 },
      {
        match_up_id: 'mv-1',
        tournament_id: 'tv-1',
        side_number: 1,
        competitor_index: 0,
        participant_type: 'INDIVIDUAL',
        side_participant_id: 'pv-1',
        individual_participant_id: 'pv-1',
        person_id: '1001',
        link_source: 'providerId',
        provider_id: 'PROVIDER-A',
        participant_name: 'Verify Player',
      },
    );

    // `poll()` directly, NOT `onModuleInit()`.
    //
    // The first thing running this spec found: `onModuleInit` fires
    // `void this.poll()` without awaiting it — correct for boot, since a drain
    // must not block startup — and then starts a `setInterval`. So the old
    // `await onModuleInit(); await poll();` awaited neither drain: the first was
    // fire-and-forget, and the second returned immediately on `poll`'s
    // `if (this.running) return` guard because the first was still in flight.
    // The assertions then ran against an undrained queue. It passed or failed on
    // timing, which is what "opt-in and never run" hides. `poll()` is the drain,
    // and awaiting it is the whole of what this test needs.
    const svc = new ProjectionConsumerService(pool);
    await svc.poll();

    const t = await pool.query('SELECT tournament_name, provider_id FROM query_tournaments WHERE tournament_id = $1', [
      'tv-1',
    ]);
    expect(t.rows[0]).toMatchObject({ tournament_name: 'Verify Open', provider_id: 'PROVIDER-A' });
    const m = await pool.query('SELECT score_string, event_type FROM query_match_ups WHERE match_up_id = $1', ['mv-1']);
    expect(m.rows[0]).toMatchObject({ score_string: '6-2 6-2', event_type: 'SINGLES' });
    const c = await pool.query(
      'SELECT person_id, participant_name FROM query_match_up_competitors WHERE match_up_id = $1',
      ['mv-1'],
    );
    expect(c.rows[0]).toMatchObject({ person_id: '1001', participant_name: 'Verify Player' });

    const cursor = await pool.query(`SELECT last_seq FROM query_projection_cursor WHERE consumer_id = 'default'`);
    expect(Number(cursor.rows[0].last_seq)).toBeGreaterThan(0);

    // the flagship query works: a person's participation as pure SQL
    const participation = await pool.query(
      `SELECT t.tournament_name, m.score_string FROM query_match_up_competitors mc
         JOIN query_match_ups m ON m.match_up_id = mc.match_up_id
         JOIN query_tournaments t ON t.tournament_id = m.tournament_id
        WHERE mc.person_id = $1`,
      ['1001'],
    );
    expect(participation.rows).toHaveLength(1);
    expect(participation.rows[0].tournament_name).toBe('Verify Open');
  });

  it('applies a partial slim match_ups update without clobbering existing columns', async () => {
    await enqueue('upsert', 'tournaments', { tournament_id: 'tv-1' }, { tournament_id: 'tv-1', tournament_name: 'T' });
    await enqueue(
      'upsert',
      'match_ups',
      { match_up_id: 'mv-2' },
      {
        match_up_id: 'mv-2',
        tournament_id: 'tv-1',
        draw_id: 'dv-1',
        event_type: 'SINGLES',
        match_up_status: 'IN_PROGRESS',
      },
    );
    await enqueue(
      'upsert',
      'match_ups',
      { match_up_id: 'mv-2' },
      {
        match_up_id: 'mv-2',
        tournament_id: 'tv-1',
        match_up_status: 'COMPLETED',
        winning_side: 2,
        score_string: '4-6 6-3 6-4',
      },
    );

    const svc = new ProjectionConsumerService(pool);
    await svc.poll();

    const m = await pool.query(
      'SELECT draw_id, event_type, match_up_status, winning_side FROM query_match_ups WHERE match_up_id = $1',
      ['mv-2'],
    );
    expect(m.rows[0]).toMatchObject({
      draw_id: 'dv-1', // preserved from the first upsert
      event_type: 'SINGLES', // preserved
      match_up_status: 'COMPLETED', // updated by the slim result
      winning_side: 2,
    });
  });

  it('applies a person-claim update: stamps person_id on competitors + entries by participant', async () => {
    await enqueue('upsert', 'tournaments', { tournament_id: 'tv-1' }, { tournament_id: 'tv-1', tournament_name: 'T' });
    await enqueue(
      'upsert',
      'match_ups',
      { tournament_id: 'tv-1', match_up_id: 'mv-4' },
      { match_up_id: 'mv-4', tournament_id: 'tv-1' },
    );
    // competitor + entry initially carry a provider personId (or null)
    await enqueue(
      'upsert',
      'match_up_competitors',
      { tournament_id: 'tv-1', match_up_id: 'mv-4', side_number: 1, competitor_index: 0 },
      {
        match_up_id: 'mv-4',
        tournament_id: 'tv-1',
        side_number: 1,
        competitor_index: 0,
        individual_participant_id: 'pa-claim',
        person_id: null,
        link_source: 'unresolved',
      },
    );
    await enqueue(
      'upsert',
      'entries',
      { tournament_id: 'tv-1', event_id: 'ev-1', participant_id: 'pa-claim' },
      {
        tournament_id: 'tv-1',
        event_id: 'ev-1',
        participant_id: 'pa-claim',
        person_id: null,
      },
    );
    // the self-claim: an update-by-participant stamping the canonical personId
    await enqueue(
      'update',
      'match_up_competitors',
      { individual_participant_id: 'pa-claim' },
      { person_id: 'canon-42', link_source: 'canonical' },
    );
    await enqueue(
      'update',
      'entries',
      { tournament_id: 'tv-1', participant_id: 'pa-claim' },
      { person_id: 'canon-42' },
    );

    const svc = new ProjectionConsumerService(pool);
    await svc.poll();

    const c = await pool.query(
      'SELECT person_id, link_source FROM query_match_up_competitors WHERE individual_participant_id = $1',
      ['pa-claim'],
    );
    expect(c.rows[0]).toMatchObject({ person_id: 'canon-42', link_source: 'canonical' });
    const e = await pool.query('SELECT person_id FROM query_entries WHERE participant_id = $1', ['pa-claim']);
    expect(e.rows[0].person_id).toBe('canon-42');
  });

  it('applies a delete-by-draw and cascades to competitors', async () => {
    await enqueue('upsert', 'tournaments', { tournament_id: 'tv-1' }, { tournament_id: 'tv-1', tournament_name: 'T' });
    await enqueue(
      'upsert',
      'match_ups',
      { match_up_id: 'mv-3' },
      { match_up_id: 'mv-3', tournament_id: 'tv-1', draw_id: 'dv-9' },
    );
    await enqueue(
      'upsert',
      'match_up_competitors',
      { match_up_id: 'mv-3', side_number: 1, competitor_index: 0 },
      {
        match_up_id: 'mv-3',
        side_number: 1,
        competitor_index: 0,
        person_id: '2002',
      },
    );
    let svc = new ProjectionConsumerService(pool);
    await svc.poll();
    expect((await pool.query('SELECT 1 FROM query_match_ups WHERE match_up_id = $1', ['mv-3'])).rows).toHaveLength(1);

    await enqueue('delete', 'match_ups', { draw_id: 'dv-9' }, null);
    svc = new ProjectionConsumerService(pool);
    await svc.poll();

    expect((await pool.query('SELECT 1 FROM query_match_ups WHERE match_up_id = $1', ['mv-3'])).rows).toHaveLength(0);
    // competitor cascaded via FK ON DELETE CASCADE
    expect(
      (await pool.query('SELECT 1 FROM query_match_up_competitors WHERE match_up_id = $1', ['mv-3'])).rows,
    ).toHaveLength(0);
  });

  // The change guard, in the database: a delta that repeats what a row already holds writes no new row version (xmin
  // stays) and does not move updated_at. A real change still lands.
  it('a repeated upsert or update writes nothing; a changed one still lands', async () => {
    const row = { tournament_id: 'tv-1', tournament_name: 'Verify Open', provider_id: 'PROVIDER-A' };
    const competitor = {
      match_up_id: 'mv-9',
      tournament_id: 'tv-1',
      side_number: 1,
      competitor_index: 0,
      participant_type: 'INDIVIDUAL',
      side_participant_id: 'pv-9',
      individual_participant_id: 'pv-9',
      participant_name: 'Same Name',
    };
    const matchUp = { match_up_id: 'mv-9', tournament_id: 'tv-1', match_up_level: 'STANDARD', published: false };
    await enqueue('upsert', 'tournaments', { tournament_id: 'tv-1' }, row);
    await enqueue('upsert', 'match_ups', { match_up_id: 'mv-9' }, matchUp);
    await enqueue('upsert', 'match_up_competitors', {}, competitor);
    const svc = new ProjectionConsumerService(pool);
    await svc.poll();

    const version = async () =>
      (
        await pool.query(
          `SELECT t.xmin::text AS t_xmin, t.updated_at::text AS t_updated, c.xmin::text AS c_xmin
           FROM query_tournaments t, query_match_up_competitors c
           WHERE t.tournament_id = 'tv-1' AND c.match_up_id = 'mv-9'`,
        )
      ).rows[0];
    const before = await version();

    // the same tournaments row again, and a name update that changes nothing
    await enqueue('upsert', 'tournaments', { tournament_id: 'tv-1' }, row);
    await enqueue(
      'update',
      'match_up_competitors',
      { tournament_id: 'tv-1', individual_participant_id: 'pv-9' },
      { participant_name: 'Same Name' },
    );
    await svc.poll();
    expect(await version()).toEqual(before);

    // a real change still lands, and moves the row's version
    await enqueue('upsert', 'tournaments', { tournament_id: 'tv-1' }, { ...row, tournament_name: 'Renamed Open' });
    await svc.poll();
    const after = await version();
    expect(after.t_xmin).not.toEqual(before.t_xmin);
    const t = await pool.query('SELECT tournament_name FROM query_tournaments WHERE tournament_id = $1', ['tv-1']);
    expect(t.rows[0].tournament_name).toBe('Renamed Open');
  });
});

import { OperatorListController } from '../../modules/query/operator.controller';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createScratchDatabase, type Scratch } from './harness';

describe('operator catalogue on projected matches and live grants', () => {
  const userId = 'a507eead-a391-4fc3-97af-aab70f4424fe';
  const req = { userId, tokenPayload: { aud: 'admin', providerId: 'host' } };
  let scratch: Scratch;
  let controller: OperatorListController;
  beforeAll(async () => {
    scratch = await createScratchDatabase('operator');
    const { pool } = scratch;
    controller = new OperatorListController(pool, {
      allowed: async () => new Set(['current', 'expired', 'limited', 'transferred']),
    });
    // Query migrations own the projections. These are the CFS-owned columns this catalogue joins.
    await pool.query(`
      CREATE TABLE tournaments(tournament_id text PRIMARY KEY, provider_id text);
      CREATE TABLE user_providers(user_id uuid, provider_id text);
      CREATE TABLE tournament_grants(user_id uuid, provider_id text, tournament_id text,
        capability text, scope jsonb, not_before timestamptz, not_after timestamptz);
      INSERT INTO tournaments VALUES ('current','host'),('transferred','other'),('limited','host'),('expired','host'), ('grant-only','host');
      INSERT INTO query_tournaments(tournament_id, tournament_name, provider_id)
        SELECT tournament_id, tournament_id, 'host' FROM tournaments;
      INSERT INTO query_match_ups(tournament_id, match_up_id, provider_id, scheduled_date)
        VALUES ('current','m1','host','2026-11-21'),('current','m2','host','2026-11-21'),
        ('transferred','m1','host','2026-11-21'), ('grant-only','m1','host','2026-11-21');
      INSERT INTO query_match_up_competitors(tournament_id,match_up_id,provider_id,side_number,competitor_index,participant_name)
        VALUES ('current','m2','host',1,0,'Allowed'), ('current','m2','prior',2,0,'Stale'),
        ('transferred','m1','host',1,0,'Other tournament');
    `);
    await pool.query('INSERT INTO user_providers VALUES ($1,$2)', [userId, 'host']);
    await pool.query(
      `INSERT INTO tournament_grants
      SELECT $1, 'host', tournament_id, 'canEnterScores',
        CASE WHEN tournament_id='limited' THEN '{"courtIds":["1"]}'::jsonb ELSE '{}'::jsonb END,
        NULL::timestamptz, CASE WHEN tournament_id='expired' THEN now()-interval '1 minute' END FROM tournaments`,
      [userId],
    );
  });
  afterAll(async () => scratch?.drop());

  it('returns only current ownership and tournament-wide live grants; revocation takes effect immediately', async () => {
    expect(await controller.tournaments(req)).toEqual([{ tournamentId: 'current', name: 'current' }]);
    expect(await controller.day(req, 'transferred', '2026-11-21')).toEqual([]);
    expect(await controller.day(req, 'limited', '2026-11-21')).toEqual([]);
    expect(await controller.day(req, 'expired', '2026-11-21')).toEqual([]);
    expect(await controller.day(req, 'grant-only', '2026-11-21')).toEqual([]);
    const rows = await controller.day(req, 'current', '2026-11-21', 'm1');
    expect(rows.map(({ matchUpId, names }) => ({ matchUpId, names }))).toEqual([
      { matchUpId: 'm2', names: ['Allowed'] },
    ]);
    await scratch.pool.query('DELETE FROM tournament_grants WHERE tournament_id=$1', ['current']);
    expect(await controller.tournaments(req)).toEqual([]);
    expect(await controller.day(req, 'current', '2026-11-21')).toEqual([]);
  });
});

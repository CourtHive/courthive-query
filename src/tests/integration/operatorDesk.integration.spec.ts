import { OperatorListController } from '../../modules/query/operator.controller';
import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createScratchDatabase, type Scratch } from './harness';

// constants and types
import type { Response } from 'express';

describe('operator desk snapshots', () => {
  const userId = 'a507eead-a391-4fc3-97af-aab70f4424fe';
  const req = { userId, tokenPayload: { aud: 'admin', providerId: 'host' } };
  let scratch: Scratch;
  let controller: OperatorListController;
  const response = { setHeader: vi.fn() } as unknown as Response;
  const day = (after = '') => controller.day(req, 't', '2026-11-21', after, response, 'desk');

  beforeAll(async () => {
    scratch = await createScratchDatabase('desk');
    const { pool } = scratch;
    controller = new OperatorListController(pool, { allowed: async () => new Set(['t']) });
    await pool.query(`
      CREATE TABLE tournaments(tournament_id text PRIMARY KEY, provider_id text);
      CREATE TABLE user_providers(user_id uuid, provider_id text);
      CREATE TABLE tournament_grants(user_id uuid, provider_id text, tournament_id text,
        capability text, scope jsonb, not_before timestamptz, not_after timestamptz);
      INSERT INTO tournaments VALUES ('t','host'),('other','host');
      INSERT INTO query_tournaments(tournament_id, provider_id) SELECT * FROM tournaments;
      INSERT INTO query_events(tournament_id,provider_id,event_id,event_name)
        VALUES ('t','host','e','Pairs'),('other','host','e','Private');
      INSERT INTO query_venues(venue_id,venue_name) VALUES ('v','West'),('x','Private');
      INSERT INTO query_tournament_venues(tournament_id,venue_id) VALUES ('t','v'),('other','x');
      INSERT INTO query_courts(court_id,venue_id,tournament_id,provider_id,court_name) VALUES
        ('c','v','t','host','One'),('d','v','t','host','Two'),('z','v','t','old','Private'),
        ('y','v','other','host','Private'),('x','x','t','host','Private');
      INSERT INTO query_match_ups(tournament_id,match_up_id,provider_id,event_id,scheduled_date,
        court_id,court_order,scheduled_time,schedule_projected,schedule_embargo) VALUES
        ('other','1','host','e','2026-11-21',null,null,null,DEFAULT,null),
        ('t','1','host','e','2026-11-21','c',2,'10:00',true,'2020-01-01T00:00:00Z'),
        ('t','2','host','e','2026-11-21',null,null,'11:00',true,null),
        ('t','3','host','e','2026-11-21',null,null,null,DEFAULT,null),
        ('t','4','host','e','2026-11-21','c',3,'12:00',true,'2999-12-01T00:00:00Z'),
        ('t','5','host','e','2026-11-21','x',4,'13:00',true,null),
        ('t','6','host','e','2026-11-21','d',5,'14:00',true,'invalid'),
        ('t','7','old','e','2026-11-21','c',1,'07:00',true,null),
        ('t','8','host','e','2026-11-22','c',1,'08:00',true,null);
      INSERT INTO query_match_up_competitors(tournament_id,match_up_id,provider_id,side_number,competitor_index,participant_name)
        VALUES ('t','1','host',2,1,'Lee'), ('t','1','host',2,0,'Chen'),
        ('t','1','old',1,0,'Private'), ('other','1','host',1,0,'Private');
    `);
    await pool.query('INSERT INTO user_providers VALUES ($1,$2)', [userId, 'host']);
    await pool.query("INSERT INTO tournament_grants VALUES ($1,'host','t','canEnterScores','{}',NULL,NULL)", [userId]);
  });
  afterAll(async () => scratch?.drop());

  it('scopes both lists, keeps empty courts, preserves sides and redacts uncertain placements', async () => {
    const snapshot = await day();
    expect(snapshot).toMatchObject({
      courts: [{ courtId: 'c', venueName: 'West' }, { courtId: 'd' }],
      matches: [
        {
          side1: [],
          side2: ['Chen', 'Lee'],
          eventName: 'Pairs',
          placement: { courtId: 'c', courtOrder: 2, scheduledTime: '10:00' },
        },
        { placement: { courtId: null, scheduledTime: '11:00' } },
        ...Array.from({ length: 4 }, () => ({ placement: null })),
      ],
    });
    expect(JSON.stringify(snapshot)).not.toMatch(/Private|12:00|13:00|14:00|embargo/);
    await expect(day('1')).rejects.toThrow(BadRequestException);
  });

  it('distinguishes pre-projection rows from an unassigned match after a projection', async () => {
    const { pool } = scratch;
    const lookup = "WHERE tournament_id='t' AND match_up_id='3'";
    const placement = async () => {
      const snapshot = await day();
      if (Array.isArray(snapshot)) throw new Error('Expected a desk snapshot');
      return snapshot.matches.find((match) => match.matchUpId === '3')?.placement;
    };
    expect(await placement()).toBeNull();
    try {
      await pool.query(`UPDATE query_match_ups SET schedule_projected=true, scheduled_time='14:30' ${lookup}`);
      expect(await placement()).toEqual({ courtId: null, courtOrder: null, scheduledTime: '14:30' });
    } finally {
      await pool.query(`UPDATE query_match_ups SET schedule_projected=DEFAULT, scheduled_time=NULL ${lookup}`);
    }
  });

  it('rejects partial boards and drops all data on lost membership', async () => {
    const { pool } = scratch;
    await pool.query(`INSERT INTO query_match_ups(tournament_id,match_up_id,provider_id,scheduled_date)
      SELECT 't','extra'||i,'host','2026-11-21' FROM generate_series(1,995) i`);
    await expect(day()).rejects.toThrow(PayloadTooLargeException);
    await pool.query(`DELETE FROM query_match_ups WHERE match_up_id LIKE 'extra%';
      INSERT INTO query_courts(court_id,venue_id,tournament_id,provider_id)
        SELECT 'extra'||i,'v','t','host' FROM generate_series(1,499) i`);
    await expect(day()).rejects.toThrow(PayloadTooLargeException);
    await pool.query('DELETE FROM user_providers');
    expect(await day()).toEqual([]);
    const refused = new OperatorListController(pool, { allowed: async () => new Set<string>() });
    const standard = { setHeader: vi.fn() } as unknown as Response;
    await refused.day(req, 't', '2026-11-21', '', standard);
    expect(standard.setHeader).toHaveBeenCalledWith(expect.any(String), 'denied');
    expect(vi.mocked(response.setHeader).mock.calls).toEqual(vi.mocked(standard.setHeader).mock.calls);
  });
});

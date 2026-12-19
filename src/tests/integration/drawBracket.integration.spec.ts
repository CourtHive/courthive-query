import { ConflictException, NotFoundException } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

import { BracketController } from '../../modules/query/bracket.controller';
import { QueryService } from '../../modules/query/query.service';
import { createScratchDatabase, Scratch } from './harness';

/**
 * The public draw BRACKET against a real read model (production migration chain, scratch database).
 *
 * What only a database can show: the publish gates as SQL, the completed-tournament date arithmetic,
 * tournament scoping of a draw id reused across tournaments, and the snapshot transaction itself.
 *
 * Fixture, all under draw id `d-1`:
 *   - `b-done`   completed and visible: a main structure (two semis + final, one semi a BYE) and a
 *                consolation structure whose only matchUp is UNPUBLISHED; draw `d-dark` has no
 *                published matchUp at all.
 *   - `b-live`   visible, ends today — not completed.
 *   - `b-hidden` completed, not published.
 */

describe('draw bracket', () => {
  let scratch: Scratch;
  let pool: Pool;
  let svc: QueryService;
  let controller: BracketController;
  const originalFlag = process.env.PUBLIC_VIEWS_ENABLED;

  async function insertMatchUp(
    tournamentId: string,
    drawId: string,
    matchUpId: string,
    fields: {
      structureId: string;
      roundNumber: number;
      roundPosition: number;
      status: string;
      published: boolean;
      winnerMatchUpId?: string;
      loserMatchUpId?: string;
    },
  ) {
    await pool.query(
      `INSERT INTO query_match_ups
         (tournament_id, match_up_id, draw_id, structure_id, match_up_level, round_number, round_position,
          round_name, match_up_status, winning_side, score_string, winner_match_up_id, loser_match_up_id, published)
       VALUES ($1, $2, $3, $4, 'STANDARD', $5, $6, NULL, $7, $8, $9, $10, $11, $12)`,
      [
        tournamentId,
        matchUpId,
        drawId,
        fields.structureId,
        fields.roundNumber,
        fields.roundPosition,
        fields.status,
        fields.status === 'COMPLETED' ? 1 : null,
        fields.status === 'COMPLETED' ? '6-2 6-2' : null,
        fields.winnerMatchUpId ?? null,
        fields.loserMatchUpId ?? null,
        fields.published,
      ],
    );
  }

  async function insertCompetitor(tournamentId: string, matchUpId: string, sideNumber: number, participantId: string) {
    await pool.query(
      `INSERT INTO query_match_up_competitors
         (tournament_id, match_up_id, side_number, competitor_index, participant_type, side_participant_id,
          individual_participant_id, participant_name)
       VALUES ($1, $2, $3, 0, 'INDIVIDUAL', $4, $4, $5)`,
      [tournamentId, matchUpId, sideNumber, participantId, `Name of ${participantId}`],
    );
  }

  async function seedTournament(tournamentId: string, published: boolean, endDateSql: string) {
    await pool.query(
      `INSERT INTO query_tournaments (tournament_id, tournament_name, published, start_date, end_date)
       VALUES ($1, $1, $2, ${endDateSql} - 3, ${endDateSql})`,
      [tournamentId, published],
    );
    await pool.query(
      `INSERT INTO query_draws (tournament_id, draw_id, draw_name, draw_type)
       VALUES ($1, 'd-1', 'Singles', 'SINGLE_ELIMINATION'), ($1, 'd-dark', 'Dark', 'SINGLE_ELIMINATION')`,
      [tournamentId],
    );
    await pool.query(
      `INSERT INTO query_structures
         (tournament_id, draw_id, structure_id, structure_name, stage, stage_sequence, structure_type, structure_order)
       VALUES ($1, 'd-1', $1 || '-main', 'Main', 'MAIN', 1, 'ITEM', 1),
              ($1, 'd-1', $1 || '-cons', 'Consolation', 'CONSOLATION', 1, 'ITEM', 2),
              ($1, 'd-dark', $1 || '-dark', 'Dark', 'MAIN', 1, 'ITEM', 1)`,
      [tournamentId],
    );
    const main = `${tournamentId}-main`;
    const final = `${tournamentId}-final`;
    const cons = `${tournamentId}-cons-1`;
    await insertMatchUp(tournamentId, 'd-1', `${tournamentId}-sf-1`, {
      structureId: main,
      roundNumber: 1,
      roundPosition: 1,
      status: 'COMPLETED',
      published: true,
      winnerMatchUpId: final,
      loserMatchUpId: cons,
    });
    await insertMatchUp(tournamentId, 'd-1', `${tournamentId}-sf-2`, {
      structureId: main,
      roundNumber: 1,
      roundPosition: 2,
      status: 'BYE',
      published: true,
      winnerMatchUpId: final,
    });
    await insertMatchUp(tournamentId, 'd-1', final, {
      structureId: main,
      roundNumber: 2,
      roundPosition: 1,
      status: 'COMPLETED',
      published: true,
    });
    await insertMatchUp(tournamentId, 'd-1', cons, {
      structureId: `${tournamentId}-cons`,
      roundNumber: 1,
      roundPosition: 1,
      status: 'COMPLETED',
      published: false,
    });
    await insertMatchUp(tournamentId, 'd-dark', `${tournamentId}-dark-1`, {
      structureId: `${tournamentId}-dark`,
      roundNumber: 1,
      roundPosition: 1,
      status: 'COMPLETED',
      published: false,
    });

    await insertCompetitor(tournamentId, `${tournamentId}-sf-1`, 1, 'p-ann');
    await insertCompetitor(tournamentId, `${tournamentId}-sf-1`, 2, 'p-bo');
    await insertCompetitor(tournamentId, `${tournamentId}-sf-2`, 1, 'p-cy');
    await insertCompetitor(tournamentId, final, 1, 'p-ann');
    await insertCompetitor(tournamentId, final, 2, 'p-cy');
    await insertCompetitor(tournamentId, cons, 1, 'p-bo');
    await insertCompetitor(tournamentId, cons, 2, 'p-secret');

    await pool.query(
      `INSERT INTO query_seeds (tournament_id, structure_id, seed_number, draw_id, seed_value, participant_id)
       VALUES ($1, $2, 1, 'd-1', '1', 'p-ann')`,
      [tournamentId, main],
    );
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase('bracket');
    pool = scratch.pool;
    svc = new QueryService(pool);
    controller = new BracketController(svc);

    await seedTournament('b-done', true, `DATE '2020-06-07'`);
    await seedTournament('b-live', true, `(now() AT TIME ZONE 'UTC')::date`);
    await seedTournament('b-hidden', false, `DATE '2020-06-07'`);
    await pool.query(`UPDATE query_projection_cursor SET last_seq = 4242 WHERE consumer_id = 'default'`);
  });

  afterAll(async () => {
    if (originalFlag === undefined) delete process.env.PUBLIC_VIEWS_ENABLED;
    else process.env.PUBLIC_VIEWS_ENABLED = originalFlag;
    await scratch?.drop();
  });

  it('assembles the bracket of a completed, visible draw', async () => {
    const result = await svc.getDrawBracket('b-done', 'd-1');
    if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
    const { view } = result;

    expect(view).toMatchObject({
      tournamentId: 'b-done',
      drawId: 'd-1',
      drawName: 'Singles',
      drawType: 'SINGLE_ELIMINATION',
      projectionPosition: 4242,
    });
    expect(view.structures).toEqual([
      {
        structureId: 'b-done-main',
        structureName: 'Main',
        stage: 'MAIN',
        stageSequence: 1,
        structureType: 'ITEM',
        rounds: [
          { roundNumber: 1, matchUpIds: ['b-done-sf-1', 'b-done-sf-2'] },
          { roundNumber: 2, matchUpIds: ['b-done-final'] },
        ],
      },
    ]);
    expect(view.matchUps['b-done-sf-1']).toEqual({
      matchUpId: 'b-done-sf-1',
      structureId: 'b-done-main',
      roundNumber: 1,
      roundPosition: 1,
      matchUpStatus: 'COMPLETED',
      scoreString: '6-2 6-2',
      winningSide: 1,
      sides: [
        { sideNumber: 1, participantId: 'p-ann', seed: { seedNumber: 1, seedValue: '1' } },
        { sideNumber: 2, participantId: 'p-bo' },
      ],
      // the loser edge pointed at the unpublished consolation matchUp, so it is not in the view
      winnerMatchUpId: 'b-done-final',
    });
    expect(view.matchUps['b-done-sf-2'].sides[1]).toEqual({ sideNumber: 2, bye: true });
    expect(Object.keys(view.participants).sort((a, b) => a.localeCompare(b, 'en'))).toEqual(['p-ann', 'p-bo', 'p-cy']);
  });

  it('never discloses the unpublished structure, its matchUp, or a participant seen only there', async () => {
    const result = await svc.getDrawBracket('b-done', 'd-1');
    const body = JSON.stringify(result);
    expect(body).not.toContain('b-done-cons');
    expect(body).not.toContain('Consolation');
    expect(body).not.toContain('p-secret');
  });

  it('side-loads a redacted profile through the visibility view, and only for participants in the view', async () => {
    const insertDocument = (participantId: string) =>
      pool.query(
        `INSERT INTO query_public_participants (tournament_id, participant_id, policy_hash, document)
         VALUES ('b-done', $1, 'pp1:test', $2)`,
        [participantId, JSON.stringify({ participantId, person: { nationalityCode: 'NZL' } })],
      );
    await insertDocument('p-ann');
    await insertDocument('p-secret');
    try {
      const result: any = await svc.getDrawBracket('b-done', 'd-1');
      expect(result.view.participants['p-ann'].profile).toEqual({
        participantId: 'p-ann',
        person: { nationalityCode: 'NZL' },
      });
      // no document projected yet: the participant renders from its name alone
      expect(result.view.participants['p-bo'].profile).toBeUndefined();
      expect(result.view.participants['p-bo'].participantName).toEqual('Name of p-bo');
      // a document of a participant seen only in an unpublished structure never reaches the view
      expect(JSON.stringify(result)).not.toContain('p-secret');
    } finally {
      await pool.query(`DELETE FROM query_public_participants WHERE tournament_id = 'b-done'`);
    }
  });

  it('is not-found for a draw with no publicly visible matchUp, not an empty bracket', async () => {
    await expect(svc.getDrawBracket('b-done', 'd-dark')).resolves.toEqual({ status: 'not-found' });
  });

  it('is not-found for an unpublished tournament, even though it is completed', async () => {
    await expect(svc.getDrawBracket('b-hidden', 'd-1')).resolves.toEqual({ status: 'not-found' });
  });

  it('is not-found for an unknown draw or tournament', async () => {
    await expect(svc.getDrawBracket('b-done', 'd-none')).resolves.toEqual({ status: 'not-found' });
    await expect(svc.getDrawBracket('b-none', 'd-1')).resolves.toEqual({ status: 'not-found' });
  });

  it('is not-completed for a visible tournament that ends today', async () => {
    await expect(svc.getDrawBracket('b-live', 'd-1')).resolves.toEqual({ status: 'not-completed' });
  });

  it('scopes a reused draw id to its own tournament', async () => {
    const result = await svc.getDrawBracket('b-done', 'd-1');
    expect(JSON.stringify(result)).not.toMatch(/b-live|b-hidden/);
  });

  it('serves through the route only with the flag on: 404 off, 200 / 404 / 409 on', async () => {
    delete process.env.PUBLIC_VIEWS_ENABLED;
    await expect(controller.bracket('b-done', 'd-1')).rejects.toThrow(NotFoundException);

    process.env.PUBLIC_VIEWS_ENABLED = 'true';
    await expect(controller.bracket('b-done', 'd-1')).resolves.toMatchObject({ drawId: 'd-1' });
    await expect(controller.bracket('b-done', 'd-dark')).rejects.toThrow(NotFoundException);
    await expect(controller.bracket('b-live', 'd-1')).rejects.toThrow(ConflictException);
  });

  it('returns every pooled connection, including on early returns', async () => {
    for (let i = 0; i < 15; i++) await svc.getDrawBracket('b-hidden', 'd-1');
    expect(pool.idleCount).toBe(pool.totalCount);
  });
});

// HTTP e2e for the ingest endpoint — drives the real HiveIDGuard +
// ScoreRoleGuard + route wiring (storage mocked). Verifies the gate: no token
// → 401, non-score token → 403, score token → 200. Uses HS256 tokens against a
// test JWT_SECRET (the verifier's legacy fallback when no ES256 keys are set).

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { sign } from 'jsonwebtoken';
import request from 'supertest';

import { PointHistoryController } from './point-history.controller';
import { PointHistoryStorage } from './point-history.storage';
import { ScoreRoleGuard } from '../../auth/scoreRole.guard';
import { HiveIDGuard } from '../../auth/hiveid.guard';

const SECRET = 'point-history-e2e-secret';
const token = (roles: string[]) => sign({ sub: 'svc-relay', roles }, SECRET, { algorithm: 'HS256' });

describe('match-up-point-history (e2e)', () => {
  let app: INestApplication;
  const appendPoint = vi.fn(async () => ({ version: 1, pointCount: 1 }));
  const saveRuntimeState = vi.fn(async () => ({ version: 1 }));
  const replaceHistory = vi.fn(async () => ({ version: 1 }));
  const getByMatchUpId = vi.fn();
  const listByTournamentId = vi.fn();

  beforeAll(async () => {
    process.env.JWT_SECRET = SECRET;
    const moduleRef = await Test.createTestingModule({
      controllers: [PointHistoryController],
      providers: [
        HiveIDGuard,
        ScoreRoleGuard,
        {
          provide: PointHistoryStorage,
          useValue: { appendPoint, saveRuntimeState, replaceHistory, getByMatchUpId, listByTournamentId },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    delete process.env.JWT_SECRET;
  });

  const url = '/match-up-point-history/mu-1/points';
  const body = { tournamentId: 't-1', point: { pointNumber: 1, winningSide: 1 } };

  it('401 without a bearer token', async () => {
    await request(app.getHttpServer()).post(url).send(body).expect(401);
    expect(appendPoint).not.toHaveBeenCalled();
  });

  it('403 with a token lacking the score role', async () => {
    await request(app.getHttpServer())
      .post(url)
      .set('Authorization', `Bearer ${token(['client'])}`)
      .send(body)
      .expect(403);
    expect(appendPoint).not.toHaveBeenCalled();
  });

  it('200 with a score-role token, appending via storage', async () => {
    const res = await request(app.getHttpServer())
      .post(url)
      .set('Authorization', `Bearer ${token(['score'])}`)
      .send(body)
      .expect(200);
    expect(res.body).toEqual({ version: 1, pointCount: 1 });
    expect(appendPoint).toHaveBeenCalledWith(expect.objectContaining({ matchUpId: 'mu-1', tournamentId: 't-1' }));
  });

  it('400 with a score-role token but no tournamentId', async () => {
    await request(app.getHttpServer())
      .post(url)
      .set('Authorization', `Bearer ${token(['score'])}`)
      .send({ point: { pointNumber: 1 } })
      .expect(400);
  });

  // Runtime-state save: score-gated, like ingest.
  const stateUrl = '/match-up-point-history/mu-1/state';
  const stateBody = { tournamentId: 't-1', runtimeState: { engineState: {}, clocks: { bolt: 1 } } };

  it('PUT state — 401 without a token, 403 for a non-score token', async () => {
    await request(app.getHttpServer()).put(stateUrl).send(stateBody).expect(401);
    await request(app.getHttpServer())
      .put(stateUrl)
      .set('Authorization', `Bearer ${token(['client'])}`)
      .send(stateBody)
      .expect(403);
    expect(saveRuntimeState).not.toHaveBeenCalled();
  });

  it('PUT state — 200 with a score token, forwarding the envelope', async () => {
    const res = await request(app.getHttpServer())
      .put(stateUrl)
      .set('Authorization', `Bearer ${token(['score'])}`)
      .send(stateBody)
      .expect(200);
    expect(res.body).toEqual({ version: 1 });
    expect(saveRuntimeState).toHaveBeenCalledWith(expect.objectContaining({ matchUpId: 'mu-1', runtimeState: stateBody.runtimeState }));
  });

  it('PUT state — 409 on a version conflict', async () => {
    saveRuntimeState.mockResolvedValueOnce({ error: 'VERSION_CONFLICT' } as any);
    await request(app.getHttpServer())
      .put(stateUrl)
      .set('Authorization', `Bearer ${token(['score'])}`)
      .send({ ...stateBody, expectedVersion: 5 })
      .expect(409);
  });

  // Bulk replace (crowd-promote): score-gated like ingest.
  it('PUT points — 403 for a non-score token, 200 (crowd-promoted) for a score token', async () => {
    const body = { tournamentId: 't-1', points: [{ pointNumber: 1, winningSide: 1 }], provenance: 'crowd-promoted' };
    await request(app.getHttpServer())
      .put('/match-up-point-history/mu-1/points')
      .set('Authorization', `Bearer ${token(['client'])}`)
      .send(body)
      .expect(403);
    const res = await request(app.getHttpServer())
      .put('/match-up-point-history/mu-1/points')
      .set('Authorization', `Bearer ${token(['score'])}`)
      .send(body)
      .expect(200);
    expect(res.body).toEqual({ version: 1 });
    expect(replaceHistory).toHaveBeenCalledWith(expect.objectContaining({ provenance: 'crowd-promoted' }));
  });

  // Reads: authenticated but NOT score-gated — a plain CLIENT token works.
  it('GET :matchUpId — 401 without a token', async () => {
    await request(app.getHttpServer()).get('/match-up-point-history/mu-1').expect(401);
  });

  it('GET :matchUpId — 200 with a non-score authenticated token', async () => {
    getByMatchUpId.mockResolvedValue({ matchUpId: 'mu-1', points: [] } as any);
    const res = await request(app.getHttpServer())
      .get('/match-up-point-history/mu-1')
      .set('Authorization', `Bearer ${token(['client'])}`)
      .expect(200);
    expect(res.body.document).toMatchObject({ matchUpId: 'mu-1' });
  });

  it('GET :matchUpId — 404 when absent', async () => {
    getByMatchUpId.mockResolvedValue(null);
    await request(app.getHttpServer())
      .get('/match-up-point-history/absent')
      .set('Authorization', `Bearer ${token(['client'])}`)
      .expect(404);
  });

  it('GET list — 200 with tournamentId for an authenticated user', async () => {
    listByTournamentId.mockResolvedValue([{ matchUpId: 'a' }] as any);
    const res = await request(app.getHttpServer())
      .get('/match-up-point-history?tournamentId=t-1')
      .set('Authorization', `Bearer ${token(['client'])}`)
      .expect(200);
    expect(res.body.documents).toHaveLength(1);
  });
});

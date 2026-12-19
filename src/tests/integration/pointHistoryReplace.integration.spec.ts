// `match_up_point_history` full replace against a REAL Postgres.
//
// PUT /points (`replaceHistory`) is the correction route: the relay sends the
// scorer's authoritative point array when an undo or an edit changes points the
// store already holds. Two properties rest on the SQL itself, so a mock pool can
// only assert its text:
//
//   * A replace that carries no runtime envelope must keep the one the scorer's
//     client saved (PUT /state). It used to null it on every replace.
//   * Appends after a replace continue from the replaced array: the monotonic
//     dedup reads the last stored pointNumber, which the replace just rewrote.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { PointHistoryStorage } from '../../modules/point-history/point-history.storage';
import { createScratchDatabase, Scratch } from './harness';

const identity = { matchUpId: 'mu-replace', tournamentId: 't-1' };
const point = (pointNumber: number, winningSide: 1 | 2) => ({ pointNumber, winningSide });

describe('PointHistoryStorage.replaceHistory — real Postgres', () => {
  let scratch: Scratch;
  let storage: PointHistoryStorage;

  beforeAll(async () => {
    scratch = await createScratchDatabase('pointreplace');
    storage = new PointHistoryStorage(scratch.pool);
  }, 60000);

  afterAll(async () => {
    await scratch?.drop();
  });

  beforeEach(async () => {
    await scratch.pool.query('DELETE FROM match_up_point_history');
  });

  it('keeps the saved runtime envelope when the replace carries none', async () => {
    await storage.saveRuntimeState({ ...identity, runtimeState: { clocks: { bolt: 1000 } } });
    for (const n of [1, 2, 3]) await storage.appendPoint({ ...identity, point: point(n, 1) });

    await storage.replaceHistory({ ...identity, points: [point(1, 1), point(2, 2)] });

    const doc = await storage.getByMatchUpId(identity.matchUpId);
    expect(doc?.points).toEqual([point(1, 1), point(2, 2)]);
    expect(doc?.runtimeState).toEqual({ clocks: { bolt: 1000 } });
  });

  it('sets or clears the envelope only when the replace says so', async () => {
    await storage.saveRuntimeState({ ...identity, runtimeState: { clocks: { bolt: 1000 } } });

    await storage.replaceHistory({ ...identity, points: [], runtimeState: { clocks: { bolt: 5 } } });
    expect((await storage.getByMatchUpId(identity.matchUpId))?.runtimeState).toEqual({ clocks: { bolt: 5 } });

    await storage.replaceHistory({ ...identity, points: [], runtimeState: null });
    expect((await storage.getByMatchUpId(identity.matchUpId))?.runtimeState).toBeNull();
  });

  it('appends after a shortening replace continue from the replaced array', async () => {
    for (const n of [1, 2, 3, 4]) await storage.appendPoint({ ...identity, point: point(n, 1) });

    // Undo two points and re-score: the client sends the corrected array, then the next point.
    await storage.replaceHistory({ ...identity, points: [point(1, 1), point(2, 1), point(3, 2)] });
    await storage.appendPoint({ ...identity, point: point(4, 2) });

    const doc = await storage.getByMatchUpId(identity.matchUpId);
    expect(doc?.points).toEqual([point(1, 1), point(2, 1), point(3, 2), point(4, 2)]);
  });
});

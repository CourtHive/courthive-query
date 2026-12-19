import { PointHistoryStorage } from './point-history.storage';
import { VERSION_CONFLICT } from './types';

// A configurable mock pg Pool. Routes by a substring of the SQL text (the house
// pattern from projection-consumer.service.spec.ts) and records every call so
// tests can assert the SQL shape + parameters without a real database.
interface QueryCall {
  text: string;
  values: any[];
}
function makePool(responder: (text: string, values: any[]) => { rows?: any[]; rowCount?: number }) {
  const calls: QueryCall[] = [];
  const query = vi.fn(async (text: string, values: any[] = []) => {
    calls.push({ text, values });
    const res = responder(text, values);
    return { rows: res.rows ?? [], rowCount: res.rowCount ?? (res.rows?.length ?? 0) };
  });
  return { pool: { query } as any, calls };
}

const identity = { matchUpId: 'mu-1', tournamentId: 't-1' };

describe('PointHistoryStorage', () => {
  describe('appendPoint', () => {
    it('upserts and appends a point, returning version + running count', async () => {
      const { pool, calls } = makePool(() => ({ rows: [{ version: 3, point_count: 3 }] }));
      const storage = new PointHistoryStorage(pool);

      const out = await storage.appendPoint({
        ...identity,
        matchUpFormat: 'SET3-S:6/TB7',
        point: { pointNumber: 3, winningSide: 1, serverSideNumber: 2, serverParticipantId: 'p-9' },
      });

      expect(out).toEqual({ version: 3, pointCount: 3 });
      // Creates via jsonb_build_array, appends via `||`, bumps version.
      expect(calls[0].text).toContain('INSERT INTO match_up_point_history');
      expect(calls[0].text).toContain('jsonb_build_array($7::jsonb)');
      expect(calls[0].text).toContain('match_up_point_history.points || $7::jsonb');
      expect(calls[0].text).toContain('match_up_point_history.version + 1');
      // Monotonic idempotency guard keyed on the last stored pointNumber vs $8.
      expect(calls[0].text).toContain("points -> -1 ->> 'pointNumber'");
      expect(calls[0].text).toContain('$8::int');
      // $7 = point JSON, $8 = its pointNumber (dedup key); identity fills $1/$3.
      expect(calls[0].values[0]).toBe('mu-1');
      expect(calls[0].values[2]).toBe('t-1');
      expect(JSON.parse(calls[0].values[6])).toMatchObject({ winningSide: 1, serverParticipantId: 'p-9' });
      expect(calls[0].values[7]).toBe(3); // pointNumber
    });

    it('passes $8 = null when the point has no pointNumber (no dedup possible)', async () => {
      const { pool, calls } = makePool(() => ({ rows: [{ version: 1, point_count: 1 }] }));
      const storage = new PointHistoryStorage(pool);
      await storage.appendPoint({ ...identity, point: { winningSide: 1 } });
      expect(calls[0].values[7]).toBeNull();
    });
  });

  describe('replaceHistory', () => {
    it('replaces and returns the new version on success', async () => {
      const { pool, calls } = makePool(() => ({ rows: [{ version: 5 }] }));
      const storage = new PointHistoryStorage(pool);

      const out = await storage.replaceHistory({
        ...identity,
        provenance: 'crowd-promoted',
        points: [{ pointNumber: 1, winningSide: 2 }],
        expectedVersion: 4,
      });

      expect(out).toEqual({ version: 5 });
      expect(calls[0].text).toContain('WHERE $10::int IS NULL OR match_up_point_history.version = $10::int');
      expect(calls[0].values[6]).toBe('crowd-promoted'); // provenance
      expect(calls[0].values[9]).toBe(4); // expectedVersion guard
      expect(JSON.parse(calls[0].values[7])).toHaveLength(1); // points array
    });

    it('returns VERSION_CONFLICT when the optimistic guard filters the update out', async () => {
      const { pool } = makePool(() => ({ rows: [] })); // guard matched nothing
      const storage = new PointHistoryStorage(pool);

      const out = await storage.replaceHistory({
        ...identity,
        points: [{ pointNumber: 1 }],
        expectedVersion: 2,
      });

      expect(out).toEqual({ error: VERSION_CONFLICT });
    });

    it('force-replaces (no guard) when expectedVersion is omitted', async () => {
      const { pool, calls } = makePool(() => ({ rows: [{ version: 1 }] }));
      const storage = new PointHistoryStorage(pool);

      const out = await storage.replaceHistory({ ...identity, points: [] });

      expect(out).toEqual({ version: 1 });
      expect(calls[0].values[9]).toBeNull(); // expectedVersion → NULL, guard is a no-op
    });

    it('keeps the stored runtime envelope unless the input carries one', async () => {
      const { pool, calls } = makePool(() => ({ rows: [{ version: 2 }] }));
      const storage = new PointHistoryStorage(pool);

      await storage.replaceHistory({ ...identity, points: [] });
      await storage.replaceHistory({ ...identity, points: [], runtimeState: null });

      expect(calls[0].text).toContain('ELSE match_up_point_history.runtime_state END');
      expect(calls[0].values[10]).toBe(false); // absent → keep
      expect(calls[1].values[10]).toBe(true); // null → clear
    });
  });

  describe('saveRuntimeState', () => {
    it('upserts runtime_state (not points) and returns the new version', async () => {
      const { pool, calls } = makePool(() => ({ rows: [{ version: 4 }] }));
      const storage = new PointHistoryStorage(pool);

      const out = await storage.saveRuntimeState({
        ...identity,
        matchUpFormat: 'SET3',
        runtimeState: { engineState: { score: {} }, clocks: { bolt: 1000 } },
        expectedVersion: 3,
      });

      expect(out).toEqual({ version: 4 });
      // Writes runtime_state, never touches points.
      expect(calls[0].text).toContain('runtime_state');
      expect(calls[0].text).not.toContain('points');
      expect(calls[0].text).toContain('WHERE $8::int IS NULL OR match_up_point_history.version = $8::int');
      expect(JSON.parse(calls[0].values[6])).toMatchObject({ clocks: { bolt: 1000 } });
      expect(calls[0].values[7]).toBe(3); // expectedVersion guard
    });

    it('returns VERSION_CONFLICT on an optimistic-version mismatch', async () => {
      const { pool } = makePool(() => ({ rows: [] }));
      const storage = new PointHistoryStorage(pool);
      const out = await storage.saveRuntimeState({ ...identity, runtimeState: {}, expectedVersion: 9 });
      expect(out).toEqual({ error: VERSION_CONFLICT });
    });
  });

  describe('getByMatchUpId', () => {
    it('maps a snake_case row to a camelCase document', async () => {
      const { pool } = makePool(() => ({
        rows: [
          {
            match_up_id: 'mu-1',
            parent_match_up_id: 'team-1',
            tournament_id: 't-1',
            event_id: 'e-1',
            draw_id: 'd-1',
            match_up_format: 'SET3-S:6/TB7',
            provenance: 'official',
            version: 2,
            points: [{ pointNumber: 1, winningSide: 1 }],
            runtime_state: { substitutions: [] },
            created_at: new Date('2026-07-27T00:00:00Z'),
            updated_at: new Date('2026-07-27T01:00:00Z'),
          },
        ],
      }));
      const storage = new PointHistoryStorage(pool);

      const doc = await storage.getByMatchUpId('mu-1');

      expect(doc).toMatchObject({
        matchUpId: 'mu-1',
        parentMatchUpId: 'team-1',
        tournamentId: 't-1',
        matchUpFormat: 'SET3-S:6/TB7',
        provenance: 'official',
        version: 2,
        runtimeState: { substitutions: [] },
        createdAt: '2026-07-27T00:00:00.000Z',
        updatedAt: '2026-07-27T01:00:00.000Z',
      });
      expect(doc?.points).toEqual([{ pointNumber: 1, winningSide: 1 }]);
    });

    it('returns null when there is no row', async () => {
      const { pool } = makePool(() => ({ rows: [] }));
      const storage = new PointHistoryStorage(pool);
      expect(await storage.getByMatchUpId('absent')).toBeNull();
    });
  });

  describe('listByTournamentId', () => {
    it('maps every row and queries ordered by updated_at DESC', async () => {
      const { pool, calls } = makePool(() => ({
        rows: [
          { match_up_id: 'a', tournament_id: 't-1', provenance: 'official', version: 1, points: [], created_at: 'x', updated_at: 'y', parent_match_up_id: null, event_id: null, draw_id: null, match_up_format: null, runtime_state: null },
          { match_up_id: 'b', tournament_id: 't-1', provenance: 'official', version: 1, points: [], created_at: 'x', updated_at: 'y', parent_match_up_id: null, event_id: null, draw_id: null, match_up_format: null, runtime_state: null },
        ],
      }));
      const storage = new PointHistoryStorage(pool);

      const docs = await storage.listByTournamentId('t-1');

      expect(docs.map((d) => d.matchUpId)).toEqual(['a', 'b']);
      expect(calls[0].text).toContain('ORDER BY updated_at DESC');
      expect(calls[0].values[0]).toBe('t-1');
    });
  });

  describe('remove', () => {
    it('reports removed:true when a row was deleted', async () => {
      const { pool } = makePool(() => ({ rowCount: 1 }));
      const storage = new PointHistoryStorage(pool);
      expect(await storage.remove('mu-1')).toEqual({ removed: true });
    });

    it('reports removed:false when nothing matched', async () => {
      const { pool } = makePool(() => ({ rowCount: 0 }));
      const storage = new PointHistoryStorage(pool);
      expect(await storage.remove('absent')).toEqual({ removed: false });
    });
  });
});

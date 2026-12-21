import { describe, expect, it, vi } from 'vitest';
import { operatorDesk } from './operatorDesk';

// constants and types
import type { Pool } from 'pg';

describe('operator call projection', () => {
  it('keeps a call on its venue day and never exposes it on a hidden or unknown court', async () => {
    const calledAt = '2025-02-02T02:00:00Z';
    const row = { courtId: 'c', projected: true, embargo: null, calledAt };
    const data = {
      timeZone: 'America/New_York',
      courts: [{ courtId: 'c' }],
      matches: [row, { ...row, embargo: '2099-01-01' }, { ...row, courtId: 'other' }, { ...row, calledAt: 'bad' }],
    };
    const pool = { query: vi.fn().mockResolvedValue({ rows: [data] }) } as unknown as Pool;
    const read = (day: string) => operatorDesk(pool, '', ['u', 'p', 't', day]);
    const board = await read('2025-02-01');
    expect(board?.matches[0].placement).toMatchObject({ calledAt });
    expect(board?.matches.slice(1).map((m) => m.placement)).toEqual([null, null, { courtId: 'c' }]);
    expect(board?.matches.every((m) => !('calledAt' in m))).toBe(true);
    expect((await read('2025-02-02'))?.matches[0].placement).not.toHaveProperty('calledAt');
  });
});

import { describeMismatches, findPkMismatches } from './schemaGuard';
import { TABLE_META } from './tableMeta';

/**
 * `TABLE_META[t].pk` IS the `ON CONFLICT` target `buildUpsert` emits, so a build whose pk values
 * disagree with the database fails EVERY upsert for that table — and `applyBatch` is
 * skip-and-surface, so it logs, skips, and advances the cursor. Deletes keep applying. The
 * projection quietly loses rows.
 *
 * This has happened: a build with pre-022 pk values ran against post-022 constraints, and
 * `query_structures` lost most of its rows.
 *
 * One stale consumer is enough to cause that, which is why this guard is separate from the
 * singleton lock rather than folded into it.
 */

/** A pool whose pg_constraint query returns exactly the primary keys it is given. */
function poolReturning(pks: Record<string, string[]>) {
  return {
    query: vi.fn(async () => ({
      rows: Object.entries(pks).map(([table_name, columns]) => ({ table_name, columns })),
    })),
  } as any;
}

/** The primary keys that MATCH this build — derived from the registry, never restated. */
function matchingPks(): Record<string, string[]> {
  const pks: Record<string, string[]> = {};
  for (const [table, meta] of Object.entries(TABLE_META)) pks[`query_${table}`] = [...meta.pk];
  return pks;
}

describe('schemaGuard', () => {
  it('reports no mismatch when the database matches the registry', async () => {
    const mismatches = await findPkMismatches(poolReturning(matchingPks()));
    expect(mismatches).toEqual([]);
  });

  // The exact incident shape: a build that still believes in the single-column keys.
  it('catches a pre-022 build against a post-022 database', async () => {
    const stale = matchingPks();
    stale['query_structures'] = ['structure_id'];
    stale['query_match_ups'] = ['match_up_id'];

    const mismatches = await findPkMismatches(poolReturning(stale));

    expect(mismatches.map((m) => m.table).sort()).toEqual(['query_match_ups', 'query_structures']);
    const structures = mismatches.find((m) => m.table === 'query_structures');
    expect(structures).toMatchObject({
      expected: ['tournament_id', 'structure_id'],
      actual: ['structure_id'],
    });
  });

  it('treats COLUMN ORDER as a mismatch — a composite key is ordered, and the index only serves its prefix', async () => {
    const swapped = matchingPks();
    swapped['query_events'] = ['event_id', 'tournament_id'];

    const mismatches = await findPkMismatches(poolReturning(swapped));
    expect(mismatches.map((m) => m.table)).toEqual(['query_events']);
  });

  it('does NOT treat an absent table as a mismatch — migrations create them at boot', async () => {
    const partial = matchingPks();
    delete partial['query_structures'];

    const mismatches = await findPkMismatches(poolReturning(partial));
    expect(mismatches).toEqual([]);
  });

  it('names the tables, both key shapes, and the remedy', () => {
    const text = describeMismatches([
      { table: 'query_structures', expected: ['tournament_id', 'structure_id'], actual: ['structure_id'] },
    ]);

    expect(text).toContain('query_structures');
    expect(text).toContain('this build expects (tournament_id, structure_id)');
    expect(text).toContain('database has (structure_id)');
    // The consequence is the part that makes someone act, so it has to be in the message.
    expect(text).toMatch(/SKIPPED while the cursor advanced/);
    expect(text).toMatch(/Deploy the build that matches this database, or run the pending migrations/);
  });
});

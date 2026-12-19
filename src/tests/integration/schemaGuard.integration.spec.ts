import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { findPkMismatches, readPrimaryKeys } from '../../modules/projection/schemaGuard';
import { createScratchDatabase, Scratch } from './harness';
import { TABLE_META } from '../../modules/projection/tableMeta';

/**
 * The schema guard against a REAL database, because its unit tests cannot see the thing that
 * broke it.
 *
 * `readPrimaryKeys` aggregates `pg_attribute.attname`, whose type is `name`. `array_agg` over it
 * yields `name[]`, and node-postgres has NO parser for `name[]` — it hands back the raw literal
 * `{tournament_id,structure_id}` as a STRING. Array length then counts characters, so every table
 * looked mismatched, and `join()` was undefined, so the guard threw inside its own error message
 * and killed the process at boot. Production caught it: the deploy health check failed and
 * auto-rolled back.
 *
 * The unit mocks returned genuine JS arrays. They agreed with each other while disagreeing with
 * the driver — the mock-divergence shape. Only a real connection settles the row SHAPE, which
 * is why this spec exists alongside them rather than instead of them.
 */
describe('schemaGuard (real Postgres)', () => {
  let scratch: Scratch;

  // `createScratchDatabase` runs the whole migration chain through the SAME runner production
  // uses, so the schema under test is the one migrations actually produce.
  beforeAll(async () => {
    scratch = await createScratchDatabase('schemaguard');
  }, 120000);

  afterAll(async () => {
    await scratch?.drop();
  });

  it('returns real string ARRAYS, not the raw Postgres array literal', async () => {
    const pks = await readPrimaryKeys(scratch.pool);
    expect(pks.size).toBeGreaterThan(0);

    for (const [table, columns] of pks) {
      // The exact failure: a string here passed `length` checks by counting characters and blew
      // up on `join`. Assert the shape, not just the content.
      expect(Array.isArray(columns), `${table} columns should be an array`).toBe(true);
      expect(columns.every((c) => typeof c === 'string')).toBe(true);
      expect(columns.length).toBeGreaterThan(0);
      expect(String(columns[0])).not.toContain('{');
    }
  });

  it('reads the composite keys migrations 021 and 022 created, in ordinal order', async () => {
    const pks = await readPrimaryKeys(scratch.pool);

    expect(pks.get('query_events')).toEqual(['tournament_id', 'event_id']);
    expect(pks.get('query_structures')).toEqual(['tournament_id', 'structure_id']);
    expect(pks.get('query_match_up_competitors')).toEqual([
      'tournament_id',
      'match_up_id',
      'side_number',
      'competitor_index',
    ]);
  });

  it('finds NO mismatch — this build against the schema its own migrations produce', async () => {
    const mismatches = await findPkMismatches(scratch.pool);
    expect(mismatches).toEqual([]);
  });

  it('DOES find a mismatch once the database diverges from the registry', async () => {
    // Recreate the pre-022 key on one table; the guard must notice and name it.
    await scratch.pool.query('ALTER TABLE query_structures DROP CONSTRAINT query_structures_pkey');
    await scratch.pool.query('ALTER TABLE query_structures ADD CONSTRAINT query_structures_pkey PRIMARY KEY (structure_id)');

    const mismatches = await findPkMismatches(scratch.pool);
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0]).toMatchObject({
      table: 'query_structures',
      expected: [...TABLE_META.structures.pk],
      actual: ['structure_id'],
    });

    // restore, so a later spec in the same scratch database is not left with a broken key
    await scratch.pool.query('ALTER TABLE query_structures DROP CONSTRAINT query_structures_pkey');
    await scratch.pool.query(
      'ALTER TABLE query_structures ADD CONSTRAINT query_structures_pkey PRIMARY KEY (tournament_id, structure_id)',
    );
  });
});

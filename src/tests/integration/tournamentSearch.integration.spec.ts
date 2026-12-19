import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

import { QueryService } from '../../modules/query/query.service';
import { createScratchDatabase, Scratch } from './harness';

/**
 * Public tournament SEARCH, against a real read model.
 *
 * A search endpoint's whole job is which rows come back, so a mocked pool could only compare the SQL
 * against the string its own author wrote. The scratch database here runs the production
 * migration chain, which includes 023 — so `pg_trgm` and the trigram index are exercised too, and a
 * missing CREATE EXTENSION privilege would fail here rather than at a deploy.
 *
 * The fixture is deliberately mixed: published and unpublished, cancelled and not, two providers, and
 * a row with NULL start_date — the case that makes an ORDER BY without a unique tiebreaker unstable.
 */

describe('tournament search', () => {
  let scratch: Scratch;
  let pool: Pool;
  let svc: QueryService;

  beforeAll(async () => {
    scratch = await createScratchDatabase('search');
    pool = scratch.pool;
    svc = new QueryService(pool);

    const tournaments: Array<[string, string, boolean]> = [
      ['s-open-1', 'Riverside Open', true],
      ['s-open-2', 'Lakeside Open', true],
      ['s-classic', 'Mountain Classic', true],
      ['s-hidden', 'Hidden Open', false],
      ['s-nulldate', 'Undated Open', true],
      ['s-cancelled', 'Cancelled Open', true],
      // three tournaments sharing ONE start_date, inserted in DESCENDING id order: without a unique
      // final sort key their relative order is arbitrary, which is what makes the paging test below
      // able to fail. Inserted backwards so scan order and id order disagree.
      ['s-tie-c', 'Same Day Cup C', true],
      ['s-tie-b', 'Same Day Cup B', true],
      ['s-tie-a', 'Same Day Cup A', true],
      // Published INTENT with a read-time embargo. `s-withheld` is announced later;
      // `s-lifted` was announced already. Both are `published = true` — the difference is only
      // `visible_from`, which is the whole point of gating at read time.
      ['s-withheld', 'Withheld Open', true],
      ['s-lifted', 'Lifted Open', true],
    ];
    for (const [tournamentId, tournamentName, published] of tournaments) {
      await pool.query(
        `INSERT INTO query_tournaments (tournament_id, tournament_name, provider_id, published)
         VALUES ($1, $2, $3, $4)`,
        [tournamentId, tournamentName, tournamentId === 's-open-2' ? 'PROVIDER-B' : 'PROVIDER-A', published],
      );
    }

    // discovery rows: the facets under test
    await pool.query(
      `INSERT INTO query_tournament_discovery
         (tournament_id, provider_id, start_date, end_date, city, level_system, level_value,
          entries_close, event_count, genders, age_codes, category_types, cancelled_at)
       VALUES
         ('s-open-1','PROVIDER-A','2027-05-01','2027-05-03','Brno','NATIONAL-ASSOC','Level 5',
          '2027-04-01T00:00:00Z', 2, ARRAY['MALE'], ARRAY['U16'], ARRAY['AGE'], NULL),
         ('s-open-2','PROVIDER-B','2027-06-01','2027-06-03','Atlanta','NATIONAL-ASSOC','Level 3',
          '2027-05-01T00:00:00Z', 1, ARRAY['FEMALE'], ARRAY['U12','U14'], ARRAY['AGE'], NULL),
         ('s-classic','PROVIDER-A','2027-07-01','2027-07-03','Denver','ITF','World Tour',
          '2027-06-01T00:00:00Z', 3, ARRAY['MALE','FEMALE'], ARRAY['ADULT'], ARRAY['RATING'], NULL),
         ('s-hidden','PROVIDER-A','2027-05-10','2027-05-12','Nowhere','NATIONAL-ASSOC','Level 5',
          '2027-04-10T00:00:00Z', 1, ARRAY['MALE'], ARRAY['U16'], ARRAY['AGE'], NULL),
         ('s-nulldate','PROVIDER-A',NULL,NULL,NULL,NULL,NULL,
          NULL, 0, NULL, NULL, NULL, NULL),
         ('s-cancelled','PROVIDER-A','2027-08-01','2027-08-03','Austin','NATIONAL-ASSOC','Level 5',
          '2027-07-01T00:00:00Z', 1, ARRAY['MALE'], ARRAY['U16'], ARRAY['AGE'], '2027-02-01T00:00:00Z'),
         ('s-tie-c','PROVIDER-A','2027-09-01','2027-09-02','Tie City',NULL,NULL,NULL,1,NULL,NULL,NULL,NULL),
         ('s-tie-b','PROVIDER-A','2027-09-01','2027-09-02','Tie City',NULL,NULL,NULL,1,NULL,NULL,NULL,NULL),
         ('s-tie-a','PROVIDER-A','2027-09-01','2027-09-02','Tie City',NULL,NULL,NULL,1,NULL,NULL,NULL,NULL),
         ('s-withheld','PROVIDER-A','2027-10-01','2027-10-02','Later City',NULL,NULL,NULL,1,NULL,NULL,NULL,NULL),
         ('s-lifted','PROVIDER-A','2027-10-05','2027-10-06','Earlier City',NULL,NULL,NULL,1,NULL,NULL,NULL,NULL)`,
    );

    // The embargo instants are set relative to NOW so the test cannot rot: a hard-coded future date
    // becomes a past date eventually, and the spec would then assert the opposite of its name.
    await pool.query(
      `UPDATE query_tournaments SET visible_from = now() + interval '30 days' WHERE tournament_id = 's-withheld'`,
    );
    await pool.query(
      `UPDATE query_tournaments SET visible_from = now() - interval '1 day' WHERE tournament_id = 's-lifted'`,
    );
  }, 90000);

  afterAll(async () => {
    await scratch?.drop();
  });

  const ids = (result: { tournaments: Array<{ tournamentId: string }> }) =>
    result.tournaments.map((t) => t.tournamentId);

  it('returns only published tournaments — an unpublished one is absent', async () => {
    const result = await svc.searchTournaments({});
    expect(ids(result)).not.toContain('s-hidden');
    // control: the fixture really does contain it, so the absence is the gate and not an empty table
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM query_tournaments WHERE tournament_id='s-hidden'`,
    );
    expect(rows[0].n).toBe(1);
  });

  it('matches a name substring, case-insensitively', async () => {
    const result = await svc.searchTournaments({ q: 'open' });
    expect([...ids(result)].sort((a, b) => a.localeCompare(b))).toEqual([
      's-cancelled',
      // 's-lifted' is "Lifted Open" — an embargo that has passed, so it matches like any other row.
      // 's-withheld' is "Withheld Open" and is deliberately ABSENT: its embargo is still pending.
      's-lifted',
      's-nulldate',
      's-open-1',
      's-open-2',
    ]);
    expect(ids(await svc.searchTournaments({ q: 'RIVERSIDE' }))).toEqual(['s-open-1']);
  });

  it('reports the whole match set while returning one page', async () => {
    const page = await svc.searchTournaments({ limit: 2 });
    expect(page.tournaments).toHaveLength(2);
    // 8 originally visible rows + `s-lifted`; `s-withheld` is excluded by the embargo gate
    expect(page.paging).toMatchObject({ total: 9, returned: 2, limit: 2, offset: 0, hasMore: true });
  });

  it('pages without repeating or skipping a row, even across tied dates and a NULL start_date', async () => {
    const seen: string[] = [];
    for (let offset = 0; offset < 10; offset += 1) {
      const page = await svc.searchTournaments({ limit: 1, offset });
      seen.push(...ids(page));
    }
    expect(seen).toHaveLength(9);
    expect(new Set(seen).size).toBe(9); // no repeats
    expect(seen).toContain('s-nulldate'); // and nothing skipped
  });

  it('breaks a tie on the unique key, so tied dates have ONE defined order', async () => {
    // the three tied rows were inserted in descending id order; the tiebreaker is what makes this ascend
    const tied = ids(await svc.searchTournaments({ q: 'Same Day Cup' }));
    expect(tied).toEqual(['s-tie-a', 's-tie-b', 's-tie-c']);
  });

  it('says hasMore is false on the last page', async () => {
    const last = await svc.searchTournaments({ limit: 2, offset: 7 });
    expect(last.paging.hasMore).toBe(false);
    expect(last.paging.returned).toBe(2);
  });

  it('filters by provider, level and date range', async () => {
    expect(ids(await svc.searchTournaments({ providerId: 'PROVIDER-B' }))).toEqual(['s-open-2']);
    expect(ids(await svc.searchTournaments({ levelSystem: 'ITF' }))).toEqual(['s-classic']);
    expect(ids(await svc.searchTournaments({ levelValue: 'Level 3' }))).toEqual(['s-open-2']);
    const june = await svc.searchTournaments({ startAfter: '2027-06-01', startBefore: '2027-06-30' });
    expect(ids(june)).toEqual(['s-open-2']);
  });

  it('filters array facets by overlap', async () => {
    expect([...ids(await svc.searchTournaments({ genders: ['FEMALE'] }))].sort((a, b) => a.localeCompare(b))).toEqual([
      's-classic',
      's-open-2',
    ]);
    expect(ids(await svc.searchTournaments({ ageCodes: ['U12'] }))).toEqual(['s-open-2']);
    expect(ids(await svc.searchTournaments({ categoryTypes: ['RATING'] }))).toEqual(['s-classic']);
  });

  it('derives nothing about registration state, but returns the facts it is derived from', async () => {
    const stillOpen = await svc.searchTournaments({ entriesCloseAfter: '2027-05-15T00:00:00Z' });
    expect([...ids(stillOpen)].sort((a, b) => a.localeCompare(b))).toEqual(['s-cancelled', 's-classic']);
    const row = (await svc.searchTournaments({ q: 'Riverside' })).tournaments[0];
    expect(row.entriesClose).toBeDefined();
    expect((row as any).registrationState).toBeUndefined();
  });

  it('includes a cancelled tournament unless asked to exclude it', async () => {
    expect(ids(await svc.searchTournaments({ q: 'Cancelled' }))).toEqual(['s-cancelled']);
    expect(ids(await svc.searchTournaments({ q: 'Cancelled', excludeCancelled: true }))).toEqual([]);
  });

  it('returns calendar days as strings, not shifted instants', async () => {
    const row = (await svc.searchTournaments({ q: 'Riverside' })).tournaments[0];
    expect(row.startDate).toBe('2027-05-01');
    expect(row.endDate).toBe('2027-05-03');
  });

  it('clamps a hostile limit instead of returning everything', async () => {
    const result = await svc.searchTournaments({ limit: 10_000 });
    expect(result.paging.limit).toBe(100);
  });

  it('WITHHOLDS a tournament whose information embargo has not lifted', async () => {
    const result = await svc.searchTournaments({ q: 'Open' });
    expect(ids(result)).not.toContain('s-withheld');

    // Control: the row exists, and is `published = true`. Its absence is the embargo gate and not a
    // missing fixture or an unpublished flag — without this, the assertion above passes for the
    // wrong reason.
    const { rows } = await pool.query(
      `SELECT published, visible_from > now() AS pending FROM query_tournaments WHERE tournament_id='s-withheld'`,
    );
    expect(rows[0]).toMatchObject({ published: true, pending: true });
  });

  it('shows a tournament whose embargo HAS lifted, with no re-projection in between', async () => {
    const result = await svc.searchTournaments({ q: 'Lifted' });
    expect(ids(result)).toEqual(['s-lifted']);
  });

  it('withholds it from every facet, not only the unfiltered list', async () => {
    // A gate applied in one code path and not another is how a leak survives review.
    for (const params of [
      {},
      { q: 'Withheld' },
      { providerId: 'PROVIDER-A' },
      { startAfter: '2027-01-01', startBefore: '2027-12-31' },
      { excludeCancelled: true },
    ]) {
      expect(ids(await svc.searchTournaments(params)), JSON.stringify(params)).not.toContain('s-withheld');
    }
  });

  it('counts only what it would show — the total excludes the withheld row', async () => {
    const all = await svc.searchTournaments({ limit: 100 });
    expect(all.paging.total).toBe(all.tournaments.length);
    expect(ids(all)).not.toContain('s-withheld');
  });

  it('uses the partial index from migration 024 for the withheld rows', async () => {
    const { rows } = await pool.query(
      `SELECT indexname FROM pg_indexes
        WHERE tablename='query_tournaments' AND indexname='query_tournaments_visible_from_idx'`,
    );
    expect(rows).toHaveLength(1);
  });

  it('uses the trigram index from migration 023 for the name predicate', async () => {
    const { rows } = await pool.query(
      `SELECT indexname FROM pg_indexes WHERE tablename='query_tournaments' AND indexname='query_tournaments_name_trgm_idx'`,
    );
    expect(rows).toHaveLength(1);
  });
});

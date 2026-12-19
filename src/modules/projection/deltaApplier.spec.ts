import { buildDelete, buildDeltaSql, buildUpdate, buildUpsert, OutboxRow } from './deltaApplier';

describe('deltaApplier.buildUpsert', () => {
  it('builds a full upsert with updated_at=now() in insert + update', () => {
    const { text, values } = buildUpsert('tournaments', {
      tournament_id: 't1',
      tournament_name: 'Open',
      provider_id: 'PROVIDER-A',
      start_date: '2026-05-01',
      end_date: '2026-05-03',
      city: 'Town',
    });
    expect(text).toContain('INSERT INTO "query_tournaments"');
    expect(text).toContain('"updated_at") VALUES ($1, $2, $3, $4, $5, $6, now())');
    expect(text).toContain('ON CONFLICT ("tournament_id") DO UPDATE SET');
    expect(text).toContain('"tournament_name" = EXCLUDED."tournament_name"');
    expect(text).toContain('updated_at = now()');
    expect(text).not.toContain('"tournament_id" = EXCLUDED'); // pk not in SET
    expect(values).toEqual(['t1', 'Open', 'PROVIDER-A', '2026-05-01', '2026-05-03', 'Town']);
  });

  it('builds an events upsert (tournament-scoped pk, updated_at, category/format columns)', () => {
    const { text, values } = buildUpsert('events', {
      event_id: 'e1',
      tournament_id: 't1',
      provider_id: 'PROVIDER-A',
      event_name: 'Singles',
      event_type: 'SINGLES',
      gender: 'MALE',
      category_name: 'U18',
      match_up_format: 'SET3-S:6/TB7',
      start_date: '2026-05-01',
      end_date: '2026-05-03',
      published: true,
    });
    expect(text).toContain('INSERT INTO "query_events"');
    // (tournament_id, event_id) since migration 021. `event_id` alone let two tournaments
    // sharing a source event id overwrite each other — the conflict target rewrote
    // `tournament_id`, moving the row between tournaments. Every ingested college dual carries
    // `eventId = 'dual'`.
    expect(text).toContain('ON CONFLICT ("tournament_id", "event_id") DO UPDATE SET');
    expect(text).toContain('"match_up_format" = EXCLUDED."match_up_format"');
    expect(text).toContain('updated_at = now()');
    expect(text).not.toContain('"event_id" = EXCLUDED'); // pk not in SET
    expect(text).not.toContain('"tournament_id" = EXCLUDED'); // pk not in SET, so it cannot be rewritten
    expect(values).toEqual([
      'e1',
      't1',
      'PROVIDER-A',
      'Singles',
      'SINGLES',
      'MALE',
      'U18',
      'SET3-S:6/TB7',
      '2026-05-01',
      '2026-05-03',
      true,
    ]);
  });

  // An event's SANCTIONING ORIGIN (migration 017). origin_tournament_id is the origin
  // organisation's tournamentId and is deliberately independent of tournament_id — one
  // record can carry events sanctioned by several organisations. Asserting the values
  // array proves the columns survive the allow-list rather than being silently dropped.
  it('carries the event origin columns through an upsert, independent of tournament_id', () => {
    const { text, values } = buildUpsert('events', {
      event_id: 'e1',
      tournament_id: 'carrier-record-id',
      origin_organisation_id: 'ORG-C',
      origin_tournament_id: 'org-4471',
      origin_event_id: 'org-ev-9',
    });
    expect(text).toContain('"origin_organisation_id"');
    expect(text).toContain('"origin_tournament_id" = EXCLUDED."origin_tournament_id"');
    expect(values).toEqual(['e1', 'carrier-record-id', 'ORG-C', 'org-4471', 'org-ev-9']);
  });

  it('builds a participant_publish upsert and includes tournaments.published in the allow-list', () => {
    const pp = buildUpsert('participant_publish', { tournament_id: 't1', published: true, embargo: null });
    expect(pp.text).toContain('INSERT INTO "query_participant_publish"');
    expect(pp.text).toContain('ON CONFLICT ("tournament_id") DO UPDATE SET');
    expect(pp.text).toContain('updated_at = now()');
    expect(pp.values).toEqual(['t1', true, null]);

    // tournaments now carries the aggregate published flag
    const t = buildUpsert('tournaments', { tournament_id: 't1', tournament_name: 'Open', published: false });
    expect(t.text).toContain('"published" = EXCLUDED."published"');
    expect(t.values).toEqual(['t1', 'Open', false]);
  });

  it('builds an order_of_play upsert (array columns) and a scheduling_profile composite upsert', () => {
    const oop = buildUpsert('order_of_play', {
      tournament_id: 't1',
      published: true,
      scheduled_dates: ['2025-01-05'],
      event_ids: null,
      embargo: null,
    });
    expect(oop.text).toContain('INSERT INTO "query_order_of_play"');
    expect(oop.text).toContain('ON CONFLICT ("tournament_id") DO UPDATE SET');
    expect(oop.text).toContain('updated_at = now()');
    expect(oop.values).toEqual(['t1', true, ['2025-01-05'], null, null]);

    const sp = buildUpsert('scheduling_profile', {
      tournament_id: 't1',
      schedule_date: '2025-01-05',
      venue_id: 'v1',
      round_order: 0,
      draw_id: 'd1',
      round_number: 1,
    });
    expect(sp.text).toContain('INSERT INTO "query_scheduling_profile"');
    expect(sp.text).toContain(
      'ON CONFLICT ("tournament_id", "schedule_date", "venue_id", "round_order") DO UPDATE SET',
    );
    expect(sp.text).not.toContain('updated_at');

    const del = buildDelete('scheduling_profile', { tournament_id: 't1' });
    expect(del.text).toBe('DELETE FROM "query_scheduling_profile" WHERE "tournament_id" = $1');
  });

  it('builds a courts upsert (single pk, no updated_at) and deletes courts by venue_id', () => {
    const up = buildUpsert('courts', {
      court_id: 'c1',
      venue_id: 'v1',
      tournament_id: 't1',
      court_name: 'Court 1',
      indoor_outdoor: 'INDOOR',
      surface_category: 'HARD',
    });
    expect(up.text).toContain('INSERT INTO "query_courts"');
    expect(up.text).toContain('ON CONFLICT ("court_id") DO UPDATE SET');
    expect(up.text).not.toContain('updated_at');
    expect(up.values).toEqual(['c1', 'v1', 't1', 'Court 1', 'INDOOR', 'HARD']);

    const del = buildDelete('courts', { venue_id: 'v1' });
    expect(del.text).toBe('DELETE FROM "query_courts" WHERE "venue_id" = $1');
  });

  it('builds a draws upsert (tournament-scoped pk, updated_at) and a structures upsert (no updated_at)', () => {
    const draw = buildUpsert('draws', {
      draw_id: 'd1',
      tournament_id: 't1',
      event_id: 'e1',
      draw_name: 'Main',
      draw_type: 'SINGLE_ELIMINATION',
    });
    expect(draw.text).toContain('INSERT INTO "query_draws"');
    expect(draw.text).toContain('ON CONFLICT ("tournament_id", "draw_id") DO UPDATE SET');
    expect(draw.text).toContain('updated_at = now()');

    const structure = buildUpsert('structures', {
      structure_id: 's1',
      tournament_id: 't1',
      draw_id: 'd1',
      stage: 'MAIN',
      stage_sequence: 1,
      structure_type: 'ITEM',
    });
    expect(structure.text).toContain('INSERT INTO "query_structures"');
    expect(structure.text).toContain('ON CONFLICT ("tournament_id", "structure_id") DO UPDATE SET');
    expect(structure.text).not.toContain('updated_at');
    // order follows READ_MODEL_COLUMNS.structures, not the fixture's key order
    expect(structure.values).toEqual(['s1', 'd1', 't1', 'MAIN', 1, 'ITEM']);
  });

  it('builds a composite-pk seeds upsert (tournament_id + structure_id + seed_number, no updated_at)', () => {
    const { text, values } = buildUpsert('seeds', {
      structure_id: 's1',
      seed_number: 1,
      tournament_id: 't1',
      event_id: 'e1',
      draw_id: 'd1',
      seed_value: '1',
      participant_id: 'p1',
      provider_id: 'PROVIDER-A',
    });
    expect(text).toContain('INSERT INTO "query_seeds"');
    expect(text).toContain('ON CONFLICT ("tournament_id", "structure_id", "seed_number") DO UPDATE SET');
    expect(text).not.toContain('updated_at'); // fine-grained fact, no updated_at
    expect(values).toEqual(['s1', 1, 't1', 'e1', 'd1', '1', 'p1', 'PROVIDER-A']);
  });

  it('builds a composite-pk upsert (match_up_competitors, no updated_at)', () => {
    const { text } = buildUpsert('match_up_competitors', {
      match_up_id: 'm1',
      tournament_id: 't1',
      side_number: 1,
      competitor_index: 0,
      person_id: '1001',
    });
    expect(text).toContain(
      'ON CONFLICT ("tournament_id", "match_up_id", "side_number", "competitor_index") DO UPDATE SET',
    );
    expect(text).toContain('"person_id" = EXCLUDED."person_id"');
    expect(text).not.toContain('now()');
  });

  it('supports a partial upsert (slim MODIFY_MATCHUP result) — only provided columns', () => {
    const { text, values } = buildUpsert('match_ups', {
      match_up_id: 'm1',
      tournament_id: 't1',
      match_up_status: 'COMPLETED',
      winning_side: 1,
      score_string: '6-1 6-1',
    });
    expect(text).toContain('"match_up_status" = EXCLUDED."match_up_status"');
    expect(text).not.toContain('"draw_id"'); // untouched columns not present
    expect(values).toEqual(['m1', 't1', 'COMPLETED', 1, '6-1 6-1']);
  });

  it('drops unknown columns defensively', () => {
    const { text, values } = buildUpsert('tournaments', { tournament_id: 't1', hacker: "'; DROP TABLE" });
    expect(text).not.toContain('hacker');
    expect(values).toEqual(['t1']);
  });

  it('throws when the primary key is incomplete', () => {
    expect(() => buildUpsert('match_up_competitors', { match_up_id: 'm1', side_number: 1 })).toThrow(/missing pk/);
  });

  it('uses DO NOTHING when every column is part of the pk (tournament_venues)', () => {
    const { text } = buildUpsert('tournament_venues', { tournament_id: 't1', venue_id: 'v1' });
    expect(text).toContain('ON CONFLICT ("tournament_id", "venue_id") DO NOTHING');
  });

  it('throws on an unknown table', () => {
    expect(() => buildUpsert('secrets', { id: 1 })).toThrow(/unknown read-model table/);
  });
});

describe('deltaApplier.buildDelete', () => {
  it('deletes a whole draw by draw_id (WHERE-clause key)', () => {
    const { text, values } = buildDelete('match_ups', { draw_id: 'd1' });
    expect(text).toBe('DELETE FROM "query_match_ups" WHERE "draw_id" = $1');
    expect(values).toEqual(['d1']);
  });

  it('deletes all of a structure’s seeds by structure_id (seeds re-project = delete + reinsert)', () => {
    const { text, values } = buildDelete('seeds', { structure_id: 's1' });
    expect(text).toBe('DELETE FROM "query_seeds" WHERE "structure_id" = $1');
    expect(values).toEqual(['s1']);
  });

  it('deletes by a composite key', () => {
    const { text, values } = buildDelete('entries', { tournament_id: 't1', event_id: 'e1' });
    expect(text).toBe(`DELETE FROM "query_entries" WHERE "tournament_id" = $1 AND "event_id" = $2`);
    expect(values).toEqual(['t1', 'e1']);
  });

  it('refuses an unfiltered delete (no valid key column)', () => {
    expect(() => buildDelete('match_ups', { bogus: 'x' })).toThrow(/refusing unfiltered delete/);
  });
});

describe('the change guard: a delta that repeats what a row holds writes nothing', () => {
  it('an upsert updates only when a written column differs, comparing the existing row with EXCLUDED', () => {
    const { text } = buildUpsert('tournaments', { tournament_id: 't1', tournament_name: 'Open', provider_id: 'p1' });
    expect(text).toContain('INSERT INTO "query_tournaments" AS target (');
    expect(text).toMatch(
      /DO UPDATE SET .* WHERE \(target\."tournament_name", target\."provider_id"\) IS DISTINCT FROM \(EXCLUDED\."tournament_name", EXCLUDED\."provider_id"\)$/,
    );
    // updated_at moves only with a real change: it is in the SET, never in the comparison
    expect(text).not.toMatch(/target\."updated_at"/);
  });

  it('an upsert of the primary key alone has nothing to update and does nothing on conflict', () => {
    const { text } = buildUpsert('tournaments', { tournament_id: 't1' });
    expect(text).toContain('ON CONFLICT ("tournament_id") DO NOTHING');
    expect(text).not.toContain('IS DISTINCT FROM');
  });
});

describe('deltaApplier.buildUpdate', () => {
  it('stamps person_id on competitors by participant (SET then WHERE placeholders)', () => {
    const { text, values } = buildUpdate(
      'match_up_competitors',
      { person_id: 'canon-9', link_source: 'canonical' },
      { individual_participant_id: 'pa-1' },
    );
    expect(text).toBe(
      'UPDATE "query_match_up_competitors" SET "person_id" = $1, "link_source" = $2 WHERE "individual_participant_id" = $3 AND ("person_id", "link_source") IS DISTINCT FROM ($1, $2)',
    );
    expect(values).toEqual(['canon-9', 'canonical', 'pa-1']);
  });

  it('refuses an unfiltered update (no valid key column)', () => {
    expect(() => buildUpdate('entries', { person_id: 'x' }, { bogus: 'y' })).toThrow(/refusing unfiltered update/);
  });

  // The competitors table gained tournament_id in migration 017 precisely so the
  // participant-keyed UPDATEs could be scoped — buildUpdate has no join. This asserts the
  // column survives `pickColumns`: an unlisted key column is SILENTLY DROPPED, so a
  // producer emitting tournament_id against a stale allow-list would degrade to the old
  // table-wide statement with no error anywhere.
  it('scopes a competitor update by tournament_id', () => {
    const { text, values } = buildUpdate(
      'match_up_competitors',
      { participant_name: 'Pete Sampras' },
      { tournament_id: 't-1', individual_participant_id: 'pa-1' },
    );
    expect(text).toBe(
      'UPDATE "query_match_up_competitors" SET "participant_name" = $1 WHERE "tournament_id" = $2 AND "individual_participant_id" = $3 AND ("participant_name") IS DISTINCT FROM ($1)',
    );
    expect(values).toEqual(['Pete Sampras', 't-1', 'pa-1']);
  });

  it('scopes the TEAM-grain competitor update by tournament_id', () => {
    const { text, values } = buildUpdate(
      'match_up_competitors',
      { participant_name: 'Team A' },
      { tournament_id: 't-1', side_participant_id: 'pa-1', participant_type: 'TEAM' },
    );
    // predicate order follows the ALLOW-LIST (participant_type precedes
    // side_participant_id there), not the key object — see the delete cases below
    expect(text).toContain('WHERE "tournament_id" = $2 AND "participant_type" = $3 AND "side_participant_id" = $4');
    expect(values).toEqual(['Team A', 't-1', 'TEAM', 'pa-1']);
  });

  // Scoped deletes on the tables that carry the column. Before migration 017's sweep these
  // filtered on draw_id / event_id / match_up_id alone.
  //
  // Asserted order-agnostically ON PURPOSE: `pickColumns` emits key columns in ALLOW-LIST
  // order, not in the order the caller wrote them, so `{ tournament_id, draw_id }` becomes
  // `WHERE draw_id = $1 AND tournament_id = $2` on structures and the reverse on match_ups.
  // Both predicates are AND-ed either way; pinning the order would test the allow-list's
  // layout rather than the scoping.
  it.each([
    ['match_ups', { tournament_id: 't-1', draw_id: 'd1' }, ['tournament_id', 'draw_id']],
    ['structures', { tournament_id: 't-1', draw_id: 'd1' }, ['tournament_id', 'draw_id']],
    ['seeds', { tournament_id: 't-1', structure_id: 's1' }, ['tournament_id', 'structure_id']],
    ['courts', { tournament_id: 't-1', venue_id: 'v1' }, ['tournament_id', 'venue_id']],
    ['events', { tournament_id: 't-1', event_id: 'e1' }, ['tournament_id', 'event_id']],
  ])('scopes a %s delete by tournament_id alongside the entity key', (table, key, expectedColumns) => {
    const { text, values } = buildDelete(table as string, key as Record<string, any>);
    for (const column of expectedColumns as string[]) expect(text).toContain(`"${column}" = $`);
    expect(values).toHaveLength(2);
    expect(new Set(values)).toEqual(new Set(Object.values(key as Record<string, any>)));
  });

  it('throws when there are no valid SET columns', () => {
    expect(() => buildUpdate('entries', { bogus: 'x' }, { participant_id: 'p' })).toThrow(/no valid SET columns/);
  });
});

describe('deltaApplier.buildDeltaSql', () => {
  const base: OutboxRow = {
    seq: 1,
    tournament_id: 't1',
    op: 'upsert',
    table_name: 'tournaments',
    row_key: {},
    row_data: null,
    topic: null,
  };

  it('routes upsert deltas', () => {
    const sql = buildDeltaSql({ ...base, row_data: { tournament_id: 't1', tournament_name: 'Open' } });
    expect(sql.text).toContain('INSERT INTO "query_tournaments"');
  });

  it('routes delete deltas', () => {
    const sql = buildDeltaSql({ ...base, op: 'delete', table_name: 'match_ups', row_key: { draw_id: 'd1' } });
    expect(sql.text).toContain('DELETE FROM "query_match_ups"');
  });

  it('routes update deltas', () => {
    const sql = buildDeltaSql({
      ...base,
      op: 'update',
      table_name: 'entries',
      row_key: { participant_id: 'p' },
      row_data: { person_id: 'c' },
    });
    expect(sql.text).toContain('UPDATE "query_entries" SET');
  });

  it('carries the draw-progression edges through an upsert (allow-list guard)', () => {
    // pickColumns SILENTLY DROPS any column missing from tableMeta, so a producer
    // emitting winner_/loser_match_up_id against an un-updated allow-list would lose
    // them with no error at all — the exact failure this guard exists to catch.
    const sql = buildDeltaSql({
      ...base,
      table_name: 'match_ups',
      row_data: {
        match_up_id: 'm1',
        tournament_id: 't1',
        round_position: 3,
        winner_match_up_id: 'm-next',
        loser_match_up_id: 'm-consolation',
      },
    });
    expect(sql.text).toContain('"winner_match_up_id"');
    expect(sql.text).toContain('"loser_match_up_id"');
    expect(sql.text).toContain('"round_position"');
    expect(sql.values).toContain(3);
    expect(sql.values).toContain('m-next');
    expect(sql.values).toContain('m-consolation');
  });

  it('a NULL progression edge is written, not skipped (removing a feed must clear it)', () => {
    // NULL is meaningful here: a terminal matchUp has no winner target, and removing a
    // playoff clears loser_match_up_id on the matchUps that fed it. If a null were
    // dropped the stale edge would survive the update forever.
    const sql = buildDeltaSql({
      ...base,
      table_name: 'match_ups',
      row_data: { match_up_id: 'm1', tournament_id: 't1', winner_match_up_id: null, loser_match_up_id: null },
    });
    expect(sql.text).toContain('"winner_match_up_id"');
    expect(sql.values).toContain(null);
  });

  it('throws on a null-row_data upsert and an unknown op', () => {
    expect(() => buildDeltaSql({ ...base, row_data: null })).toThrow(/null row_data/);
    expect(() => buildDeltaSql({ ...base, op: 'sideways' })).toThrow(/unknown delta op/);
  });
});

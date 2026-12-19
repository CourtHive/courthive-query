import { matchUpPubliclyVisible, tournamentPubliclyVisible } from './publicVisibility';
import { BRACKET_SQL, buildBracketView, competitorParticipantIds, tournamentCompleted } from './bracketQuery';

// constants and types
import type { BracketCompetitorRow, BracketMatchUpRow, BracketRows, BracketStructureRow } from './bracketQuery';

/**
 * Rows → BracketView. The SQL gates visibility; these tests pin the SHAPING rules, plus the one
 * defensive property the builder adds on top of the SQL: nothing is emitted that is not anchored to
 * a matchUp it was given.
 */

const MAIN = 'st-main';
const CONSOLATION = 'st-cons';

function structure(id: string, extra: Partial<BracketStructureRow> = {}): BracketStructureRow {
  return {
    structure_id: id,
    structure_name: id === MAIN ? 'Main' : 'Consolation',
    stage: id === MAIN ? 'MAIN' : 'CONSOLATION',
    stage_sequence: 1,
    structure_type: 'ITEM',
    structure_order: id === MAIN ? 1 : 2,
    parent_structure_id: null,
    ...extra,
  };
}

function matchUp(id: string, extra: Partial<BracketMatchUpRow> = {}): BracketMatchUpRow {
  return {
    match_up_id: id,
    structure_id: MAIN,
    round_number: 1,
    round_position: 1,
    round_name: null,
    match_up_status: 'COMPLETED',
    winning_side: 1,
    score_string: '6-1 6-1',
    winner_match_up_id: null,
    loser_match_up_id: null,
    ...extra,
  };
}

function singles(matchUpId: string, sideNumber: number, participantId: string, name: string): BracketCompetitorRow {
  return {
    match_up_id: matchUpId,
    side_number: sideNumber,
    competitor_index: 0,
    participant_type: 'INDIVIDUAL',
    side_participant_id: participantId,
    individual_participant_id: participantId,
    participant_name: name,
  };
}

/** A four-player single-elimination draw: two semis feeding a final, one semi decided by a BYE. */
function fourDraw(): BracketRows {
  return {
    tournamentId: 't-1',
    draw: { draw_id: 'd-1', draw_name: 'Boys 16', draw_type: 'SINGLE_ELIMINATION' },
    projectionPosition: '4711',
    structures: [structure(CONSOLATION), structure(MAIN)],
    matchUps: [
      // deliberately out of order: the builder orders rounds and positions itself
      matchUp('final', { round_number: 2, round_position: 1, round_name: 'F' }),
      matchUp('sf-2', {
        round_position: 2,
        round_name: 'SF',
        match_up_status: 'BYE',
        winning_side: null,
        score_string: null,
        winner_match_up_id: 'final',
      }),
      matchUp('sf-1', { round_name: 'SF', winner_match_up_id: 'final' }),
    ],
    competitors: [
      singles('sf-1', 1, 'p-alice', 'Alice'),
      singles('sf-1', 2, 'p-bea', 'Bea'),
      singles('sf-2', 1, 'p-cora', 'Cora'),
      singles('final', 1, 'p-alice', 'Alice'),
      singles('final', 2, 'p-cora', 'Cora'),
    ],
    seeds: [{ structure_id: MAIN, seed_number: 1, seed_value: '1', participant_id: 'p-alice' }],
  };
}

describe('buildBracketView', () => {
  it('carries the draw identity and the projection position as a number', () => {
    const view = buildBracketView(fourDraw());
    expect(view).toMatchObject({
      tournamentId: 't-1',
      drawId: 'd-1',
      drawName: 'Boys 16',
      drawType: 'SINGLE_ELIMINATION',
      projectionPosition: 4711,
    });
  });

  it('keys matchUps by id and orders rounds and positions within a structure', () => {
    const view = buildBracketView(fourDraw());
    expect(Object.keys(view.matchUps).sort((a, b) => a.localeCompare(b, 'en'))).toEqual(['final', 'sf-1', 'sf-2']);
    expect(view.structures.map((s) => s.structureId)).toEqual([MAIN]);
    expect(view.structures[0].rounds).toEqual([
      { roundNumber: 1, roundName: 'SF', matchUpIds: ['sf-1', 'sf-2'] },
      { roundNumber: 2, roundName: 'F', matchUpIds: ['final'] },
    ]);
  });

  it('carries feeder edges between visible matchUps', () => {
    const view = buildBracketView(fourDraw());
    expect(view.matchUps['sf-1'].winnerMatchUpId).toBe('final');
    expect(view.matchUps['sf-2'].winnerMatchUpId).toBe('final');
    expect(view.matchUps.final.winnerMatchUpId).toBeUndefined();
  });

  it('drops an edge whose target is not in the view, so it never names an unpublished matchUp', () => {
    const rows = fourDraw();
    rows.matchUps = rows.matchUps.map((row) =>
      row.match_up_id === 'sf-1' ? { ...row, loser_match_up_id: 'cons-hidden' } : row,
    );
    const view = buildBracketView(rows);
    expect(view.matchUps['sf-1'].loserMatchUpId).toBeUndefined();
    expect(JSON.stringify(view)).not.toContain('cons-hidden');
  });

  it('marks the empty side of a BYE matchUp as the bye, and leaves an unfilled side bare', () => {
    const rows = fourDraw();
    rows.competitors = rows.competitors.filter((row) => !(row.match_up_id === 'final' && row.side_number === 2));
    const view = buildBracketView(rows);

    expect(view.matchUps['sf-2'].sides).toEqual([
      { sideNumber: 1, participantId: 'p-cora' },
      { sideNumber: 2, bye: true },
    ]);
    // an empty side of a non-BYE matchUp is unknown, not a bye
    expect(view.matchUps.final.sides[1]).toEqual({ sideNumber: 2 });
  });

  it('side-loads a participant who appears in two matchUps exactly once', () => {
    const view = buildBracketView(fourDraw());
    expect(Object.keys(view.participants).sort((a, b) => a.localeCompare(b, 'en'))).toEqual([
      'p-alice',
      'p-bea',
      'p-cora',
    ]);
    expect(view.participants['p-alice']).toEqual({
      participantId: 'p-alice',
      participantType: 'INDIVIDUAL',
      participantName: 'Alice',
    });
    expect(view.matchUps['sf-1'].sides[0].participantId).toBe('p-alice');
    expect(view.matchUps.final.sides[0].participantId).toBe('p-alice');
  });

  it('attaches seeds from the matchUp structure', () => {
    const view = buildBracketView(fourDraw());
    expect(view.matchUps['sf-1'].sides[0].seed).toEqual({ seedNumber: 1, seedValue: '1' });
    expect(view.matchUps['sf-1'].sides[1].seed).toBeUndefined();
  });

  it('excludes an unpublished matchUp: its competitors, participants and structure never appear', () => {
    // The SQL already withholds an unpublished matchUp's row; competitor rows that slip through for a
    // matchUp the builder was not given must not surface anything.
    const rows = fourDraw();
    rows.competitors.push(singles('cons-1', 1, 'p-hidden', 'Hidden Player'), singles('cons-1', 2, 'p-bea', 'Bea'));
    const view = buildBracketView(rows);

    expect(view.matchUps['cons-1']).toBeUndefined();
    expect(view.participants['p-hidden']).toBeUndefined();
    expect(view.structures.find((s) => s.structureId === CONSOLATION)).toBeUndefined();
    expect(JSON.stringify(view)).not.toContain('Hidden Player');
  });

  it('includes a second structure once it has a visible matchUp, ordered by structure order', () => {
    const rows = fourDraw();
    rows.matchUps.push(matchUp('cons-1', { structure_id: CONSOLATION }));
    rows.matchUps = rows.matchUps.map((row) =>
      row.match_up_id === 'sf-1' ? { ...row, loser_match_up_id: 'cons-1' } : row,
    );
    const view = buildBracketView(rows);

    expect(view.structures.map((s) => s.structureId)).toEqual([MAIN, CONSOLATION]);
    expect(view.matchUps['sf-1'].loserMatchUpId).toBe('cons-1');
  });

  it('side-loads a doubles pair once, listing its individuals, without inventing a pair name', () => {
    const pairSide = (matchUpId: string, sideNumber: number, pairId: string, a: string, b: string) =>
      [a, b].map((individual, index) => ({
        match_up_id: matchUpId,
        side_number: sideNumber,
        competitor_index: index,
        participant_type: 'PAIR',
        side_participant_id: pairId,
        individual_participant_id: individual,
        participant_name: individual.toUpperCase(),
      }));
    const rows = fourDraw();
    rows.competitors = [
      ...pairSide('sf-1', 1, 'pair-1', 'p-a', 'p-b'),
      ...pairSide('sf-1', 2, 'pair-2', 'p-c', 'p-d'),
      ...pairSide('final', 1, 'pair-1', 'p-a', 'p-b'),
    ];
    const view = buildBracketView(rows);

    expect(view.participants['pair-1']).toEqual({
      participantId: 'pair-1',
      participantType: 'PAIR',
      individualParticipantIds: ['p-a', 'p-b'],
    });
    expect(view.participants['p-a']).toEqual({
      participantId: 'p-a',
      participantType: 'INDIVIDUAL',
      participantName: 'P-A',
    });
    expect(view.matchUps.final.sides[0].participantId).toBe('pair-1');
  });

  it('includes the round-robin container of a visible group, and reads a seed recorded on it', () => {
    const rows: BracketRows = {
      ...fourDraw(),
      structures: [
        structure('rr', { structure_type: 'CONTAINER', structure_name: 'Round Robin' }),
        structure('rr-g1', { structure_name: 'Group 1', parent_structure_id: 'rr' }),
        structure('rr-g2', { structure_name: 'Group 2', parent_structure_id: 'rr' }),
      ],
      matchUps: [matchUp('g1-1', { structure_id: 'rr-g1', round_position: null })],
      competitors: [singles('g1-1', 1, 'p-alice', 'Alice'), singles('g1-1', 2, 'p-bea', 'Bea')],
      seeds: [{ structure_id: 'rr', seed_number: 2, seed_value: null, participant_id: 'p-bea' }],
    };
    const view = buildBracketView(rows);

    expect(view.structures.map((s) => s.structureId)).toEqual(['rr', 'rr-g1']);
    expect(view.structures[0].rounds).toEqual([]);
    expect(view.structures[1].parentStructureId).toBe('rr');
    expect(view.matchUps['g1-1'].sides[1].seed).toEqual({ seedNumber: 2 });
  });

  it('omits a round name the matchUps of the round disagree on, rather than picking one', () => {
    const rows = fourDraw();
    rows.matchUps = rows.matchUps.map((row) => (row.match_up_id === 'sf-2' ? { ...row, round_name: 'R4' } : row));
    const view = buildBracketView(rows);
    expect(view.structures[0].rounds[0].roundName).toBeUndefined();
  });
});

describe('BRACKET_SQL gating', () => {
  it('gates the tournament with the canonical public clause', () => {
    expect(BRACKET_SQL.tournament).toContain(tournamentPubliclyVisible('t'));
    expect(BRACKET_SQL.tournament).toContain(tournamentCompleted('t'));
  });

  it('gates matchUps AND competitors with the canonical matchUp clause, excluding rubbers', () => {
    for (const text of [BRACKET_SQL.matchUps, BRACKET_SQL.competitors]) {
      expect(text).toContain(matchUpPubliclyVisible('m'));
      expect(text).toContain("m.match_up_level <> 'RUBBER'");
      expect(text).toContain('m.tournament_id = $1');
      expect(text).toContain('m.draw_id = $2');
    }
  });

  it('keys every per-draw statement on tournament_id (bounded)', () => {
    for (const text of [BRACKET_SQL.draw, BRACKET_SQL.structures, BRACKET_SQL.seeds]) {
      expect(text).toMatch(/\.tournament_id = \$1/);
    }
  });
});

describe('tournamentCompleted', () => {
  it('fails closed on a NULL end date and leaves a day of margin for every timezone', () => {
    expect(tournamentCompleted()).toBe(
      "(t.end_date IS NOT NULL AND t.end_date < (now() AT TIME ZONE 'UTC')::date - 1)",
    );
  });
});

describe('side-loaded profiles', () => {
  it('attaches a document to the participant it names', () => {
    const view = buildBracketView({
      ...fourDraw(),
      profiles: [
        { participant_id: 'p-alice', document: { participantId: 'p-alice', person: { nationalityCode: 'NZL' } } },
      ],
    });
    expect(view.participants['p-alice'].profile).toEqual({
      participantId: 'p-alice',
      person: { nationalityCode: 'NZL' },
    });
    expect(view.participants['p-bea'].profile).toBeUndefined();
  });

  it('never adds a participant the competitor rows do not hold', () => {
    const view = buildBracketView({
      ...fourDraw(),
      profiles: [{ participant_id: 'p-stranger', document: { participantId: 'p-stranger' } }],
    });
    expect(view.participants['p-stranger']).toBeUndefined();
    expect(JSON.stringify(view)).not.toContain('p-stranger');
  });

  it('reads documents only through the visibility view', () => {
    expect(BRACKET_SQL.profiles).toContain('FROM query_public_participants_visible');
    expect(BRACKET_SQL.profiles).not.toMatch(/FROM query_public_participants\s/);
  });

  it('asks for every side and individual id the competitors name, once', () => {
    const rows = fourDraw().competitors;
    expect(competitorParticipantIds(rows).sort()).toEqual(['p-alice', 'p-bea', 'p-cora']);
    expect(
      competitorParticipantIds([
        { ...rows[0], participant_type: 'PAIR', side_participant_id: 'pair-1', individual_participant_id: 'p-alice' },
        { ...rows[0], participant_type: 'PAIR', side_participant_id: 'pair-1', individual_participant_id: null },
      ]).sort(),
    ).toEqual(['p-alice', 'pair-1']);
  });
});

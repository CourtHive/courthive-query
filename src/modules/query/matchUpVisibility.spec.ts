import { matchUpPubliclyVisible, tournamentPubliclyVisible } from './query.service';

// The single canonical read-time visibility gate. Public match reads compose
// this clause; the semantics (intent AND embargo-lifted) must not drift.
describe('matchUpPubliclyVisible', () => {
  it('gates on publish intent AND a read-time embargo comparison (default alias m)', () => {
    expect(matchUpPubliclyVisible()).toBe('m.published = true AND (m.embargo IS NULL OR m.embargo <= now())');
  });

  it('honors a custom table alias', () => {
    expect(matchUpPubliclyVisible('mu')).toBe('mu.published = true AND (mu.embargo IS NULL OR mu.embargo <= now())');
  });
});

describe('tournamentPubliclyVisible', () => {
  it('gates on intent AND the clock, defaulting to the `t` alias', () => {
    expect(tournamentPubliclyVisible()).toBe(
      't.published = true AND (t.visible_from IS NULL OR t.visible_from <= now())',
    );
  });

  it('takes an alias, because one call site joins the table as `pt`', () => {
    expect(tournamentPubliclyVisible('pt')).toBe(
      'pt.published = true AND (pt.visible_from IS NULL OR pt.visible_from <= now())',
    );
  });

  it('treats NULL as visible — the value for almost every row', () => {
    // If NULL withheld, the gate would hide the entire corpus: `visible_from` is non-null only while
    // an information embargo is pending and information is the sole reason the tournament is public.
    expect(tournamentPubliclyVisible()).toContain('visible_from IS NULL OR');
  });

  it('never trusts a stored flag for the time comparison', () => {
    // `now()` is evaluated per query, which is what makes an embargo lift without re-projection.
    expect(tournamentPubliclyVisible()).toContain('<= now()');
  });
});

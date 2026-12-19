import { describe, expect, it } from 'vitest';

import { tournamentPubliclyVisible } from './publicVisibility';
import {
  buildTournamentSearchQuery,
  clampLimit,
  clampOffset,
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_LIMIT,
} from './searchQuery';

/**
 * The search query's SHAPE. The integration spec proves it returns the right rows against a real
 * database; this proves the properties that a row-level assertion would not notice — that bad paging
 * input can never become "unbounded", that the publish gate is always present, and that the ORDER BY
 * ends in a unique column.
 */

describe('clampLimit', () => {
  it('defaults anything unusable rather than removing the limit', () => {
    for (const bad of [undefined, null, 'lots', NaN, Infinity, 0, -5]) {
      expect(clampLimit(bad)).toBe(SEARCH_DEFAULT_LIMIT);
    }
  });

  it('caps at the ceiling and floors fractions', () => {
    expect(clampLimit(SEARCH_MAX_LIMIT + 1_000)).toBe(SEARCH_MAX_LIMIT);
    expect(clampLimit(10.9)).toBe(10);
    expect(clampLimit('50')).toBe(50);
  });
});

describe('clampOffset', () => {
  it('is never negative and defaults to the first page', () => {
    for (const bad of [undefined, null, 'page two', NaN, -1]) expect(clampOffset(bad)).toBe(0);
    expect(clampOffset('100')).toBe(100);
  });
});

describe('buildTournamentSearchQuery', () => {
  it('always gates on published = true, even with no filters at all', () => {
    const { text } = buildTournamentSearchQuery({});
    expect(text).toContain('t.published = true');
  });

  it('also gates on the read-time embargo, so a withheld tournament cannot be searched', () => {
    // Intent alone is not visibility since factory 7.1.0: an information publish can be embargoed.
    const { text } = buildTournamentSearchQuery({});
    expect(text).toContain('t.visible_from IS NULL OR t.visible_from <= now()');
  });

  it('uses the SHARED gate rather than a copy of it', () => {
    // The whole read model exists to stop "published" having three definitions. The gate is a
    // function so the search and `getTeamDuals` cannot drift apart.
    const { text } = buildTournamentSearchQuery({});
    expect(text).toContain(tournamentPubliclyVisible('t'));
  });

  it('orders by a UNIQUE final key, so a page cannot repeat or skip a row', () => {
    const { text } = buildTournamentSearchQuery({});
    expect(text).toContain('ORDER BY d.start_date DESC NULLS LAST, t.tournament_id');
  });

  it('is always bounded: a hostile limit becomes the default, never unbounded', () => {
    const { text, values, limit } = buildTournamentSearchQuery({ limit: Number.POSITIVE_INFINITY });
    expect(limit).toBe(SEARCH_DEFAULT_LIMIT);
    expect(text).toContain('LIMIT');
    expect(values).toContain(SEARCH_DEFAULT_LIMIT);
  });

  it('casts the DATE columns to text, so a calendar day never becomes an instant', () => {
    const { text } = buildTournamentSearchQuery({});
    expect(text).toContain('d.start_date::text AS start_date');
    expect(text).toContain('d.end_date::text   AS end_date');
  });

  it('parameterises every value — nothing is interpolated into the SQL', () => {
    const { text, values } = buildTournamentSearchQuery({
      q: "O'Brien'); DROP TABLE query_tournaments;--",
      providerId: 'PROVIDER-A',
    });
    expect(text).not.toContain('DROP TABLE');
    expect(values).toContain("%O'Brien'); DROP TABLE query_tournaments;--%");
    expect(values).toContain('PROVIDER-A');
  });

  it('adds a predicate only for the facets supplied', () => {
    const none = buildTournamentSearchQuery({});
    expect(none.text).not.toContain('provider_id =');
    expect(none.text).not.toContain('genders &&');

    const some = buildTournamentSearchQuery({ providerId: 'PROVIDER-B', genders: ['MALE'] });
    expect(some.text).toContain('d.provider_id =');
    expect(some.text).toContain('d.genders &&');
    expect(some.text).not.toContain('d.age_codes &&');
  });

  it('treats array facets as OVERLAP, so a row matching any requested value is a hit', () => {
    const { text, values } = buildTournamentSearchQuery({ ageCodes: ['U12', 'U14'] });
    expect(text).toContain('d.age_codes && $1::text[]');
    expect(values[0]).toEqual(['U12', 'U14']);
  });

  it('includes cancelled tournaments unless asked not to — struck through, not dropped', () => {
    expect(buildTournamentSearchQuery({}).text).not.toContain('cancelled_at IS NULL');
    expect(buildTournamentSearchQuery({ excludeCancelled: true }).text).toContain('d.cancelled_at IS NULL');
  });

  it('counts the whole match set in the same statement as the page', () => {
    const { text } = buildTournamentSearchQuery({});
    expect(text).toContain('count(*) OVER () AS total_count');
  });
});

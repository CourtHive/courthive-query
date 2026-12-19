/**
 * The READ-TIME public-visibility gates, in one file because there are now two of them and they are
 * used from both the query service and the search builder — importing them from the service would
 * make the builder depend on the module that imports it.
 *
 * Both are evaluated with `now()` at query time rather than read from a stored flag, so they stay
 * correct without re-projection: nothing has to run at midnight for an embargo to lift.
 */

/**
 * The canonical READ-TIME public-visibility gate for a `query_match_ups` row
 * (alias defaults to `m`): publicly visible iff the publish INTENT is true AND
 * the embargo (if any) has lifted. Evaluated with `now()` at query time — never a
 * stored flag — so it stays correct without re-projection. embargo is a
 * `timestamptz`; the comparison needs no cast.
 *
 * Use this ONE clause in every PUBLIC match read (no hand-rolled copies — the
 * whole read-model exists to avoid divergence). The person-scoped `/me` reads do
 * NOT apply it: a participant sees their own matches regardless of publish/embargo.
 */
export function matchUpPubliclyVisible(alias = 'm'): string {
  return `${alias}.published = true AND (${alias}.embargo IS NULL OR ${alias}.embargo <= now())`;
}

/**
 * The canonical READ-TIME public-visibility gate for a `query_tournaments` row (alias defaults to
 * `t`): publicly visible iff the publish INTENT is true AND the tournament is not being withheld
 * until a date. Evaluated with `now()` at query time — never a stored flag — so it stays correct
 * without re-projection, exactly like `matchUpPubliclyVisible` above.
 *
 * `visible_from` is NULL for almost every row, and NULL means "now". It carries an instant only
 * while an information embargo is pending AND information is the only reason the tournament is
 * published (factory `getTournamentVisibleFrom`, migration 024). A tournament whose draw is
 * published is NOT withheld by an embargoed information page: it was announced by the draw, and
 * hiding it would retract something already public.
 *
 * Use this ONE clause in every PUBLIC tournament read. Two call sites exist today — the public
 * search and `getTeamDuals` leg 2 — and the reason it is a function rather than a copied predicate
 * is the same reason the read model exists at all: three partial restatements of "published" once
 * existed side by side.
 */
export function tournamentPubliclyVisible(alias = 't'): string {
  return `${alias}.published = true AND (${alias}.visible_from IS NULL OR ${alias}.visible_from <= now())`;
}

/**
 * The database role every PUBLIC read runs as (migration 025). It is granted only what a public
 * view may read, with `person_id` and `link_source` withheld by column grants, so a public query
 * that names a private column fails with a permission error rather than returning it. `SET LOCAL`
 * scopes it to the read's transaction; the role is NOLOGIN and the service's login holds SET on it.
 */
export const PUBLIC_READ_ROLE = 'courthive_query_public';
export const SET_PUBLIC_READ_ROLE = `SET LOCAL ROLE ${PUBLIC_READ_ROLE}`;

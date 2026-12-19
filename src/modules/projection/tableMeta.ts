// Read-model table registry — the ONLY tables the consumer may write, with their primary keys and
// the full allow-list of columns. Delta row_data / row_key keys are filtered against `columns`
// before any SQL is built, so a malformed or hostile delta can never inject an unknown column name
// (values are always parameterised).
//
// `columns` is GENERATED from the factory, which owns the row shape — see
// `readModelColumns.generated.ts`. It used to be restated here by hand, and because `pickColumns`
// silently drops anything the list does not name, six `origin_*` columns the factory emits (two on
// `tournaments`, four on `draws`) were being discarded on arrival with no error and no log line.
// `tableMeta.spec` could not see it: that spec compares this registry against THIS repo's
// migrations, and both sides agreed with each other while disagreeing with the producer.
//
// `pk` and `hasUpdatedAt` stay local. They are properties of this repository's schema, not of the
// factory's row shape.
//
// PER-COLUMN documentation now lives with the factory's row interfaces in `readModelTypes.ts`,
// which is where the columns are declared. Only facts that are true HERE and not there — a
// rollout state, a migration caveat — belong in this file.

import { READ_MODEL_COLUMNS } from './readModelColumns.generated';

export interface TableMeta {
  pk: string[];
  columns: string[];
  hasUpdatedAt: boolean;
}

export const TABLE_META: Record<string, TableMeta> = {
  tournaments: {
    pk: ['tournament_id'],
    columns: [...READ_MODEL_COLUMNS.tournaments],
    hasUpdatedAt: true,
  },
  // The discovery projection — one denormalised row per tournament, for faceted search.
  // The only AGGREGATE table here: every other entry is 1:1 with a source object, while this
  // summarises a tournament AND its events. See migration 018 for why no registration_state
  // column exists and why the fee columns are all-or-nothing.
  tournament_discovery: {
    pk: ['tournament_id'],
    columns: [...READ_MODEL_COLUMNS.tournament_discovery],
    hasUpdatedAt: true,
  },
  participant_publish: {
    pk: ['tournament_id'],
    columns: [...READ_MODEL_COLUMNS.participant_publish],
    hasUpdatedAt: true,
  },
  // `event_id` is unique within a TODS tournament record and NOT across records — ingestion
  // carries source-system ids through, and one adapter gives every college dual the literal
  // `eventId = 'dual'`. Under the old `pk: ['event_id']` the upsert's ON CONFLICT rewrote
  // `tournament_id`, so two tournaments overwrote each other: tens of thousands of events were
  // absent under their own tournament and EVERY one was a collision rather than an unprojected row. Migration 021. The siblings below share the defect at a far smaller scale
  // and are re-keyed separately — see the migration for why.
  events: {
    pk: ['tournament_id', 'event_id'],
    columns: [...READ_MODEL_COLUMNS.events],
    hasUpdatedAt: true,
  },
  draws: {
    pk: ['tournament_id', 'draw_id'],
    columns: [...READ_MODEL_COLUMNS.draws],
    hasUpdatedAt: true,
  },
  structures: {
    pk: ['tournament_id', 'structure_id'],
    columns: [...READ_MODEL_COLUMNS.structures],
    hasUpdatedAt: false,
  },
  order_of_play: {
    pk: ['tournament_id'],
    columns: [...READ_MODEL_COLUMNS.order_of_play],
    hasUpdatedAt: true,
  },
  scheduling_profile: {
    pk: ['tournament_id', 'schedule_date', 'venue_id', 'round_order'],
    columns: [...READ_MODEL_COLUMNS.scheduling_profile],
    hasUpdatedAt: false,
  },
  seeds: {
    pk: ['tournament_id', 'structure_id', 'seed_number'],
    columns: [...READ_MODEL_COLUMNS.seeds],
    hasUpdatedAt: false,
  },
  match_ups: {
    pk: ['tournament_id', 'match_up_id'],
    columns: [...READ_MODEL_COLUMNS.match_ups],
    hasUpdatedAt: true,
  },
  // `tournament_id` is denormalised from the parent matchUp (migration 017) so the
  // participant-rename and person-claim UPDATEs — which key on a participantId and cannot join —
  // are scopable to one tournament. It was NULLABLE as a rollout state until migration 022, which
  // repaired the last 4 NULLs (and 193 rows whose stamp disagreed with their parent), made the
  // column NOT NULL, and promoted it into the key.
  match_up_competitors: {
    pk: ['tournament_id', 'match_up_id', 'side_number', 'competitor_index'],
    columns: [...READ_MODEL_COLUMNS.match_up_competitors],
    hasUpdatedAt: false,
  },
  entries: {
    pk: ['tournament_id', 'event_id', 'participant_id'],
    // `team_id` / `organisation_id` (migration 019) — the ISSUED team identity, so a programme's
    // season is answerable from entries, which exist on ENTRY rather than only once matchUps are
    // projected and published. NOT the same rule as match_up_competitors.team_id; see the migration.
    // This list is an ALLOW-LIST: deltaApplier drops any column not named here, so a field the
    // factory starts emitting is silently discarded until it appears in this array.
    columns: [...READ_MODEL_COLUMNS.entries],
    hasUpdatedAt: false,
  },
  venues: {
    pk: ['venue_id'],
    columns: [...READ_MODEL_COLUMNS.venues],
    hasUpdatedAt: true,
  },
  courts: {
    pk: ['court_id'],
    columns: [...READ_MODEL_COLUMNS.courts],
    hasUpdatedAt: false,
  },
  tournament_venues: {
    pk: ['tournament_id', 'venue_id'],
    columns: [...READ_MODEL_COLUMNS.tournament_venues],
    hasUpdatedAt: false,
  },
  // Redacted participant documents (migration 025), from CFS's Projection-Producer: plain upserts and deletes for
  // the participants a change names (and the pairs and teams holding them), or a whole-tournament span (a policy
  // change, a wholesale save, a request naming no one) whose snapshot_begin purges this table alone. Public reads see
  // them only through `query_public_participants_visible`.
  public_participants: {
    pk: ['tournament_id', 'participant_id'],
    columns: [...READ_MODEL_COLUMNS.public_participants],
    hasUpdatedAt: true,
  },
};

export function tableMetaFor(table: string): TableMeta | undefined {
  return Object.prototype.hasOwnProperty.call(TABLE_META, table) ? TABLE_META[table] : undefined;
}

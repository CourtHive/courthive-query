// GENERATED FILE — DO NOT EDIT.
//
// Source: competition-factory `readModel.READ_MODEL_COLUMNS` (factory 8.6.0).
// Regenerate: pnpm gen:read-model-columns
//
// The factory OWNS the read model's row shape; this repository owns the migrations and the
// primary keys. Restating the column list here by hand is what let six `origin_*` columns be
// dropped on arrival without an error — `deltaApplier` writes only the columns named here, so a
// column the producer emits and this file lacks is discarded silently.
//
// `pnpm check:read-model-columns` fails when this file no longer matches the installed factory.
// `tableMeta.spec` separately checks it against the migrations, in both directions. Together those
// two close the loop the producer used to sit outside of.

export const READ_MODEL_COLUMNS = {
  courts: ['court_id', 'venue_id', 'tournament_id', 'provider_id', 'court_name', 'indoor_outdoor', 'surface_category', 'surface_type', 'latitude', 'longitude'],
  draws: ['draw_id', 'tournament_id', 'event_id', 'provider_id', 'draw_name', 'draw_type', 'match_up_format', 'origin_organisation_id', 'origin_tournament_id', 'origin_event_id', 'origin_draw_id'],
  entries: ['tournament_id', 'event_id', 'participant_id', 'person_id', 'provider_id', 'entry_status', 'team_id', 'organisation_id'],
  events: ['event_id', 'tournament_id', 'provider_id', 'event_name', 'event_type', 'gender', 'category_name', 'match_up_format', 'start_date', 'end_date', 'published', 'origin_organisation_id', 'origin_tournament_id', 'origin_event_id'],
  match_up_competitors: ['match_up_id', 'tournament_id', 'side_number', 'competitor_index', 'participant_type', 'side_participant_id', 'individual_participant_id', 'person_id', 'link_source', 'team_id', 'provider_id', 'participant_name'],
  match_ups: ['match_up_id', 'tournament_id', 'provider_id', 'parent_match_up_id', 'collection_id', 'collection_position', 'match_up_level', 'draw_id', 'event_id', 'structure_id', 'venue_id', 'event_type', 'round_name', 'round_number', 'round_position', 'winner_match_up_id', 'loser_match_up_id', 'match_up_status', 'winning_side', 'score_string', 'tie_value', 'score_source', 'match_up_format', 'scheduled_date', 'scheduled_time', 'called_at', 'court_id', 'court_order', 'schedule_projected', 'published', 'embargo', 'schedule_embargo'],
  order_of_play: ['tournament_id', 'published', 'scheduled_dates', 'event_ids', 'embargo', 'date_embargoes'],
  participant_publish: ['tournament_id', 'published', 'embargo'],
  public_participants: ['tournament_id', 'participant_id', 'policy_hash', 'document'],
  scheduling_profile: ['tournament_id', 'schedule_date', 'venue_id', 'round_order', 'event_id', 'draw_id', 'structure_id', 'round_number', 'round_segment_number', 'round_segments_count', 'winner_finishing_position_range'],
  seeds: ['structure_id', 'seed_number', 'tournament_id', 'event_id', 'draw_id', 'seed_value', 'participant_id', 'provider_id'],
  structures: ['structure_id', 'draw_id', 'tournament_id', 'event_id', 'provider_id', 'structure_name', 'stage', 'stage_sequence', 'structure_type', 'structure_order', 'match_up_format', 'parent_structure_id'],
  tournament_discovery: ['tournament_id', 'provider_id', 'start_date', 'end_date', 'latitude', 'longitude', 'venue_name', 'city', 'state', 'country_code', 'tournament_level', 'level_system', 'level_value', 'recognition', 'decision', 'ranking_eligible', 'entries_open', 'entries_close', 'fee_min', 'fee_max', 'fee_currency', 'fee_unit', 'event_count', 'category_types', 'genders', 'age_codes', 'rating_types', 'cancelled_at'],
  tournament_venues: ['tournament_id', 'venue_id'],
  tournaments: ['tournament_id', 'tournament_name', 'operator_time_zone', 'provider_id', 'start_date', 'end_date', 'city', 'published', 'visible_from', 'origin_organisation_id', 'origin_tournament_id'],
  venues: ['venue_id', 'venue_name', 'facility_id', 'address'],
} as const;

export type ReadModelTable = keyof typeof READ_MODEL_COLUMNS;

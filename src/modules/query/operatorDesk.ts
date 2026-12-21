import { PayloadTooLargeException } from '@nestjs/common';

// constants and types
import type { Pool } from 'pg';

const matchLimit = 1000;
const courtLimit = 500;
interface Court {
  courtId: string;
  courtName: string | null;
  venueId: string;
  venueName: string | null;
}
interface Match {
  tournamentId: string;
  eventId: string | null;
  eventName: string | null;
  drawId: string | null;
  matchUpId: string;
  roundName: string | null;
  status: string | null;
  side1: string[];
  side2: string[];
  score: string | null;
  winningSide: number | null;
  venueId: string | null;
  courtId: string | null;
  courtOrder: number | null;
  scheduledTime: string | null;
  calledAt: string | null;
  projected: boolean;
  embargo: string | null;
}

function names(side: number) {
  return `ARRAY(SELECT mc.participant_name FROM query_match_up_competitors mc
    WHERE mc.tournament_id=m.tournament_id AND mc.match_up_id=m.match_up_id
    AND mc.provider_id=m.provider_id AND mc.side_number=${side} AND mc.participant_name IS NOT NULL
    ORDER BY mc.competitor_index LIMIT 2)`;
}

// One statement keeps grants, the court catalogue and every match on the same snapshot.
// Look ahead by one on both limits. A partial board could imply a court is empty.
const board = `
 SELECT a.operator_time_zone AS "timeZone",
 ARRAY(SELECT row_to_json(court) FROM (
   SELECT c.court_id AS "courtId", c.court_name AS "courtName", v.venue_id AS "venueId", v.venue_name AS "venueName"
   FROM query_courts c JOIN query_tournament_venues tv USING(tournament_id,venue_id)
   JOIN query_venues v USING(venue_id)
   WHERE c.tournament_id=a.tournament_id AND c.provider_id=$2
   ORDER BY c.court_id LIMIT ${courtLimit + 1}
 ) court) AS courts,
 ARRAY(SELECT row_to_json(match) FROM (
   SELECT m.tournament_id AS "tournamentId", m.event_id AS "eventId", e.event_name AS "eventName",
     m.draw_id AS "drawId", m.match_up_id AS "matchUpId", m.round_name AS "roundName",
     m.match_up_status AS status, m.winning_side AS "winningSide", m.score_string AS score,
     ${names(1)} AS side1, ${names(2)} AS side2,
     m.venue_id AS "venueId", m.court_id AS "courtId", m.court_order AS "courtOrder",
     m.scheduled_time AS "scheduledTime", m.called_at AS "calledAt", m.schedule_projected AS projected, m.schedule_embargo AS embargo
   FROM query_match_ups m LEFT JOIN query_events e USING(tournament_id,provider_id,event_id)
   WHERE m.tournament_id=a.tournament_id AND m.provider_id=$2 AND m.scheduled_date=$4::date
   ORDER BY m.match_up_id LIMIT ${matchLimit + 1}
 ) match) AS matches
 FROM accessible a WHERE a.tournament_id=$3`;

export async function operatorDesk(pool: Pool, accessible: string, args: string[]) {
  const { rows } = await pool.query<{ courts: Court[]; matches: Match[]; timeZone: string | null }>(
    accessible + board,
    args,
  );
  if (!rows.length) return;
  const { matches, courts, timeZone } = rows[0];
  if (matches.length > matchLimit || courts.length > courtLimit) throw new PayloadTooLargeException();
  const catalogue = new Map(courts.map((court) => [court.courtId, court]));
  const now = Date.now();
  const date = timeZone
    ? new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    : undefined;
  return {
    ...(timeZone && { timeZone }),
    courts,
    matches: matches.map(({ projected, embargo, courtId, venueId, courtOrder, scheduledTime, calledAt, ...match }) => {
      const court = courtId && catalogue.get(courtId);
      const visible = projected && (embargo === null || Date.parse(embargo) <= now);
      const known = !courtId || (court && (!venueId || court.venueId === venueId));
      // A historical call survives rescheduling. It must not promote a different day or a hidden court.
      const stamp = calledAt && /(?:Z|[+-]\d{2}:\d{2})$/.test(calledAt) ? Date.parse(calledAt) : NaN;
      const called = court && stamp <= now && date?.format(stamp) === args[3];
      const placement = visible && known ? { courtId, courtOrder, scheduledTime, ...(called && { calledAt }) } : null;
      return { ...match, placement };
    }),
  };
}

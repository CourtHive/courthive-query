import { HiveIDGuard, type AuthedRequest } from '../../auth/hiveid.guard';
import { OperatorAccessService } from './operator-access.service';
import { operatorDesk } from './operatorDesk';
import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Inject,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';

// constants and types
import { PG_POOL } from '../../storage/postgres.config';
import type { Response } from 'express';
import type { Pool } from 'pg';

function identity(req: AuthedRequest) {
  const token = req.tokenPayload;
  const audience = new Set(Array.isArray(token?.aud) ? token.aud : [token?.aud]);
  if (
    !req.userId ||
    token?.purpose ||
    token?.providerSelectionRequired === true ||
    !audience.has('admin') ||
    typeof token?.providerId !== 'string' ||
    !token.providerId
  )
    throw new ForbiddenException();
  return [req.userId, token.providerId];
}

// The first catalogue exposes tournament-wide scoring grants. Narrower grants need
// scope-aware enumeration, so they confer no browsing access through this query.
// One page plus lookahead. CFS also caps each admission request at this size.
const batchSize = 101;
const operatorId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const accessible = `WITH accessible AS (
 SELECT qt.tournament_id, qt.tournament_name, qt.operator_time_zone FROM query_tournaments qt
 JOIN tournaments t ON t.tournament_id = qt.tournament_id
 JOIN user_providers up ON up.user_id = $1 AND up.provider_id = $2
 WHERE qt.provider_id = $2 AND t.provider_id = $2 AND qt.tournament_id ~ '${operatorId.source}'
 AND EXISTS (SELECT 1 FROM tournament_grants g WHERE g.user_id = $1 AND g.provider_id = $2
 AND g.tournament_id = qt.tournament_id AND g.scope = '{}'::jsonb AND g.capability IN ('*','canEnterScores')
 AND (g.not_before IS NULL OR g.not_before <= now()) AND (g.not_after IS NULL OR g.not_after > now())))`;
@Controller('operator')
@UseGuards(HiveIDGuard)
export class OperatorListController {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly access: OperatorAccessService,
  ) {}
  @Header('Cache-Control', 'no-store')
  @Get('tournaments')
  async tournaments(
    @Req() req: AuthedRequest,
    @Query('after') after = '',
    @Res({ passthrough: true }) response?: Response,
  ) {
    const args = identity(req);
    if (typeof after !== 'string' || after.length > 200) throw new BadRequestException();
    const visible: { tournamentId: string; name: string }[] = [];
    let cursor = after;
    while (visible.length < batchSize) {
      const { rows } = await this.pool.query<{ tournamentId: string; name: string; timeZone: string | null }>(
        accessible +
          ` SELECT tournament_id AS "tournamentId", tournament_name AS name, operator_time_zone AS "timeZone" FROM accessible WHERE tournament_id > $3 ORDER BY tournament_id LIMIT ${batchSize}`,
        [...args, cursor],
      );
      if (!rows.length) break;
      const allowed = await this.access.allowed(
        req.headers?.authorization,
        rows.map((row) => row.tournamentId),
        response,
      );
      for (const { tournamentId, name, timeZone } of rows) {
        if (allowed.has(tournamentId)) visible.push({ tournamentId, name, ...(timeZone && { timeZone }) });
      }
      if (rows.length < batchSize) break;
      cursor = rows[batchSize - 1].tournamentId;
    }
    return visible.slice(0, batchSize);
  }
  day(
    req: AuthedRequest,
    id: string,
    date: string,
    after?: string,
    response?: Response,
  ): Promise<Record<string, unknown>[]>;
  day(
    req: AuthedRequest,
    id: string,
    date: string,
    after: string,
    response: Response | undefined,
    view: 'desk',
  ): Promise<NonNullable<Awaited<ReturnType<typeof operatorDesk>>> | []>;
  @Header('Cache-Control', 'no-store')
  @Get('day')
  async day(
    @Req() req: AuthedRequest,
    @Query('tournamentId') id: string,
    @Query('date') date: string,
    @Query('after') after = '',
    @Res({ passthrough: true }) response?: Response,
    @Query('view') view?: string,
  ) {
    const args = identity(req);
    if (
      (view !== undefined && (view !== 'desk' || after !== '')) ||
      typeof id !== 'string' ||
      !operatorId.test(id) ||
      typeof after !== 'string' ||
      after.length > 200 ||
      typeof date !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(date)
    )
      throw new BadRequestException();
    const midnight = new Date(date + 'T00:00:00Z');
    if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== date || date.startsWith('0000'))
      throw new BadRequestException();
    const allowed = await this.access.allowed(req.headers?.authorization, [id], response);
    const deny = () => {
      response?.setHeader('X-CMX-Official-Access', 'denied');
      return [];
    };
    if (!allowed.has(id)) return deny();
    if (view === 'desk') {
      const snapshot = await operatorDesk(this.pool, accessible, [...args, id, date]);
      return snapshot ?? deny();
    }
    return (
      await this.pool.query(
        accessible +
          ` SELECT m.tournament_id AS "tournamentId", m.event_id AS "eventId", m.draw_id AS "drawId",
      m.match_up_id AS "matchUpId", m.round_name AS "roundName", m.match_up_status AS status,
      ARRAY(SELECT mc.participant_name FROM query_match_up_competitors mc WHERE mc.tournament_id=m.tournament_id AND mc.match_up_id=m.match_up_id AND mc.provider_id=m.provider_id
        ORDER BY mc.side_number,mc.competitor_index LIMIT 4) AS names FROM accessible a JOIN query_match_ups m USING(tournament_id)
      WHERE m.provider_id=$2 AND a.tournament_id=$3 AND m.scheduled_date=$4::date AND m.match_up_id > $5
      ORDER BY m.match_up_id LIMIT ${batchSize}`,
        [...args, id, date, after],
      )
    ).rows;
  }
}

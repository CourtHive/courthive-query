// API for per-matchUp point-by-point history. courthive-query owns the store.
//
// WRITE (service-to-service): the score-relay accumulates per-point events
// off the /tracker stream and POSTs each here; gated to `score`-role
// bearers (the relay's service JWT).
// READ (resume/hydration): any authenticated HiveID user may fetch a
// matchUp's history or list a tournament's — replacing CFS /api/bolt-history GETs
// Point-by-point reads leave CFS entirely.

import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import { MatchUpPointHistoryDocument, MatchUpPoint } from './types';
import { PointHistoryStorage } from './point-history.storage';
import { ScoreRoleGuard } from '../../auth/scoreRole.guard';
import { VERSION_CONFLICT } from './types';
import { HiveIDGuard } from '../../auth/hiveid.guard';

interface AppendPointBody {
  tournamentId?: string;
  parentMatchUpId?: string | null;
  eventId?: string | null;
  drawId?: string | null;
  matchUpFormat?: string | null;
  point?: MatchUpPoint;
}

interface ReplacePointsBody {
  tournamentId?: string;
  parentMatchUpId?: string | null;
  eventId?: string | null;
  drawId?: string | null;
  matchUpFormat?: string | null;
  points?: MatchUpPoint[];
  provenance?: 'official' | 'crowd-promoted';
}

interface SaveRuntimeStateBody {
  tournamentId?: string;
  parentMatchUpId?: string | null;
  eventId?: string | null;
  drawId?: string | null;
  matchUpFormat?: string | null;
  runtimeState?: Record<string, unknown>;
  expectedVersion?: number;
}

@Controller('match-up-point-history')
export class PointHistoryController {
  constructor(private readonly storage: PointHistoryStorage) {}

  /**
   * Append a single point to a matchUp's durable history (relay ingest).
   * Idempotent-create: the first point creates the row. Returns the new version
   * + running count. Score-role gated (service-to-service).
   */
  @Post(':matchUpId/points')
  @HttpCode(HttpStatus.OK)
  @UseGuards(HiveIDGuard, ScoreRoleGuard)
  async appendPoint(
    @Param('matchUpId') matchUpId: string,
    @Body() body: AppendPointBody,
  ): Promise<{ version: number; pointCount: number }> {
    if (!matchUpId) throw new BadRequestException('matchUpId path parameter required');
    if (!body?.tournamentId) throw new BadRequestException('tournamentId required');
    if (!body.point || typeof body.point !== 'object' || Array.isArray(body.point)) {
      throw new BadRequestException('point object required');
    }

    return this.storage.appendPoint({
      matchUpId,
      tournamentId: body.tournamentId,
      parentMatchUpId: body.parentMatchUpId ?? null,
      eventId: body.eventId ?? null,
      drawId: body.drawId ?? null,
      matchUpFormat: body.matchUpFormat ?? null,
      point: body.point,
    });
  }

  /**
   * Replace a matchUp's full point list. Score-role gated. The relay calls this
   * when a crowd session is promoted (`provenance:'crowd-promoted'`), and when a
   * verified scorer corrects points the store already holds (an undo, an edit or
   * a removal), with the scorer's authoritative array. Force-replace (no
   * optimistic guard): the relay sends one write per matchUp at a time, in the
   * order the scorer produced them. Keeps the runtime envelope saved by PUT /state.
   */
  @Put(':matchUpId/points')
  @HttpCode(HttpStatus.OK)
  @UseGuards(HiveIDGuard, ScoreRoleGuard)
  async replacePoints(
    @Param('matchUpId') matchUpId: string,
    @Body() body: ReplacePointsBody,
  ): Promise<{ version: number }> {
    if (!matchUpId) throw new BadRequestException('matchUpId path parameter required');
    if (!body?.tournamentId) throw new BadRequestException('tournamentId required');
    if (!Array.isArray(body.points)) throw new BadRequestException('points array required');

    const result = await this.storage.replaceHistory({
      matchUpId,
      tournamentId: body.tournamentId,
      parentMatchUpId: body.parentMatchUpId ?? null,
      eventId: body.eventId ?? null,
      drawId: body.drawId ?? null,
      matchUpFormat: body.matchUpFormat ?? null,
      points: body.points,
      provenance: body.provenance ?? 'official',
    });
    if ('error' in result) throw new ConflictException(VERSION_CONFLICT);
    return result;
  }

  /**
   * Save the sport-agnostic runtime envelope for a matchUp. The scorer's
   * client persists the resume snapshot here; it never touches the relay-fed
   * `points` stream. Score-role gated. 409 on optimistic-version mismatch.
   */
  @Put(':matchUpId/state')
  @HttpCode(HttpStatus.OK)
  @UseGuards(HiveIDGuard, ScoreRoleGuard)
  async saveState(
    @Param('matchUpId') matchUpId: string,
    @Body() body: SaveRuntimeStateBody,
  ): Promise<{ version: number }> {
    if (!matchUpId) throw new BadRequestException('matchUpId path parameter required');
    if (!body?.tournamentId) throw new BadRequestException('tournamentId required');
    if (!body.runtimeState || typeof body.runtimeState !== 'object' || Array.isArray(body.runtimeState)) {
      throw new BadRequestException('runtimeState object required');
    }

    const result = await this.storage.saveRuntimeState({
      matchUpId,
      tournamentId: body.tournamentId,
      parentMatchUpId: body.parentMatchUpId ?? null,
      eventId: body.eventId ?? null,
      drawId: body.drawId ?? null,
      matchUpFormat: body.matchUpFormat ?? null,
      runtimeState: body.runtimeState,
      expectedVersion: body.expectedVersion,
    });
    if ('error' in result) throw new ConflictException(VERSION_CONFLICT);
    return result;
  }

  /**
   * List a tournament's stored point histories. Any authenticated user.
   */
  @Get()
  @UseGuards(HiveIDGuard)
  async list(@Query('tournamentId') tournamentId?: string): Promise<{ documents: MatchUpPointHistoryDocument[] }> {
    if (!tournamentId) throw new BadRequestException('tournamentId query parameter required');
    return { documents: await this.storage.listByTournamentId(tournamentId) };
  }

  /**
   * Fetch one matchUp's full point-by-point history — resume/hydration.
   * Any authenticated user; 404 when absent.
   */
  @Get(':matchUpId')
  @UseGuards(HiveIDGuard)
  async find(@Param('matchUpId') matchUpId: string): Promise<{ document: MatchUpPointHistoryDocument }> {
    const document = await this.storage.getByMatchUpId(matchUpId);
    if (!document) throw new NotFoundException('point history not found');
    return { document };
  }
}

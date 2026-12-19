import { Controller, Get, Param, UseGuards } from '@nestjs/common';

import { AdminRoleGuard } from '../../auth/adminRole.guard';
import { HiveIDGuard } from '../../auth/hiveid.guard';
import { QueryService } from './query.service';

/**
 * Program read surface — a college program's (TEAM's) season, served from the read model.
 *
 * TWO TIERS, and the difference is one predicate, so keep them visibly apart. `GET /programs` and
 * `GET /programs/:teamId/duals` are PUBLIC and carry no auth guard: the query is gated to
 * publicly-visible matchUps (published + embargo lifted) inside `getTeamDuals`, so only public data
 * is ever returned. `GET /programs/:teamId/participations` is the OPERATOR tier — unfiltered, and
 * therefore role-gated. This is the participation view that lets an away
 * dual — owned by the HOST provider, stored ONCE — appear on the visiting team's program page without
 * duplicating the record (ownership vs visibility decoupled).
 */
@Controller('programs')
export class ProgramsController {
  constructor(private readonly query: QueryService) {}

  // Directory: every TEAM with a publicly-visible dual (name + count), for the browse/search page.
  // Declared before the parameterized route; '/programs' and '/programs/:teamId/duals' are distinct
  // path depths so there is no capture, but list-before-detail keeps the ordering conventional.
  @Get()
  async programs(): Promise<{ programs: unknown[] }> {
    return { programs: await this.query.getPrograms() };
  }

  @Get(':teamId/duals')
  async duals(@Param('teamId') teamId: string): Promise<{ teamId: string; duals: unknown[] }> {
    return { teamId, duals: await this.query.getTeamDuals(teamId) };
  }

  /**
   * OPERATOR tier — a programme's FULL season, published or not, for the console.
   *
   * A sibling of `duals` above and NOT a replacement: that one is public and published-only, this
   * one is role-gated and unfiltered. The path says which is which on purpose, because the only
   * thing separating a public feed from an operator feed here is a predicate, and a route named so
   * that the two could be confused is one refactor away from leaking.
   *
   * `participations` rather than `duals` mirrors `/me/participations`, which is the same relation at
   * the person grain with the same auth-gated, unfiltered semantics.
   */
  @Get(':teamId/participations')
  @UseGuards(HiveIDGuard, AdminRoleGuard)
  async participations(@Param('teamId') teamId: string): Promise<{ teamId: string; participations: unknown[] }> {
    return { teamId, participations: await this.query.getTeamParticipations(teamId) };
  }
}

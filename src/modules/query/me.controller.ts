import { Controller, Get, Req, UseGuards } from '@nestjs/common';

import { QueryService } from './query.service';
import { HiveIDGuard } from '../../auth/hiveid.guard';

/**
 * The person-scoped read surface, served entirely by courthive-query (this is
 * the former CFS `/auth/hiveid/me/participations` — moved OFF the mutation
 * server so it never scans tournament records). The HiveID JWT is verified here;
 * the caller's personId is taken from the token if present, else resolved from
 * the shared `users` table.
 */
@UseGuards(HiveIDGuard)
@Controller('me')
export class MeController {
  constructor(private readonly query: QueryService) {}

  @Get('participations')
  async participations(@Req() req: any): Promise<{ personId: string | null; participations: any[] }> {
    const personId = await this.personIdFor(req);
    if (!personId) return { personId: null, participations: [] };
    return { personId, participations: await this.query.getParticipations(personId) };
  }

  @Get('matches')
  async matches(@Req() req: any): Promise<{ personId: string | null; matches: any[] }> {
    const personId = await this.personIdFor(req);
    if (!personId) return { personId: null, matches: [] };
    return { personId, matches: await this.query.getPersonMatches(personId) };
  }

  private async personIdFor(req: any): Promise<string | null> {
    return req.personId ?? (await this.query.resolvePersonId(req.userId));
  }
}

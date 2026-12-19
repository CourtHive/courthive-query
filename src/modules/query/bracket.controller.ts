import { ConflictException, Controller, Get, NotFoundException, Param } from '@nestjs/common';
import { QueryService } from './query.service';

import { publicViewsEnabled } from '../../config/env';
import type { BracketView } from '../../contract';

/**
 * PUBLIC draw bracket — the first query-native public view. The shape is `BracketView` from `src/contract`.
 *
 * UNAUTHENTICATED, like the search: the publish gate is in the SQL (`bracketQuery.ts`), not a guard.
 *
 * Status codes, in the order they are decided:
 *
 * - **404 when `PUBLIC_VIEWS_ENABLED` is off** (the default) — the route answers as if it did not
 *   exist, because participant names are projected raw and privacy is not yet applied at projection.
 * - **404 for anything not publicly visible** — unknown tournament or draw, an unpublished one, or a
 *   draw with no visible matchUp. One answer for all of them, so the response never confirms that
 *   something unpublished exists. Never an empty 200.
 * - **409 for a visible tournament that is not completed** (`tournamentCompleted` in
 *   `bracketQuery.ts`). Not 404: the draw exists and is public, and the client should know to come
 *   back rather than conclude there is no bracket. Live brackets wait for the overlay protocol,
 *   because a snapshot of a draw in play is stale the moment it is served.
 */
@Controller('tournaments')
export class BracketController {
  constructor(private readonly query: QueryService) {}

  @Get(':tournamentId/draws/:drawId/bracket')
  async bracket(@Param('tournamentId') tournamentId: string, @Param('drawId') drawId: string): Promise<BracketView> {
    if (!publicViewsEnabled()) throw new NotFoundException();

    const result = await this.query.getDrawBracket(tournamentId, drawId);
    if (result.status === 'ok') return result.view;
    if (result.status === 'not-completed') {
      throw new ConflictException(
        'This tournament is not completed. Brackets are served for completed tournaments only; live brackets are not available yet.',
      );
    }
    throw new NotFoundException('Bracket not found');
  }
}

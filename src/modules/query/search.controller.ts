import { QueryService, type TournamentSearchResult } from './query.service';
import { Controller, Get, Query } from '@nestjs/common';

/**
 * PUBLIC tournament search — online calendar discovery, served from the read model.
 *
 * WHY IT IS HERE AND NOT ON THE MUTATION SERVER. CFS is the mutation authority and the
 * strong-consistency director surface; every provider-scoped, public and reporting READ belongs to
 * this service. A
 * director's own list — where read-your-writes matters, because the outbox is async — stays on CFS.
 *
 * PUBLISHED-ONLY, and the gate is a predicate in SQL rather than a guard on the route, exactly as
 * `programs.controller` does it. That file's warning applies here too: the only thing separating a
 * public feed from an operator feed is a predicate, so a route named such that the two could be
 * confused is one refactor away from leaking. There is deliberately no operator tier here — an
 * unpublished tournament is found through the CFS calendar, which is provider-scoped already.
 *
 * Registration state is derived by the caller from `entriesOpen` / `entriesClose`: "open" and
 * "closing soon" are functions of NOW, and this service has no clock in its projection.
 */
@Controller('tournaments')
export class SearchController {
  constructor(private readonly query: QueryService) {}

  @Get('search')
  async search(
    @Query('q') q?: string,
    @Query('providerId') providerId?: string,
    @Query('startAfter') startAfter?: string,
    @Query('startBefore') startBefore?: string,
    @Query('entriesCloseAfter') entriesCloseAfter?: string,
    @Query('tournamentLevel') tournamentLevel?: string,
    @Query('levelSystem') levelSystem?: string,
    @Query('levelValue') levelValue?: string,
    @Query('genders') genders?: string,
    @Query('ageCodes') ageCodes?: string,
    @Query('categoryTypes') categoryTypes?: string,
    @Query('excludeCancelled') excludeCancelled?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ): Promise<TournamentSearchResult> {
    return this.query.searchTournaments({
      q: trimmed(q),
      providerId: trimmed(providerId),
      startAfter: trimmed(startAfter),
      startBefore: trimmed(startBefore),
      entriesCloseAfter: trimmed(entriesCloseAfter),
      tournamentLevel: trimmed(tournamentLevel),
      levelSystem: trimmed(levelSystem),
      levelValue: trimmed(levelValue),
      genders: csv(genders),
      ageCodes: csv(ageCodes),
      categoryTypes: csv(categoryTypes),
      excludeCancelled: excludeCancelled === 'true',
      limit: limit === undefined ? undefined : Number(limit),
      offset: offset === undefined ? undefined : Number(offset),
    });
  }
}

/** An empty or whitespace-only parameter is NO filter, never a filter that matches nothing. */
function trimmed(value?: string): string | undefined {
  const trimmedValue = value?.trim();
  return trimmedValue ? trimmedValue : undefined;
}

/** Array facets arrive comma-separated: `?genders=MALE,FEMALE`. */
function csv(value?: string): string[] | undefined {
  const parts = value
    ?.split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  return parts?.length ? parts : undefined;
}

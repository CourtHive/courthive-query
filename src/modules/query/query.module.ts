// QueryModule — the CQRS read-side query API. Serves person-scoped reads
// (participation, match history) as pure SQL over the query_* read tables. This
// is where CFS's former getMyParticipations now lives — off the mutation server.

import { Module } from '@nestjs/common';

import { OperatorAccessService } from './operator-access.service';
import { OperatorListController } from './operator.controller';
import { ProgramsController } from './programs.controller';
import { BracketController } from './bracket.controller';
import { SearchController } from './search.controller';
import { HiveIDGuard } from '../../auth/hiveid.guard';
import { QueryService } from './query.service';
import { MeController } from './me.controller';

@Module({
  controllers: [OperatorListController, MeController, ProgramsController, SearchController, BracketController],
  providers: [QueryService, HiveIDGuard, OperatorAccessService],
  exports: [QueryService],
})
export class QueryModule {}

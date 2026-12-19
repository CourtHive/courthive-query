// StorageModule — owns the pg Pool to the shared `courthive` DB. @Global so the
// feature modules (queue consumer, query API) don't re-import it. The pool is
// created on module init and drained on shutdown.
//
// courthive-query OWNS + migrates the read-model tables (tournaments, match_ups,
// match_up_competitors, entries, tournament_venues). CFS owns/writes the
// projection outbox; this service's consumer reads it and applies the deltas.

import { Global, Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';

import { MigrationRunnerService } from './migration-runner.service';
import { attachPoolErrorHandler } from './pool-error-handler';
import { PG_POOL, getPostgresConfig } from './postgres.config';

@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      // attachPoolErrorHandler, not a bare `new Pool(...)`: an idle client that
      // fails (restart, failover, pg_terminate_backend) emits 'error' on the pool,
      // and with no listener Node throws and the service exits. See its header.
      useFactory: () => attachPoolErrorHandler(new Pool(getPostgresConfig()), 'core-db'),
    },
    MigrationRunnerService,
  ],
  exports: [PG_POOL],
})
export class StorageModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end().catch(() => {
      /* draining a broken pool on shutdown is best-effort */
    });
  }
}

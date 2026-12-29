// ProjectionModule — the queue consumer. Polls the CFS-written projection_queue
// outbox and applies per-row deltas to the read-model tables (owned by this
// service), advancing a durable cursor. Exposes /health/projection for lag +
// failure observability.

import { Module } from '@nestjs/common';

import { ProjectionConsumerService } from './projection-consumer.service';
import { ProjectionHealthController } from './projection-health.controller';
import { ProjectionPruneService } from './projection-prune.service';
import { OutboxSignals } from './outboxSignals';

@Module({
  controllers: [ProjectionHealthController],
  providers: [ProjectionConsumerService, ProjectionPruneService, OutboxSignals],
  exports: [ProjectionConsumerService, ProjectionPruneService],
})
export class ProjectionModule {}

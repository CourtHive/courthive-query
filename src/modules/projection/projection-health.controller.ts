import { Controller, Get } from '@nestjs/common';

import { ProjectionConsumerService } from './projection-consumer.service';
import { ProjectionPruneService } from './projection-prune.service';

@Controller('health')
export class ProjectionHealthController {
  constructor(
    private readonly consumer: ProjectionConsumerService,
    private readonly prune: ProjectionPruneService,
  ) {}

  // Consumer observability: cursor position, queue head, replication lag,
  // applied/failure counts, last error. Always 200 with the numbers — monitoring
  // alerts on `lag` growth or a rising `failures` count; a fail-closed status here
  // would flap on transient queue-empty states.
  @Get('projection')
  async projection() {
    return this.consumer.getStatus();
  }

  // Prune-job observability: watermark, rows deleted last run / total, last run
  // time + error. Monitoring can confirm the outbox is actually being pruned
  // (totalDeleted advancing) and that runs aren't erroring.
  @Get('projection/prune')
  async projectionPrune() {
    return this.prune.getStatus();
  }
}

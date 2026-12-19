// PointHistoryModule — the durable per-matchUp point-by-point SOURCE store.
// The storage class and the relay ingest endpoint (score-role gated). The read
// API is added later. PG_POOL comes from the @Global StorageModule.

import { Module } from '@nestjs/common';

import { PointHistoryController } from './point-history.controller';
import { PointHistoryStorage } from './point-history.storage';

@Module({
  controllers: [PointHistoryController],
  providers: [PointHistoryStorage],
  exports: [PointHistoryStorage],
})
export class PointHistoryModule {}

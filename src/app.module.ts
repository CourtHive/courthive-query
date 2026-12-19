// Root module for courthive-query (the read-model / query service).
//
// StorageModule (@Global) owns the pg Pool to the shared `courthive` DB. The
// read-model tables live there and are owned + migrated by THIS service. Future
// modules: a queue Consumer (reads the CFS projection outbox, applies per-row
// deltas to the read tables) and a Query API (person / team / venue / provider
// reads as pure SQL joins).

import { Module } from '@nestjs/common';

import { PointHistoryModule } from './modules/point-history/point-history.module';
import { ProjectionModule } from './modules/projection/projection.module';
import { HealthModule } from './modules/health/health.module';
import { QueryModule } from './modules/query/query.module';
import { StorageModule } from './storage/storage.module';
import { ConfigsModule } from './config/config.module';

@Module({
  imports: [ConfigsModule, StorageModule, HealthModule, ProjectionModule, QueryModule, PointHistoryModule],
})
export class AppModule {}

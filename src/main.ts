// NestJS bootstrap for courthive-query (the read-model / query service).
//
// Logger config matches the sibling services (CFS / hiveid / declarations) so
// combined log aggregation reads uniformly. Read-only public query surface +
// an internal queue consumer; no auth signing here.

import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { json } from 'express';

import { AppModule } from './app.module';
import { loadEnv } from './config/env';

async function bootstrap() {
  const env = loadEnv();
  const app = await NestFactory.create(AppModule, { logger: ['fatal', 'error', 'warn', 'verbose', 'debug'] });

  app.enableCors({ methods: ['GET'], origin: '*' });
  app.use(json({ limit: '2mb' }));
  app.enableShutdownHooks();

  await app.listen(env.port, '0.0.0.0');
  Logger.verbose(`courthive-query listening on ${await app.getUrl()}`);
  Logger.verbose(`NODE_ENV=${env.nodeEnv}`);
}

bootstrap();

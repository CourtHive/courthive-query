// Global @nestjs/config wiring. Coexists with the hand-rolled config/env.ts
// (which the pg pool + bootstrap use).

import { ConfigModule } from '@nestjs/config';
import { Module } from '@nestjs/common';

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true })],
})
export class ConfigsModule {}

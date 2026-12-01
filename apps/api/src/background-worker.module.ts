import { Module } from '@nestjs/common';
import { AnalyticsMaintenanceModule } from './modules/analytics/analytics-maintenance.module.js';
import { ConfigModule } from '@nestjs/config';
import { redisConfig } from './config/redis.config.js';
import { DrizzleModule } from './database/drizzle.module.js';
import { RefundModule } from './modules/refund/refund.module.js';
import { JobsModule } from './modules/jobs/jobs.module.js';
import { ReservationFinalizationModule } from './modules/reservation/reservation-finalization.module.js';
import { BookingAddonsModule } from './modules/booking-addons/booking-addons.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '../../.env',
      load: [redisConfig],
    }),
    DrizzleModule,
    AnalyticsMaintenanceModule,
    JobsModule,
    RefundModule,
    // Payment confirm reconcile jobs (audit #18).
    ReservationFinalizationModule,
    BookingAddonsModule,
  ],
})
export class BackgroundWorkerModule {}

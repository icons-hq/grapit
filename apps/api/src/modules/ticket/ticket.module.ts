import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { EmailModule } from '../auth/email/email.module.js';
import { PgbossModule } from '../jobs/pgboss.module.js';
import { TossPaymentsModule } from '../payment/toss-payments.module.js';
import { TicketController } from './ticket.controller.js';
import { QrTicketService } from './qr-ticket.service.js';
import { QrReminderRecoveryWorker } from './qr-reminder-recovery.worker.js';

@Module({
  imports: [JwtModule.register({}), EmailModule, PgbossModule, TossPaymentsModule],
  controllers: [TicketController],
  providers: [QrTicketService, QrReminderRecoveryWorker],
  exports: [QrTicketService, QrReminderRecoveryWorker],
})
export class TicketModule {}

import { Module } from '@nestjs/common';
import { JobsModule } from '../jobs/jobs.module.js';
import { PgbossModule } from '../jobs/pgboss.module.js';
import { CancellationModule } from '../cancellation/cancellation.module.js';
import { PaymentModule } from '../payment/payment.module.js';
import { RefundController } from './refund.controller.js';
import { EscrowRefundReviewWorker } from './escrow-refund-review.worker.js';
import { RefundService } from './refund.service.js';

@Module({
  imports: [PaymentModule, CancellationModule, PgbossModule, JobsModule],
  controllers: [RefundController],
  providers: [RefundService, EscrowRefundReviewWorker],
  exports: [RefundService],
})
export class RefundModule {}

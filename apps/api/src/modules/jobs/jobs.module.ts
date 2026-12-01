import { PrewarmModule } from '../ops/prewarm.module.js';
import { DepositVerificationController } from './deposit-verification.controller.js';
import { Module } from '@nestjs/common';
import { BookingModule } from '../booking/booking.module.js';
import { CancellationModule } from '../cancellation/cancellation.module.js';
import { PaymentModule } from '../payment/payment.module.js';
import { AsyncDoneCompensationRecoveryWorker } from './async-done-compensation-recovery.worker.js';
import { CancelledSeatReleaseWorker } from './cancelled-seat-release.worker.js';
import { PendingPaymentExpirationWorker } from './pending-payment-expiration.worker.js';
import { PgbossModule } from './pgboss.module.js';
import { RefundCancelRetryWorker } from './refund-cancel-retry.worker.js';
import { RefundAccountCorrectionService } from '../refund/refund-account-correction.service.js';
import { EmailModule } from '../auth/email/email.module.js';

@Module({
  controllers: [DepositVerificationController],
  imports: [PrewarmModule, PgbossModule, PaymentModule, CancellationModule, BookingModule, EmailModule],
  providers: [
    RefundAccountCorrectionService,
    AsyncDoneCompensationRecoveryWorker,
    CancelledSeatReleaseWorker,
    PendingPaymentExpirationWorker,
    RefundCancelRetryWorker,
  ],
  exports: [
    RefundAccountCorrectionService,
    CancelledSeatReleaseWorker,
    PendingPaymentExpirationWorker,
    RefundCancelRetryWorker,
  ],
})
export class JobsModule {}

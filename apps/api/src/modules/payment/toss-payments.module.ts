import { Module } from '@nestjs/common';
import { PgbossModule } from '../jobs/pgboss.module.js';
import { EscrowDeliveryService } from './escrow-delivery.service.js';
import { EscrowDeliveryWorker } from './escrow-delivery.worker.js';
import { TossPaymentsClient } from './toss-payments.client.js';

@Module({
  imports: [PgbossModule],
  providers: [TossPaymentsClient, EscrowDeliveryService, EscrowDeliveryWorker],
  exports: [TossPaymentsClient, EscrowDeliveryService],
})
export class TossPaymentsModule {}

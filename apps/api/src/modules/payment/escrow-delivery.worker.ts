import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PG_BOSS, PG_BOSS_JOB_NAMES, type PgBossContract } from '../jobs/pgboss.provider.js';
import { EscrowDeliveryService } from './escrow-delivery.service.js';

const QUEUE = PG_BOSS_JOB_NAMES.escrowDelivery;
const RECOVERY_SECONDS = 300;

@Injectable()
export class EscrowDeliveryWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EscrowDeliveryWorker.name);
  private timer?: ReturnType<typeof setInterval>;

  constructor(@Inject(PG_BOSS) private readonly boss: PgBossContract, private readonly deliveries: EscrowDeliveryService) {}

  async onModuleInit() {
    if (!this.deliveries.enabled || !this.boss.isAvailable || this.boss.processesJobs === false) return;
    await this.boss.work<{ paymentId: string }>(QUEUE, async ([job]) => {
      if (job) await this.deliveries.process(job.data.paymentId);
    });
    const recover = async () => {
      try {
        for (const paymentId of await this.deliveries.duePayments(50)) {
          await this.boss.send(QUEUE, { paymentId }, { singletonKey: paymentId, singletonSeconds: RECOVERY_SECONDS });
        }
      } catch {
        this.logger.error('Escrow delivery recovery scheduling failed. The next sweep will retry.');
      }
    };
    // The bounded Cloud Run worker may exit before the first interval.
    await recover();
    this.timer = setInterval(() => void recover(), RECOVERY_SECONDS * 1000);
    this.timer.unref();
  }

  onModuleDestroy() { clearInterval(this.timer); }
}

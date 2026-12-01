import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import { boundedByRunDeadline, waitWithinRunDeadline } from '../../common/run-deadline.js';
import { DRIZZLE, type DrizzleDB } from '../../database/drizzle.provider.js';
import { PG_BOSS, PG_BOSS_JOB_NAMES, type PgBossContract } from '../jobs/pgboss.provider.js';
import { escrowRefundProviderTimeout, RefundService } from './refund.service.js';

const QUEUE = PG_BOSS_JOB_NAMES.escrowRefundReview;
const SWEEP_MS = 5 * 60_000;
const RECHECK_MS = 30 * 60_000;

@Injectable()
export class EscrowRefundReviewWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EscrowRefundReviewWorker.name);
  private timer?: ReturnType<typeof setInterval>;
  private scheduling?: Promise<void>;
  private stopping = false;

  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB, private readonly config: ConfigService,
    private readonly refunds: RefundService, @Inject(PG_BOSS) private readonly boss: PgBossContract) {}

  async onModuleInit() {
    if (this.config.get<string>('TOSS_ESCROW_DELIVERY_ENABLED') !== 'true' || !this.boss.isAvailable
      || this.boss.processesJobs === false) return;
    await this.boss.work<{ refundId: string }>(QUEUE, async ([job]) => {
      if (!job) return;
      const budget = () => escrowRefundProviderTimeout(this.stopping);
      budget();
      await this.refunds.resumeConfirmedEscrowRefund(job.data.refundId, budget);
    });
    await this.schedule();
    if (this.stopping) return;
    this.timer = setInterval(() => void this.schedule(), SWEEP_MS);
    this.timer.unref();
  }

  async onModuleDestroy() {
    this.stopping = true;
    clearInterval(this.timer);
    if (this.scheduling) await waitWithinRunDeadline(this.scheduling, 1_000);
    // pg-boss drains the consumer in beforeApplicationShutdown and retries interrupted jobs.
  }

  private schedule(): Promise<void> {
    if (this.stopping || this.scheduling) return this.scheduling ?? Promise.resolve();
    this.scheduling = this.enqueueDue().catch(() => this.logger.error('Escrow refund review scheduling unavailable'))
      .finally(() => { this.scheduling = undefined; });
    return this.scheduling;
  }

  private async enqueueDue() {
    if (boundedByRunDeadline(1, { reserveMs: 5_000 }) === 0) return;
    const now = new Date();
    const { rows } = await this.db.execute<{ id: string; attempt: string }>(sql`
      SELECT f.id, f.provider_metadata->'cancelRequest'->'options'->>'idempotencyKey' AS attempt
      FROM refunds f JOIN payments p ON p.id = f.payment_id AND p.reservation_id = f.reservation_id
      JOIN reservations r ON r.id = f.reservation_id
      WHERE f.status = 'failed' AND f.result_code IN ('NOT_ALLOWED_PARTIAL_REFUND', 'NOT_PARTIAL_CANCELABLE')
        AND r.status = 'CONFIRMED' AND p.status = 'DONE' AND p.method = 'VIRTUAL_ACCOUNT'
        AND (r.addon_ticket_item_id IS NOT NULL OR (r.cancel_deadline > now() AND f.provider_metadata ? 'rightsRestoredAt'))
        AND f.provider_metadata->'cancelRequest'->'options' ? 'sealedRefundAccount'
        AND f.provider_metadata->'cancelRequest'->'options'->>'idempotencyKey' IS NOT NULL
        AND f.provider_metadata->>'escrowConfirmationRetry' IS DISTINCT FROM 'true'
        AND coalesce(f.provider_metadata->>'nextEscrowReviewAt', '') <= ${now.toISOString()}
      ORDER BY coalesce(f.provider_metadata->>'nextEscrowReviewAt', ''), f.id LIMIT 20`);
    for (const { id, attempt } of rows) {
      if (this.stopping || boundedByRunDeadline(1, { reserveMs: 5_000 }) === 0) return;
      // Persist the queue job before advancing this attempt's polling clock. On an enqueue error it stays due.
      await this.boss.send(QUEUE, { refundId: id }, {
        singletonKey: id, singletonSeconds: SWEEP_MS / 1_000, retryLimit: 3, retryDelay: 60, retryBackoff: true,
      });
      await this.db.execute(sql`UPDATE refunds SET provider_metadata = jsonb_set(provider_metadata, '{nextEscrowReviewAt}',
          to_jsonb(${new Date(now.getTime() + RECHECK_MS).toISOString()}::text))
        WHERE id = ${id} AND status = 'failed' AND provider_metadata->'cancelRequest'->'options'->>'idempotencyKey' = ${attempt}`);
    }
  }
}

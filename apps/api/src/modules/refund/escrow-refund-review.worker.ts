import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import { waitWithinRunDeadline } from '../../common/run-deadline.js';
import { DRIZZLE, type DrizzleDB } from '../../database/drizzle.provider.js';
import { isBackgroundProcessingEnabled } from '../jobs/pgboss.provider.js';
import { RefundService } from './refund.service.js';

@Injectable()
export class EscrowRefundReviewWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EscrowRefundReviewWorker.name);
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  private stopping = false;

  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB, private readonly config: ConfigService,
    private readonly refunds: RefundService) {}

  onModuleInit() {
    if (!isBackgroundProcessingEnabled(this.config) || this.config.get<string>('TOSS_ESCROW_DELIVERY_ENABLED') !== 'true') return;
    const run = () => {
      if (this.stopping || this.active) return;
      this.active = this.sweep().catch(() => this.logger.error('Escrow refund review sweep unavailable'))
        .finally(() => { this.active = undefined; });
    };
    run();
    this.timer = setInterval(run, 5 * 60_000);
    this.timer.unref();
  }

  async onModuleDestroy() {
    this.stopping = true;
    clearInterval(this.timer);
    if (this.active) await waitWithinRunDeadline(this.active, 10_000);
  }

  async sweep() {
    // Claim one row at a time. Concurrent workers skip it and a terminated run leaves the untouched rows due.
    for (let checked = 0; checked < 20 && !this.stopping; checked++) {
      const now = new Date();
      const { rows } = await this.db.execute<{ id: string }>(sql`
        WITH candidate AS (
          SELECT f.id FROM refunds f
          JOIN payments p ON p.id = f.payment_id AND p.reservation_id = f.reservation_id
          JOIN reservations r ON r.id = f.reservation_id
          WHERE f.status = 'failed' AND f.result_code IN ('NOT_ALLOWED_PARTIAL_REFUND', 'NOT_PARTIAL_CANCELABLE')
            AND r.status = 'CONFIRMED' AND p.status = 'DONE' AND p.method = 'VIRTUAL_ACCOUNT'
            AND (r.addon_ticket_item_id IS NOT NULL OR (r.cancel_deadline > now() AND f.provider_metadata ? 'rightsRestoredAt'))
            AND f.provider_metadata->'cancelRequest'->'options' ? 'sealedRefundAccount'
            AND f.provider_metadata->>'escrowConfirmationRetry' IS DISTINCT FROM 'true'
            AND coalesce(f.provider_metadata->>'nextEscrowReviewAt', '') <= ${now.toISOString()}
          ORDER BY coalesce(f.provider_metadata->>'nextEscrowReviewAt', ''), f.id
          LIMIT 1 FOR UPDATE OF f SKIP LOCKED
        ) UPDATE refunds f SET provider_metadata = jsonb_set(f.provider_metadata, '{nextEscrowReviewAt}',
            to_jsonb(${new Date(now.getTime() + 30 * 60_000).toISOString()}::text))
          FROM candidate WHERE f.id = candidate.id RETURNING f.id`);
      if (!rows.length) return;
      try {
        await this.refunds.resumeConfirmedEscrowRefund(rows[0]!.id);
      } catch {
        this.logger.warn(`Escrow refund requires recheck. refundId=${rows[0]!.id}`);
      }
    }
  }
}

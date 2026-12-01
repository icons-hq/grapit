import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, sql } from 'drizzle-orm';
import { isSupportedLocale, type RefundAccountCorrectionInput } from '@grabit/shared';
import { getPrimaryFrontendUrl } from '../../config/frontend-origins.js';
import { DRIZZLE, type DrizzleDB } from '../../database/drizzle.provider.js';
import { payments, refunds, reservations } from '../../database/schema/index.js';
import { EmailService } from '../auth/email/email.service.js';
import { PG_BOSS, type PgBossContract } from '../jobs/pgboss.provider.js';
import { readStoredPaymentCancelRequest, readStoredPaymentCancelReceipt } from '../payment/payment-cancel-policy.js';
import { isTossPaymentCancelCompleted, matchesPendingOrAbortedCancel } from '../payment/toss-cancel-matcher.js';
import { providerRefundReason } from '../payment/toss-cancel-receipt.js';
import { TossPaymentsClient } from '../payment/toss-payments.client.js';
import { openRefundAccount, sameRefundHolder, sealRefundAccount } from '../payment/virtual-account.js';
import { ACCOUNT_REQUIRED, requiredRefundAccount, verifiedAccountRefundAmount, type RefundRow } from './refund-account-state.js';
import { sendRefundCancelRetryJob } from './refund.service.js';

@Injectable()
export class RefundAccountCorrectionService {
  private readonly logger = new Logger(RefundAccountCorrectionService.name);
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly toss: TossPaymentsClient,
    private readonly config: ConfigService,
    private readonly email: EmailService,
    @Inject(PG_BOSS) private readonly boss: PgBossContract,
  ) {}

  /** The worker already owns this attempt and has reconciled the rejected command with Toss. */
  async hold(refund: RefundRow, amount: number) {
    const correction = { id: randomUUID(), amount, rejectedCode: refund.resultCode };
    const key = readStoredPaymentCancelRequest(refund.providerMetadata)!.options.idempotencyKey!;
    const rows = await this.db.update(refunds).set({
      status: 'failed', resultCode: ACCOUNT_REQUIRED, resultMessage: '환불계좌 재입력 대기',
      failedAt: new Date(), failureReason: null, retryCount: refund.retryCount + 1, customerServiceCtaVisible: false,
      providerMetadata: sql`(${refunds.providerMetadata} - 'refundCancelRetry' - 'refundCancelRetryClaim'
        - 'manualReviewRequired') || jsonb_build_object('accountCorrection', ${JSON.stringify(correction)}::jsonb)`,
      updatedAt: new Date(),
    }).where(and(eq(refunds.id, refund.id), eq(refunds.status, 'sent_to_pg'), eq(refunds.retryCount, refund.retryCount),
      eq(refunds.resultCode, refund.resultCode!), sql`${refunds.providerMetadata}->'cancelRequest'->'options'->>'idempotencyKey' = ${key}`))
      .returning({ id: refunds.id });
    return rows.length > 0;
  }

  async submit(reservationId: string, userId: string, input: RefundAccountCorrectionInput) {
    const owner = and(eq(reservations.id, reservationId), eq(reservations.userId, userId));
    const load = (db: Pick<DrizzleDB, 'select'>) => db.select({ refund: refunds, payment: payments })
      .from(reservations).innerJoin(payments, eq(payments.reservationId, reservations.id))
      .innerJoin(refunds, and(eq(refunds.paymentId, payments.id), eq(refunds.reservationId, reservations.id))).where(owner);
    const [order] = await load(this.db);
    if (!order) throw new NotFoundException('환불 요청을 찾을 수 없습니다.');
    const submitted = (r: RefundRow) => (r.providerMetadata as Record<string, unknown> | null)?.lastRefundAccountRequestId === input.requestId;
    if (submitted(order.refund)) return { accepted: true };
    const required = requiredRefundAccount(order.refund);
    if (!required || input.requestId !== required.id) throw new ConflictException('환불 상태를 다시 확인해주세요.');
    const previous = readStoredPaymentCancelRequest(order.refund.providerMetadata);
    if (!previous?.options.sealedRefundAccount) throw new ConflictException('환불 요청을 확인할 수 없습니다.');
    const { payment: current, matchesPayer } = await this.toss.queryRefundAccountPayment(order.payment.paymentKey, input.holderName).catch(() => {
      throw new ServiceUnavailableException('결제사 환불 상태를 확인할 수 없습니다. 잠시 후 다시 시도해주세요.');
    });
    const receipt = { ...readStoredPaymentCancelReceipt(order.refund.providerMetadata), allowPartialStatus: true };
    if (current.paymentKey !== order.payment.paymentKey || current.orderId !== order.payment.tossOrderId
      || current.mId !== this.toss.virtualAccountMid || current.currency !== 'KRW') throw new ConflictException('결제사 거래를 다시 확인해주세요.');
    const alreadyAccepted = isTossPaymentCancelCompleted(current, previous.options.cancelRequestId, receipt)
      || matchesPendingOrAbortedCancel(current, 'IN_PROGRESS', previous.options.cancelRequestId, receipt);
    const now = new Date();
    const enqueue = await this.db.transaction(async tx => {
      const [locked] = await load(tx).for('update');
      if (!locked) throw new NotFoundException('환불 요청을 찾을 수 없습니다.');
      if (submitted(locked.refund)) return null;
      if (requiredRefundAccount(locked.refund)?.id !== input.requestId) throw new ConflictException('환불 상태가 변경됐습니다.');
      let nextCommand = previous;
      const balanceChanged = !alreadyAccepted && verifiedAccountRefundAmount(locked.refund, locked.payment, current, this.toss.virtualAccountMid) !== required.amount;
      const reconcileOnly = alreadyAccepted || balanceChanged;
      if (!reconcileOnly) {
        const encryptionKey = this.config.get<string>('TOSS_VIRTUAL_ACCOUNT_REFUND_KEY', '');
        const old = openRefundAccount(previous.options.sealedRefundAccount!, previous.paymentKey, encryptionKey);
        const originalHolder = sameRefundHolder(old.holderName, input.holderName);
        if (!originalHolder && !matchesPayer) throw new UnprocessableEntityException('원결제의 구매자 또는 입금자 명의 계좌를 입력해주세요.');
        if (old.bank === input.bank && old.accountNumber === input.accountNumber && old.holderName.trim() === input.holderName) {
          throw new BadRequestException('이전에 거절된 계좌 정보와 같습니다.');
        }
        const sealed = sealRefundAccount({ bank: input.bank, accountNumber: input.accountNumber, holderName: input.holderName },
          previous.paymentKey, encryptionKey);
        const id = randomUUID();
        nextCommand = { ...previous, reason: providerRefundReason(id), options: {
          ...previous.options, sealedRefundAccount: sealed, idempotencyKey: 'refund-cancel:' + locked.refund.id + ':' + id,
        } };
        await tx.update(payments).set({ providerMetadata: sql`coalesce(${payments.providerMetadata}, '{}'::jsonb)
          || jsonb_build_object('sealedRefundAccount', ${sealed}::text)` }).where(eq(payments.id, locked.payment.id));
      }
      const patch = { cancelRequest: nextCommand, ...(!balanceChanged && { lastRefundAccountRequestId: input.requestId }),
        ...(!reconcileOnly && { refundAccountCommandAt: now.toISOString() }),
        refundCancelRetry: { nextAttemptAt: now.toISOString() } };
      const history = { requestId: input.requestId, previousReason: previous.reason, previousKey: previous.options.idempotencyKey,
        rejectedCode: required.rejectedCode, submittedAt: now.toISOString(), accountReplaced: !reconcileOnly };
      await tx.update(refunds).set({ status: 'sent_to_pg', resultCode: reconcileOnly ? required.rejectedCode : 'REFUND_ACCOUNT_UPDATED',
        resultMessage: '환불 상태 재확인', failedAt: null, failureReason: null, updatedAt: now,
        providerMetadata: sql`(${refunds.providerMetadata} - 'accountCorrection' - 'lastTransientError')
          || ${JSON.stringify(patch)}::jsonb || jsonb_build_object('refundAccountChanges',
            coalesce(${refunds.providerMetadata}->'refundAccountChanges', '[]'::jsonb) || ${JSON.stringify([history])}::jsonb)`,
      }).where(eq(refunds.id, locked.refund.id));
      return { id: locked.refund.id, count: locked.refund.retryCount, balanceChanged };
    });
    // If the queue is unavailable the committed nextAttemptAt is recovered by the normal sweep.
    if (enqueue) await sendRefundCancelRetryJob(this.boss, this.logger, enqueue.id, enqueue.count, {
      startAfter: now, singletonKey: enqueue.id + ':' + input.requestId,
    });
    if (enqueue?.balanceChanged) throw new ConflictException('토스의 취소 내역이나 잔액이 변경되어 기존 환불 요청을 대조합니다.');
    return { accepted: true };
  }

  /** The pending marker is also the outbox. Lease each email and use one provider idempotency key per correction. */
  async deliverNotices() {
    const { rows } = await this.db.execute<{ id: string; request: string; rid: string; recipient: string; locale: string }>(sql`
      WITH due AS (
        SELECT f.id, r.id AS rid, u.email, u.preferred_locale FROM refunds f
        JOIN reservations r ON r.id = f.reservation_id JOIN users u ON u.id = r.user_id
        WHERE f.status = 'failed' AND f.result_code = ${ACCOUNT_REQUIRED} AND u.account_status = 'active' AND u.is_email_verified
          AND f.provider_metadata->'accountCorrection'->>'id' IS NOT NULL
          AND f.provider_metadata->'accountCorrection'->>'notifiedAt' IS NULL
          AND coalesce((f.provider_metadata->'accountCorrection'->>'retryNoticeAt')::timestamptz, '-infinity') <= now()
        ORDER BY f.updated_at LIMIT 10 FOR UPDATE OF f SKIP LOCKED
      ) UPDATE refunds f SET provider_metadata = jsonb_set(f.provider_metadata, '{accountCorrection,retryNoticeAt}',
        to_jsonb(now() + interval '5 minutes')) FROM due WHERE f.id = due.id
      RETURNING f.id, due.rid, due.email AS recipient, due.preferred_locale AS locale, f.provider_metadata->'accountCorrection'->>'id' AS request`);
    for (const row of rows) {
      const locale = isSupportedLocale(row.locale) ? row.locale : 'ko';
      const base = getPrimaryFrontendUrl(this.config.get<string>('FRONTEND_URL'));
      const url = base + (locale === 'ko' ? '' : '/' + locale) + '/mypage/reservations/' + row.rid;
      try {
        const result = await this.email.sendRefundAccountNotice(row.recipient, url, locale, row.request);
        if (!result.success) throw new Error();
        await this.db.execute(sql`UPDATE refunds SET provider_metadata = jsonb_set(provider_metadata, '{accountCorrection}',
          (provider_metadata->'accountCorrection') || jsonb_build_object('notifiedAt', now(), 'emailId', ${result.id ?? null}::text))
          WHERE id = ${row.id} AND result_code = ${ACCOUNT_REQUIRED}
          AND provider_metadata->'accountCorrection'->>'id' = ${row.request}`);
      } catch { this.logger.warn('Refund account notice deferred to the next delivery attempt'); }
    }
  }
}

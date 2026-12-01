import { ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { getWalletRecoveryCopy, isSupportedLocale, type WalletRecoveryState } from '@grabit/shared';
import { boundedByRunDeadline } from '../../common/run-deadline.js';
import { getPrimaryFrontendUrl } from '../../config/frontend-origins.js';
import { DRIZZLE, type DrizzleDB } from '../../database/drizzle.provider.js';
import { payments, reservations, supportMessages, supportThreads, users } from '../../database/schema/index.js';
import { EmailService } from '../auth/email/email.service.js';
import { PaymentService } from './payment.service.js';
import { asyncWalletCheckout, BUYER_CLOSED_MISSING_WALLET, canCloseMissingWallet, walletRecoveryState } from './wallet-recovery-state.js';

type WalletNotice = WalletRecoveryState | 'review_opened' | 'rebook_available';
const MINUTE = 60_000;
const ESCALATE_AFTER_MS = 30 * MINUTE;
const nextCheck = sql`coalesce(wallet_next_check_at, checkout_started_at + interval '5 minutes')`;

@Injectable()
export class WalletRecoveryService {
  private readonly logger = new Logger(WalletRecoveryService.name);

  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly payment: PaymentService, private readonly email: EmailService) {}

  // A customer report is evidence for the operator, never authority to issue or refund.
  async openCase(orderId: string, userId: string, source: 'charge_report' | 'timeout' | 'late_payment') {
    const charged = source === 'charge_report';
    const late = source === 'late_payment';
    return this.db.transaction(async tx => {
      const [r] = await tx.select({
        id: reservations.id, number: reservations.reservationNumber, startedAt: reservations.checkoutStartedAt,
        minor: reservations.providerChargeAmountMinor, currency: reservations.providerChargeCurrency,
        total: reservations.totalAmount, locale: users.preferredLocale, state: walletRecoveryState,
        clientExit: reservations.walletClientExit, threadId: reservations.walletSupportThreadId, reported: reservations.walletChargeReportedAt,
        canCloseAndRebook: canCloseMissingWallet,
        caseStatus: supportThreads.status,
      }).from(reservations).innerJoin(users, eq(users.id, reservations.userId))
        .leftJoin(payments, eq(payments.reservationId, reservations.id))
        .leftJoin(supportThreads, eq(supportThreads.id, reservations.walletSupportThreadId))
        .where(and(eq(reservations.tossOrderId, orderId), eq(reservations.userId, userId), asyncWalletCheckout))
        .for('update', { of: reservations });
      if (!r) throw new NotFoundException('예매 정보를 찾을 수 없습니다.');
      if (r.threadId && (source === 'timeout' || (charged && r.reported)
        || (late && r.caseStatus !== 'resolved' && r.caseStatus !== 'closed'))) return { received: true };
      if (source === 'timeout' && r.canCloseAndRebook) return { received: false };
      const closedCase = (late || charged) && (r.state === 'buyer_closed' || r.state === 'refund_pending');
      if (r.state !== 'checking' && !closedCase && (source !== 'timeout' || r.state !== 'finalizing')) {
        if (charged) throw new ConflictException('결제 상태가 변경되었습니다. 예매 상세를 확인해 주세요.');
        return { received: false };
      }
      const now = new Date();
      const reason = late ? '종료한 주문에서 결제 기록 발견 · 전액 취소 완료 여부 대조 필요' : charged ? '구매자가 지갑 차감을 신고함'
        : r.state === 'finalizing' ? '결제창 요청 30분 경과 · 승인 확인, 발권 미확인' : '30분 이상 해외결제 결과 미확인';
      const amount = r.currency === 'USD' && r.minor != null
        ? `USD ${(r.minor / 100).toFixed(2)}` : `KRW ${r.total}`;
      const summary = [reason, `브라우저 종료 신호 ${r.clientExit ?? '미수신'}`, `예매번호 ${r.number}`, `PG 주문번호 ${orderId}`, `요청 금액 ${amount}`,
        `결제창 요청 ${r.startedAt?.toISOString()}`].join('\n');
      let threadId = r.threadId;
      if (!threadId) {
        const [thread] = await tx.insert(supportThreads).values({ source: 'cs', category: 'payment_error',
          status: 'waiting_operator', priority: late || charged || r.state === 'finalizing' ? 'urgent' : 'high', escalationState: 'auto_escalated',
          title: `해외결제 확인 · ${r.number}`, summary, userId, reservationId: r.id, locale: r.locale ?? 'ko',
          slaDueAt: new Date(now.getTime() + 60 * MINUTE), escalatedAt: now, lastMessageAt: now, messageCount: 1,
        }).returning({ id: supportThreads.id });
        threadId = thread!.id;
      } else {
        await tx.update(supportThreads).set({ summary, priority: 'urgent', status: 'waiting_operator',
          resolvedAt: null, escalationState: 'auto_escalated', escalatedAt: now, updatedAt: now, lastMessageAt: now,
          messageCount: sql`${supportThreads.messageCount} + 1` }).where(eq(supportThreads.id, threadId));
      }
      await tx.insert(supportMessages).values({ threadId, authorType: 'system', locale: 'ko',
        body: summary, visibility: 'internal', isInternalNote: true });
      await tx.update(reservations).set({ walletSupportThreadId: threadId,
        ...(charged ? { walletChargeReportedAt: now, walletNextCheckAt: now } : {}) }).where(eq(reservations.id, r.id));
      return { received: true };
    });
  }

  // Both the bounded Job and the long-running worker use this entry point.
  // Reserve a row before network I/O. A crashed worker makes it eligible again after five minutes.
  async sweep() {
    const deadline = Date.now() + boundedByRunDeadline(40_000, { reserveMs: 20_000 });
    if (deadline <= Date.now()) return;
    // Clear only untouched, automatically created cases. A buyer's charge report or a
    // conversation already owned by support needs the operator's decision.
    await this.db.execute(sql`update support_threads t set status = 'resolved', escalation_state = 'resolved',
      resolved_at = now(), updated_at = now() from reservations join payments on payments.reservation_id = reservations.id
      where t.id = reservations.wallet_support_thread_id and reservations.wallet_charge_reported_at is null
      and t.assignee_user_id is null and t.status = 'waiting_operator' and t.escalation_state = 'auto_escalated'
      and t.message_count = 1 and ${walletRecoveryState} in ('paid','expired','ended','refunded')`);
    await this.notifyChanges(Math.min(deadline, Date.now() + 8_000));
    for (let processed = 0; processed < 24 && Date.now() + 1000 < deadline; processed += 2) {
      const due = await this.db.execute<{id: string; user_id: string; toss_order_id: string; checkout_started_at: Date;
        cancelled_at: Date | null; lease: Date; needs_attention: boolean}>(sql`
        with due as (
          select reservations.id, payments.provider_metadata#>>'{asyncDoneCompensation,state}' = 'attention' as needs_attention
          from ${reservations} left join ${payments} on payments.reservation_id = reservations.id
          where ${asyncWalletCheckout} and reservations.toss_order_id is not null and ${nextCheck} <= now()
            and ((reservations.status = 'PENDING_PAYMENT' and (payments.id is null or payments.status in ('READY','IN_PROGRESS')
              or (payments.status = 'DONE' and payments.async_status <> 'cancel_pending')))
              or (reservations.status = 'CANCELLED' and reservations.cancel_reason = ${BUYER_CLOSED_MISSING_WALLET}
                and reservations.wallet_next_check_at is not null and (payments.id is null
                  or payments.status in ('READY','IN_PROGRESS','ABORTED','EXPIRED')
                  or (payments.async_status = 'cancel_pending' and payments.provider_metadata#>>'{asyncDoneCompensation,state}' = 'attention'))))
          order by ${nextCheck}, reservations.id limit 2 for update of reservations skip locked
        )
        update reservations r set wallet_next_check_at = date_trunc('milliseconds', now()) + interval '5 minutes'
        from due where r.id = due.id returning r.id, r.user_id, r.toss_order_id, r.checkout_started_at,
          r.cancelled_at, r.wallet_next_check_at as lease, due.needs_attention`);
      if (!due.rows.length) break;
      await Promise.all(due.rows.map(async row => {
        const old = Date.now() - new Date(row.checkout_started_at).getTime() >= ESCALATE_AFTER_MS;
        try {
          const result = row.needs_attention ? { outcome: 'unavailable', closedPaymentNeedsReview: true }
            : await this.payment.checkPaymentStatus({ orderId: row.toss_order_id, userId: row.user_id }, deadline);
          if (row.cancelled_at && result.closedPaymentNeedsReview) await this.openCase(row.toss_order_id, row.user_id, 'late_payment');
          else if (old && !row.cancelled_at) await this.openCase(row.toss_order_id, row.user_id, 'timeout');
          const now = new Date();
          const closedForADay = row.cancelled_at && now.getTime() - new Date(row.cancelled_at).getTime() >= 24 * 60 * MINUTE;
          const intervalMinutes = closedForADay ? 24 * 60 : old ? 30 : 5;
          await this.db.update(reservations).set({
            ...(result.outcome === 'checked' ? { walletCheckedAt: now } : {}),
            walletNextCheckAt: new Date(now.getTime() + intervalMinutes * MINUTE),
          }).where(and(eq(reservations.id, row.id), eq(reservations.walletNextCheckAt, new Date(row.lease))));
        } catch {
          this.logger.warn(`해외결제 재확인 필요 reservationId=${row.id}`);
        }
      }));
    }
  }

  private async notifyChanges(deadline: number) {
    // Successful seat orders already receive one issuance email. This also covers
    // add-on success and cases settled via webhook while the customer is offline.
    const noticeState = sql<WalletNotice | null>`case
      when ${canCloseMissingWallet} then 'rebook_available'
      when ${walletRecoveryState} in ('checking','finalizing') and reservations.wallet_support_thread_id is not null then 'review_opened'
      when ${walletRecoveryState} = 'paid'
      and reservations.addon_ticket_item_id is null then null else ${walletRecoveryState} end`;
    for (let i = 0; i < 12 && Date.now() + 500 < deadline; i++) {
      const claim = await this.db.execute<{id: string; reservation_number: string; email: string;
        locale: string; state: WalletNotice; lease: Date}>(sql`with candidate as (
        select reservations.id, users.email, users.preferred_locale as locale, ${noticeState} as state
        from ${reservations} join ${users} on users.id = reservations.user_id
          left join ${payments} on payments.reservation_id = reservations.id
        where reservations.wallet_next_check_at is not null and users.is_email_verified
          and (wallet_notice_after is null or wallet_notice_after <= now())
          and ${noticeState} in ('expired','ended','refund_pending','refunded','paid','review_opened','rebook_available')
          and wallet_notified_state is distinct from ${noticeState}
        order by wallet_next_check_at, reservations.id limit 1 for update of reservations skip locked
      ) update reservations r set wallet_notice_after = date_trunc('milliseconds', now()) + interval '10 minutes'
        from candidate c where r.id = c.id
        returning r.id, r.reservation_number, c.email, c.locale, c.state, r.wallet_notice_after as lease`);
      const row = claim.rows[0];
      if (!row) break;
      const locale = isSupportedLocale(row.locale) ? row.locale : 'ko';
      const copy = getWalletRecoveryCopy(locale);
      const label = row.state === 'review_opened' ? copy.opened : copy[row.state];
      const url = `${getPrimaryFrontendUrl()}${locale === 'ko' ? '' : '/' + locale}/mypage/reservations/${row.id}`;
      try {
        const sent = await this.email.sendWalletUpdate(row.email, `[Grabit] ${label}`,
          `${row.reservation_number}\n${label}\n${copy.notice}\n${url}`, `wallet-${row.id}-${row.state}`);
        if (!sent.success) throw new Error('delivery failed');
        await this.db.update(reservations).set({ walletNotifiedState: row.state, walletNoticeAfter: null })
          .where(and(eq(reservations.id, row.id), eq(reservations.walletNoticeAfter, new Date(row.lease))));
      } catch {
        this.logger.warn(`해외결제 상태 메일 재시도 필요 reservationId=${row.id}`);
      }
    }
  }
}

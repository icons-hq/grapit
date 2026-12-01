import type { RefundTimeline, RefundPreviewResponse, ReservationDetail } from '@grabit/shared';
import type { refunds, ticketItems } from '../../database/schema/index.js';
import { getVirtualAccountRefundReview } from './virtual-account-refund-review.js';
import { requiredRefundAccount } from '../refund/refund-account-state.js';
type RefundRecord = typeof refunds.$inferSelect;
type RefundStateMachineStatus = RefundRecord['status'];
export const REFUND_FOLLOW_UP_DELAY_MS = 3 * 24 * 60 * 60 * 1000;

export function hasRestoredRefundRights(refund: Pick<RefundRecord, 'status' | 'providerMetadata'> | null | undefined): boolean {
  if (refund?.status !== 'failed' || !refund.providerMetadata || typeof refund.providerMetadata !== 'object') return false;
  return typeof (refund.providerMetadata as Record<string, unknown>).rightsRestoredAt === 'string';
}

const REFUND_TIMELINE_STATE_MAP: Record<
  RefundStateMachineStatus,
  RefundTimeline['currentState']
> = {
  requested: 'REQUESTED',
  sent_to_pg: 'SENT_TO_PG',
  processing_at_pg: 'PROCESSING_AT_PG',
  completed: 'COMPLETED',
  failed: 'FAILED',
};

export function toRefundTimeline(refund: RefundRecord, now: Date = new Date()): RefundTimeline {
  const correction = requiredRefundAccount(refund);
  if (correction) return { currentState: 'REQUESTED', requestedAt: refund.requestedAt.toISOString(),
    accountCorrection: { requestId: correction.id, refundableAmount: correction.amount }, customerServiceCtaVisible: false };
  const review = getVirtualAccountRefundReview(refund);
  if (review) {
    return { currentState: 'REQUESTED', requestedAt: review.requestedAt,
      operatorReview: { lastAttemptAt: refund.requestedAt.toISOString(), refundableAmount: review.quote.refundableAmount },
      expectedDepositAt: null, customerServiceCtaVisible: false };
  }
  // Historical expected_deposit_at values were created locally as +3 days.
  // Keep the processing follow-up threshold separate from issuer settlement.
  const original = (refund.providerMetadata as { originalRequestedAt?: unknown } | null)?.originalRequestedAt;
  const requestedAt = typeof original === 'string' && Number.isFinite(Date.parse(original))
    ? new Date(original) : refund.requestedAt;
  const isDelayed = refund.status !== 'completed'
    && requestedAt.getTime() + REFUND_FOLLOW_UP_DELAY_MS < now.getTime();

  return {
    currentState: REFUND_TIMELINE_STATE_MAP[refund.status],
    requestedAt: requestedAt.toISOString(),
    sentToPgAt: refund.sentToPgAt?.toISOString() ?? null,
    processedAtPgAt: refund.processingAtPgAt?.toISOString() ?? null,
    completedAt: refund.completedAt?.toISOString() ?? null,
    failedAt: refund.failedAt?.toISOString() ?? null,
    expectedDepositAt: null,
    customerServiceCtaVisible: refund.customerServiceCtaVisible || isDelayed,
  };
}

export function reservationRefundTimeline(refund: RefundRecord | null | undefined, items: Array<typeof ticketItems.$inferSelect>): RefundTimeline | null {
  if (refund) {
    const timeline = toRefundTimeline(refund);
    if (timeline.operatorReview || !hasRestoredRefundRights(refund)) return timeline;
  }
  return ticketItemRefundTimeline(items);
}

export function ticketItemRefundTimeline(items: Array<typeof ticketItems.$inferSelect>): RefundTimeline | null {
  const cancelled = items.filter((item) => item.status === 'cancelled' || item.status === 'cancellation_pending');
  if (!cancelled.length) return null;
  const pending = cancelled.find((item) => item.status === 'cancellation_pending');
  const times = cancelled.map((item) => item.cancellationCommand?.requestedAt ?? item.cancelledAt?.toISOString()).filter((time): time is string => Boolean(time)).sort();
  if (!times.length) return null;
  return {
    currentState: pending ? (pending.cancellationCommand?.processingAtPgAt ? 'PROCESSING_AT_PG'
      : pending.cancellationCommand?.sentToPgAt ? 'SENT_TO_PG' : 'REQUESTED') : 'COMPLETED',
    sentToPgAt: pending?.cancellationCommand?.sentToPgAt,
    processedAtPgAt: pending?.cancellationCommand?.processingAtPgAt,
    requestedAt: times[0]!, completedAt: pending ? null : cancelled.map((item) => item.cancellationCommand?.completedAt ?? item.cancelledAt?.toISOString()).filter(Boolean).sort().at(-1)!,
    expectedDepositAt: null,
    customerServiceCtaVisible: Boolean(pending && pending.cancelledAt && pending.cancelledAt.getTime() + REFUND_FOLLOW_UP_DELAY_MS < Date.now()),
  };
}

export function reservationProviderRefund(items: Array<typeof ticketItems.$inferSelect>, refund: RefundRecord | null,
  payment: { amount: number; providerChargeAmountMinor?: number | null; providerChargeCurrency?: string | null } | undefined,
): RefundPreviewResponse['providerRefund'] {
  const amounts: Array<{ currency: string; amountMinor: number }> = items
    .filter((item) => item.status === 'cancelled' && item.cancellationCommand)
    .map((item) => item.cancellationCommand!);
  if (refund?.status === 'completed' && refund.providerMetadata && typeof refund.providerMetadata === 'object') {
    const amount = (refund.providerMetadata as Record<string, unknown>).providerRefund;
    if (amount && typeof amount === 'object') {
      const value = amount as { currency?: unknown; amountMinor?: unknown };
      if (typeof value.currency === 'string' && typeof value.amountMinor === 'number') {
        amounts.push({ currency: value.currency, amountMinor: value.amountMinor });
      }
    }
  }
  if (!amounts.length || !payment) return null;
  const currency = amounts[0]!.currency;
  if (!['KRW', 'USD'].includes(currency) || amounts.some((amount) => amount.currency !== currency
    || !Number.isSafeInteger(amount.amountMinor) || amount.amountMinor < 0)) return null;
  const amountMinor = amounts.reduce((sum, amount) => sum + amount.amountMinor, 0);
  const cap = currency === 'USD' ? payment.providerChargeAmountMinor : payment.amount;
  if (!Number.isSafeInteger(amountMinor) || cap === null || cap === undefined || amountMinor > cap) return null;
  return { currency: currency as 'KRW' | 'USD', amountMinor,
    amountDecimal: (amountMinor / (currency === 'USD' ? 100 : 1)).toFixed(currency === 'USD' ? 2 : 0) };
}

// A legacy zero-refund seat has no provider command. Require its recorded cancellation and fee
// as evidence: an untouched free ticket also has zero amounts.
export function hasStoredZeroRefund(item: {
  cancelledAt: Date | null; cancelReason: string | null; refundableAmount: number;
  cancellationFee: number; price: number; addonAmount?: number;
}): boolean {
  return Boolean(item.cancelledAt && item.cancelReason) && item.refundableAmount === 0
    && item.cancellationFee === item.price + (item.addonAmount ?? 0);
}

export function reservationCancellationRecovery(items: Array<typeof ticketItems.$inferSelect>, refund: RefundRecord | null): ReservationDetail['cancellationRecovery'] {
  if (refund && ['requested', 'sent_to_pg', 'processing_at_pg'].includes(refund.status)) return { kind: 'reservation' };
  if (refund && !hasRestoredRefundRights(refund)) return null;
  const item = items.find((item) => item.status === 'cancellation_pending' && (item.cancellationCommand || hasStoredZeroRefund(item)));
  return item ? { kind: 'ticket', ticketItemId: item.id } : null;
}

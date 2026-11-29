import { cancellationQuoteSchema, type CancellationQuote } from '@grabit/shared';
import type { refunds } from '../../database/schema/index.js';
import { readStoredPaymentCancelRequest } from '../payment/payment-cancel-policy.js';

type RefundRecord = typeof refunds.$inferSelect;
type Review = { requestedAt: string; quote: CancellationQuote };

function reviewFromAttempt(resultCode: unknown, requestedAt: unknown, metadata: Record<string, unknown>): Review | null {
  if (resultCode !== 'NOT_ALLOWED_PARTIAL_REFUND' && resultCode !== 'NOT_PARTIAL_CANCELABLE') return null;
  if (typeof requestedAt !== 'string' || !Number.isFinite(Date.parse(requestedAt))
    || typeof metadata.rightsRestoredAt !== 'string') return null;
  // The frozen refund-account option exists only on a virtual-account cancel. This also identifies
  // pre-rollout rejections for which the payment snapshot did not retain useEscrow.
  const options = readStoredPaymentCancelRequest(metadata)?.options;
  if (!options?.sealedRefundAccount || typeof options.cancelAmount !== 'number') return null;
  const parsed = cancellationQuoteSchema.safeParse(metadata.cancellationQuote);
  return parsed.success && parsed.data.refundableAmount === options.cancelAmount
    ? { requestedAt, quote: parsed.data } : null;
}

/** Only a proved rejection with restored rights can be resubmitted by an operator. A pending or
 * ambiguous attempt always stays on its existing reconciliation path. Archive order is chronological. */
export function getVirtualAccountRefundReview(refund: RefundRecord | null | undefined): Review | null {
  if (refund?.status !== 'failed' || !refund.providerMetadata || typeof refund.providerMetadata !== 'object') return null;
  const metadata = refund.providerMetadata as Record<string, unknown>;
  if (typeof metadata.rightsRestoredAt !== 'string') return null;
  if (Array.isArray(metadata.previousAttempts)) {
    for (const attempt of metadata.previousAttempts) {
      if (!attempt || typeof attempt !== 'object') continue;
      const review = reviewFromAttempt(attempt.resultCode, attempt.requestedAt, attempt);
      if (review) return review;
    }
  }
  return reviewFromAttempt(refund.resultCode, refund.requestedAt.toISOString(), metadata);
}

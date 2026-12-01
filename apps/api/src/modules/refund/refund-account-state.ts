import { z } from 'zod';
import type { payments, refunds } from '../../database/schema/index.js';
import { hasProviderCancelForCommand, hasUnchangedCancellationBalance, readStoredPaymentCancelRequest } from '../payment/payment-cancel-policy.js';
import type { TossPaymentResponse } from '../payment/toss-payments.client.js';

export const ACCOUNT_REQUIRED = 'REFUND_ACCOUNT_REQUIRED';
export const ACCOUNT_REJECTIONS = ['INVALID_ACCOUNT_INFO', 'INVALID_REFUND_ACCOUNT_INFO', 'INVALID_REFUND_ACCOUNT_NUMBER', 'INVALID_ACCOUNT_NUMBER', 'INVALID_BANK'] as const;
export type RefundRow = typeof refunds.$inferSelect;
export type PaymentRow = typeof payments.$inferSelect;
const marker = z.object({ id: z.string().uuid(), amount: z.number().int().positive(), rejectedCode: z.string() });

export function requiredRefundAccount(refund: Pick<RefundRow, 'status' | 'resultCode' | 'providerMetadata'>) {
  if (refund.status !== 'failed' || refund.resultCode !== ACCOUNT_REQUIRED) return null;
  const parsed = marker.safeParse((refund.providerMetadata as Record<string, unknown> | null)?.accountCorrection);
  return parsed.success ? parsed.data : null;
}

export function rejectedRefundAccount(refund: RefundRow, payment: PaymentRow) {
  return refund.status === 'sent_to_pg' && ACCOUNT_REJECTIONS.some(code => code === refund.resultCode)
    && !/점검|maintenance/i.test(refund.resultMessage ?? '')
    && ['VIRTUAL_ACCOUNT', '가상계좌'].includes(payment.method) && payment.currency === 'KRW'
    && Boolean(readStoredPaymentCancelRequest(refund.providerMetadata)?.options.sealedRefundAccount);
}

/** An account change can replace only a rejected command whose original amount is still available. */
export function verifiedAccountRefundAmount(refund: RefundRow, payment: PaymentRow, remote: TossPaymentResponse, mid: string) {
  const meta = refund.providerMetadata as Record<string, unknown> | null;
  const command = readStoredPaymentCancelRequest(meta);
  const snapshot = meta?.providerRefund as { amountMinor?: number; balanceBeforeMinor?: number } | undefined;
  const amount = snapshot?.amountMinor;
  if (!meta || !command?.options.sealedRefundAccount || meta.providerTransactionKey || meta.rightsRestoredAt
    || !amount || !Number.isSafeInteger(amount) || amount < 1 || amount > (snapshot?.balanceBeforeMinor ?? 0)
    || amount !== (meta.cancellationQuote as { refundableAmount?: number } | undefined)?.refundableAmount
    || amount !== (command.options.cancelAmount ?? snapshot?.balanceBeforeMinor)
    || !['VIRTUAL_ACCOUNT','가상계좌'].includes(payment.method) || !['VIRTUAL_ACCOUNT','가상계좌'].includes(remote.method ?? '')
    || payment.provider !== 'CARD' || payment.currency !== 'KRW' || remote.currency !== 'KRW'
    || !['DONE','PARTIAL_CANCELED'].includes(payment.status) || !['DONE','PARTIAL_CANCELED'].includes(remote.status)
    || command.options.secretKeyScope && command.options.secretKeyScope !== 'default'
    || command.paymentKey !== payment.paymentKey || remote.paymentKey !== payment.paymentKey
    || remote.orderId !== payment.tossOrderId || remote.mId !== mid || remote.totalAmount !== payment.amount
    || !hasUnchangedCancellationBalance(remote, meta.providerRefund) || hasProviderCancelForCommand(remote, command)
    || remote.cancels?.some(c => c.cancelStatus !== 'DONE' && c.cancelStatus !== 'ABORTED')) return null;
  return amount;
}

/** A corrected destination creates a new provider command, while the buyer's original quote and request time stay fixed. */
export function refundCommandStartedAt(refund: Pick<RefundRow, 'providerMetadata' | 'requestedAt'>) {
  const value = (refund.providerMetadata as Record<string, unknown> | null)?.refundAccountCommandAt;
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value) : refund.requestedAt;
}

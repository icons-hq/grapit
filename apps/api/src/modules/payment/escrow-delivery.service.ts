import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { waitWithinRunDeadline } from '../../common/run-deadline.js';
import { DRIZZLE, type DrizzleDB } from '../../database/drizzle.provider.js';
import { EscrowDeliveryStore, type EscrowDeliveryResult } from './escrow-delivery.store.js';
import { categorizeTossMethodLabel } from './payment-method-policy.js';
import { TossPaymentError, TossPaymentsClient } from './toss-payments.client.js';

type Order = NonNullable<Awaited<ReturnType<EscrowDeliveryStore['readOrder']>>>;

function localHold(order: Order): EscrowDeliveryResult | undefined {
  if (!order.hold) return;
  if (order.hold === 'QR_NOT_ISSUED' || order.hold === 'ADDON_NOT_ISSUED') return { outcome: 'waiting', reason: order.hold };
  if (order.hold === 'PAYMENT_NOT_COMPLETE') return { outcome: 'ineligible', reason: order.hold };
  if (order.hold === 'NOT_ESCROW') return { outcome: 'ineligible', reason: order.hold, useEscrow: false };
  return { outcome: 'review', reason: order.hold };
}

function providerFailure(error: unknown): EscrowDeliveryResult {
  if (!(error instanceof TossPaymentError)) return { outcome: 'retry', reason: 'DELIVERY_CHECK_UNAVAILABLE' };
  const reason = /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code) ? error.code : 'PROVIDER_ERROR';
  if (reason === 'FORBIDDEN_REGISTERED_DELIVERY') return { outcome: 'retry', reason };
  if (reason === 'FORBIDDEN_CONFIRMED_ESCROW' || reason === 'FORBIDDEN_CANCELED_ESCROW') return { outcome: 'closed', reason };
  const status = error.httpStatus;
  // 404 can precede visibility of a newly opened escrow. A conflicting POST must be reconciled by GET.
  const terminal = status === 400 || (status === 403 && reason !== 'FORBIDDEN_REQUEST');
  return { outcome: terminal ? 'review' : 'retry', reason };
}

@Injectable()
export class EscrowDeliveryService {
  private readonly store: EscrowDeliveryStore;
  private readonly logger = new Logger(EscrowDeliveryService.name);

  constructor(@Inject(DRIZZLE) db: DrizzleDB, private readonly toss: TossPaymentsClient, private readonly config: ConfigService) {
    this.store = new EscrowDeliveryStore(db);
  }

  get enabled() { return this.config.get<string>('TOSS_ESCROW_DELIVERY_ENABLED') === 'true'; }

  /** Start after QR or paid add-on issuance commits. The worker also discovers missed or interrupted attempts. */
  async onDigitalItemsIssued(paymentId: string): Promise<void> {
    if (!this.enabled) return;
    const attempt = this.process(paymentId, 'issued').catch(() => this.logger.error('Escrow delivery deferred to the recovery worker'));
    // Request-based Cloud Run can suspend CPU after the HTTP response. Give the immediate attempt a
    // short window alongside receipt generation; a slow provider cannot hold the checkout indefinitely.
    await waitWithinRunDeadline(attempt, 1500);
  }

  duePayments(limit: number) { return this.store.duePayments(limit); }

  async preview(paymentId: string): Promise<EscrowDeliveryResult> {
    const order = await this.store.readOrder(paymentId);
    if (!order) return { outcome: 'ineligible', reason: 'NOT_DOMESTIC_PAYMENT' };
    const hold = localHold(order);
    if (hold?.outcome === 'ineligible') return hold;
    return this.checkProvider(order);
  }

  async process(paymentId: string, source: 'worker' | 'issued' | 'operator' = 'worker'): Promise<EscrowDeliveryResult> {
    if (!this.enabled) return { outcome: 'ineligible', reason: 'DISABLED' };
    const order = await this.store.readOrder(paymentId);
    if (!order) return { outcome: 'ineligible', reason: 'NOT_DOMESTIC_PAYMENT' };
    const hold = localHold(order);
    if (!order.confirmedAt || hold?.outcome === 'ineligible') return hold ?? { outcome: 'ineligible' };
    const claim = await this.store.claim(paymentId, order.confirmedAt, !hold && source === 'issued', source === 'operator',
      order.hold !== 'REFUND_HISTORY');
    if (!claim) return this.store.previousResult(paymentId);

    const result = hold?.outcome === 'waiting' ? hold : await this.checkProvider(order, claim.claimToken);
    await this.store.finish(paymentId, claim.claimToken, claim.attempts, result);
    if (result.outcome === 'review' || result.outcome === 'retry') {
      this.logger.warn(`Escrow delivery ${result.outcome}. paymentId=${paymentId} reason=${result.reason}`);
    }
    return result;
  }

  private async checkProvider(order: Order, claimToken?: string): Promise<EscrowDeliveryResult> {
    let useEscrow: boolean | undefined;
    try {
      const payment = await this.toss.queryPayment(order.paymentKey);
      const mid = this.toss.virtualAccountMid;
      if (payment.mId !== mid || payment.paymentKey !== order.paymentKey || payment.orderId !== order.orderId
        || payment.currency !== 'KRW' || payment.totalAmount !== order.amount
        || categorizeTossMethodLabel(payment.method) !== categorizeTossMethodLabel(order.method)) {
        return { outcome: 'review', reason: 'PROVIDER_PAYMENT_MISMATCH' };
      }
      useEscrow = payment.useEscrow;
      if (useEscrow === false) return { outcome: 'ineligible', reason: 'NOT_ESCROW', useEscrow };
      if (payment.status === 'WAITING_FOR_DEPOSIT') return { outcome: 'waiting', reason: 'AWAITING_DEPOSIT' };
      if (payment.status !== 'DONE' || payment.balanceAmount !== order.amount) {
        return { outcome: 'review', reason: 'PROVIDER_PAYMENT_NOT_FULLY_PAID' };
      }
      // A pending cancellation may leave the full balance visible until it settles.
      if (payment.cancels?.some(cancel => cancel.cancelStatus === 'IN_PROGRESS')) {
        return { outcome: 'retry', reason: 'PROVIDER_CANCEL_IN_PROGRESS', useEscrow };
      }
      if (payment.cancels?.some(cancel => cancel.cancelStatus !== 'ABORTED')) {
        return { outcome: 'review', reason: 'PROVIDER_CANCEL_HISTORY', useEscrow };
      }
      if (payment.useEscrow !== true || typeof payment.escrowKey !== 'string' || !payment.escrowKey.trim()) {
        return { outcome: 'retry', reason: 'ESCROW_NOT_VISIBLE', useEscrow };
      }
      const result = localHold(order) ?? await this.checkEscrow(order, payment.escrowKey, claimToken);
      return { ...result, useEscrow };
    } catch (error) {
      return { ...providerFailure(error), useEscrow };
    }
  }

  private async checkEscrow(order: Order, escrowKey: string, claimToken?: string): Promise<EscrowDeliveryResult> {
    const escrow = await this.toss.queryEscrow(escrowKey);
    if (escrow.id !== escrowKey || escrow.targetType !== 'PAYMENT'
      || escrow.mid !== this.toss.virtualAccountMid || escrow.targetId !== order.paymentKey) {
      return { outcome: 'review', reason: 'ESCROW_PAYMENT_MISMATCH' };
    }
    if (escrow.status === 'CANCEL_REQUESTED') return { outcome: 'review', reason: 'CANCEL_REQUESTED' };
    if (escrow.status !== 'IN_PROGRESS') return { outcome: 'closed', reason: escrow.status };
    // Checkout sends one order-level digital product. A split shipment needs a product mapping.
    if (escrow.products.length !== 1 || escrow.deliveryIds.length > 1) {
      return { outcome: 'review', reason: 'ESCROW_PRODUCT_MAPPING' };
    }
    if (escrow.deliveryIds.length === 1) return { outcome: 'already_registered', deliveryId: escrow.deliveryIds[0] };
    if (!claimToken) return { outcome: 'ready' };

    if (!order.receivedAt) return { outcome: 'waiting', reason: 'QR_NOT_ISSUED' };
    const targetId = escrow.products[0]!.id;
    const receivedAt = order.receivedAt.toISOString().slice(0, 19) + '+00:00';
    const key = 'grabit-escrow-' + createHash('sha256').update(JSON.stringify([escrow.id, targetId])).digest('hex');
    const hash = createHash('sha256').update(JSON.stringify([key, order.receiverName, receivedAt])).digest('hex');
    // Persist the exact request identity before sending, even if the subsequent transaction loses its connection.
    const submission = await this.store.beginSubmission(order.paymentId, claimToken, hash);
    if (submission === 'lost') return { outcome: 'retry', reason: 'CLAIM_LOST' };
    if (submission === 'changed') return { outcome: 'review', reason: 'DELIVERY_DETAILS_CHANGED' };
    return this.store.submitUnderOrderLock(order.paymentId, claimToken, async current => {
      if (current.confirmedAt?.getTime() !== order.confirmedAt?.getTime() || current.orderId !== order.orderId
        || current.amount !== order.amount || current.paymentKey !== order.paymentKey) {
        return { outcome: 'retry', reason: 'PAYMENT_CHANGED' };
      }
      const hold = localHold(current);
      if (hold) return hold;
      if (current.receiverName !== order.receiverName || current.receivedAt?.getTime() !== order.receivedAt?.getTime()) {
        return { outcome: 'review', reason: 'DELIVERY_DETAILS_CHANGED' };
      }
      const delivery = await this.toss.registerDirectDelivery(targetId, current.receiverName, receivedAt, key);
      if (delivery.targetId !== targetId) return { outcome: 'retry', reason: 'DELIVERY_TARGET_MISMATCH' };
      return { outcome: 'registered', deliveryId: delivery.id };
    });
  }
}

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { StartedTestContainer } from 'testcontainers';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, eq, sql } from 'drizzle-orm';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { DrizzleDB } from '../src/database/drizzle.provider.js';
import * as schema from '../src/database/schema/index.js';
import { TossPaymentError } from '../src/modules/payment/toss-payments.client.js';
import { PaymentService } from '../src/modules/payment/payment.service.js';
import { buildPgBossOptions, initializePgBoss, loadPgBossConstructor, PG_BOSS_JOB_NAMES, stopPgBossForShutdown } from '../src/modules/jobs/pgboss.provider.js';
import { EscrowRefundReviewWorker } from '../src/modules/refund/escrow-refund-review.worker.js';
import { RefundService } from '../src/modules/refund/refund.service.js';
import { AdminBookingService } from '../src/modules/admin/admin-booking.service.js';
import { PaymentCancellationFinalizerService, JOB_ENQUEUE_FAILED } from '../src/modules/cancellation/payment-cancellation-finalizer.service.js';
import { HeldCancelledSeatRecoveryWorker } from '../src/modules/cancellation/held-cancelled-seat-recovery.worker.js';
import { RefundCancelRetryWorker } from '../src/modules/jobs/refund-cancel-retry.worker.js';
import { RefundAccountCorrectionService } from '../src/modules/refund/refund-account-correction.service.js';
import { requiredRefundAccount } from '../src/modules/refund/refund-account-state.js';
import { openRefundAccount, sealRefundAccount } from '../src/modules/payment/virtual-account.js';
import { readStoredPaymentCancelRequest } from '../src/modules/payment/payment-cancel-policy.js';
import { HistoricalSeatCancellationFixture } from './helpers/historical-seat-cancellation.js';
import { QrTicketService } from '../src/modules/ticket/qr-ticket.service.js';
import { startPostgresContainer } from './helpers/postgres-container.js';
import { createPostgresPoolCleanup } from './helpers/postgres-pool-cleanup.js';

const { users, venues, performances, showtimes, reservations, reservationSeats, payments, refunds,
  ticketItems, seatInventories, tickets } = schema;

type ProviderSnapshot = {
  paymentKey: string;
  orderId: string;
  status: string;
  currency: string;
  totalAmount: number;
  balanceAmount: number;
  isPartialCancelable: boolean;
  cancels: Array<{ cancelAmount: number; cancelReason: string; cancelStatus: string; canceledAt: string; transactionKey: string }>;
};

/** A provider double that behaves like Toss: a completed cancel lowers the balance and appends a receipt. */
function provider(snapshot: ProviderSnapshot, behavior: { fail?: () => Error | null } = {}) {
  return {
    queryPayment: vi.fn(async () => structuredClone(snapshot)),
    cancelPayment: vi.fn(async (_key: string, reason: string, options: { cancelAmount?: number }) => {
      const failure = behavior.fail?.();
      if (failure) throw failure;
      const amount = options.cancelAmount ?? snapshot.balanceAmount;
      snapshot.balanceAmount -= amount;
      snapshot.status = snapshot.balanceAmount === 0 ? 'CANCELED' : 'PARTIAL_CANCELED';
      snapshot.cancels.push({ cancelAmount: amount, cancelReason: reason, cancelStatus: 'DONE',
        canceledAt: new Date().toISOString(), transactionKey: randomUUID() });
      return structuredClone(snapshot);
    }),
  };
}

describe('Refund and cancellation recovery — PostgreSQL', () => {
  let container: StartedTestContainer;
  let closePool: (() => Promise<void>) | undefined;
  let db: DrizzleDB;
  let qr: QrTicketService;
  let adminId: string;

  beforeAll(async () => {
    const postgres = await startPostgresContainer({ database: 'refund_recovery_test' });
    container = postgres.container;
    const pool = new Pool({ host: postgres.host, port: postgres.port,
      user: 'postgres', password: 'test', database: 'refund_recovery_test', max: 8 });
    closePool = createPostgresPoolCleanup(pool);
    db = drizzle(pool, { schema });
    await migrate(db, { migrationsFolder: 'src/database/migrations' });
    qr = new QrTicketService(db, new ConfigService({
      QR_TICKET_SECRET: 'isolated-test-signing-secret-at-least-32-characters',
      QR_TICKET_SECRET_VERSION: 'test-v1', FRONTEND_URL: 'https://example.test',
    }), new JwtService(), { sendTicketEmail: vi.fn() } as never, { isAvailable: false } as never);
    const [admin] = await db.insert(users).values({ email: `admin-${randomUUID()}@example.test`, name: 'Operator',
      phone: '+821000000001', gender: 'unspecified', birthDate: '1990-01-01', role: 'admin' }).returning();
    adminId = admin!.id;
  }, 120000);

  afterAll(async () => { await closePool?.(); await container?.stop(); });

  async function purchase(options: {
    ticketCount?: number;
    price?: number;
    fixedCancellationFee?: boolean;
    showtimeAt?: Date;
    cancelDeadline?: Date;
    bookedAt?: Date;
    /** Provider approval time; defaults to the booking (reservation creation) time. */
    paidAt?: Date;
    issueQr?: boolean;
    seatInventory?: boolean;
  } = {}) {
    const id = randomUUID();
    const price = options.price ?? 50000;
    const bookedAt = options.bookedAt ?? new Date(Date.now() - 2 * 86400000);
    const showtimeAt = options.showtimeAt ?? new Date(Date.now() + 30 * 86400000);
    const [user] = await db.insert(users).values({ email: `${id}@example.test`, name: 'Buyer', phone: '+821000000000',
      gender: 'unspecified', birthDate: '1990-01-01', isPhoneVerified: true, isEmailVerified: true }).returning();
    const [venue] = await db.insert(venues).values({ name: `Venue-${id}` }).returning();
    const [performance] = await db.insert(performances).values({ title: 'Recovery', genre: 'artist_celebrity',
      venueId: venue!.id, ageRating: '전체관람가', status: 'selling', publishState: 'published',
      startDate: showtimeAt, endDate: showtimeAt }).returning();
    await db.insert(schema.bookingPolicies).values({ performanceId: performance!.id, maxTicketsPerUser: 4,
      cancelledSeatHoldMinMinutes: 1, cancelledSeatHoldMaxMinutes: 1 });
    const [showtime] = await db.insert(showtimes).values({ performanceId: performance!.id, dateTime: showtimeAt }).returning();
    const ticketCount = options.ticketCount ?? 2;
    const amount = (price + 2000) * ticketCount;
    const [reservation] = await db.insert(reservations).values({ userId: user!.id, showtimeId: showtime!.id,
      reservationNumber: id.slice(0, 28), tossOrderId: `GRP-${id}`, status: 'CONFIRMED', totalAmount: amount,
      fixedCancellationFee: options.fixedCancellationFee,
      cancelDeadline: options.cancelDeadline ?? new Date(showtimeAt.getTime() - 86400000), createdAt: bookedAt }).returning();
    const [payment] = await db.insert(payments).values({ reservationId: reservation!.id, paymentKey: `pay_${id}`,
      tossOrderId: reservation!.tossOrderId!, method: 'CARD', amount, status: 'DONE', paidAt: options.paidAt ?? bookedAt }).returning();
    const items = [];
    for (let index = 0; index < ticketCount; index++) {
      const seatKey = `1F:A-${index + 1}`;
      await db.insert(reservationSeats).values({ reservationId: reservation!.id, seatId: seatKey, tierName: 'VIP',
        price, row: 'A', number: String(index + 1) });
      const [item] = await db.insert(ticketItems).values({ reservationId: reservation!.id, paymentId: payment!.id,
        showtimeId: showtime!.id, seatId: seatKey, seatKey, floorKey: '1F', floorLabel: '1층', tierName: 'VIP',
        row: 'A', number: String(index + 1), price, serviceFee: 2000, createdAt: bookedAt }).returning();
      items.push(item!);
      if (options.seatInventory !== false) {
        await db.insert(seatInventories).values({ showtimeId: showtime!.id, seatId: seatKey, seatKey, floorKey: '1F',
          status: 'sold', soldAt: bookedAt });
      }
    }
    if (options.issueQr !== false) {
      await qr.ensureIssuedTicketsForReservation({ reservationId: reservation!.id, paymentId: payment!.id });
    }
    const snapshot: ProviderSnapshot = { paymentKey: payment!.paymentKey, orderId: reservation!.tossOrderId!, status: 'DONE',
      currency: 'KRW', totalAmount: amount, balanceAmount: amount, isPartialCancelable: true, cancels: [] };
    return { userId: user!.id, reservation: reservation!, payment: payment!, showtime: showtime!, items, snapshot };
  }

  const finalizer = (pgBoss: unknown = { isAvailable: false }) =>
    new PaymentCancellationFinalizerService(db, pgBoss as never);

  async function seat(showtimeId: string, seatKey: string) {
    const [row] = await db.select().from(seatInventories)
      .where(and(eq(seatInventories.showtimeId, showtimeId), eq(seatInventories.seatKey, seatKey)));
    return row!;
  }

  async function refundOf(reservationId: string) {
    const [row] = await db.select().from(refunds).where(eq(refunds.reservationId, reservationId));
    return row!;
  }

  async function rejectedBankPayment() {
    const f = await purchase({ price: 380000, ticketCount: 1, bookedAt: new Date() });
    const key = Buffer.alloc(32, 8).toString('base64');
    const old = { bank: '20', accountNumber: '1234567891', holderName: 'Buyer' };
    const replacement = { ...old, accountNumber: '1234567892' };
    await db.update(payments).set({ method: 'VIRTUAL_ACCOUNT', providerMetadata: {
      sealedRefundAccount: sealRefundAccount(old, f.payment.paymentKey, key) } }).where(eq(payments.id, f.payment.id));
    Object.assign(f.snapshot, { method: '가상계좌', mId: 'test-mid' });
    let reject = true;
    const toss = { ...provider(f.snapshot, { fail: () => reject ? new TossPaymentError('INVALID_ACCOUNT_INFO', 'Invalid account', 400) : null }),
      virtualAccountMid: 'test-mid', queryRefundAccountPayment: async () => ({ payment: structuredClone(f.snapshot), matchesPayer: false }) };
    const mail = { sendRefundAccountNotice: vi.fn().mockResolvedValue({ success: true, id: 'mail-receipt' }) };
    const boss = { isAvailable: true, send: vi.fn().mockResolvedValue(randomUUID()) };
    const config = new ConfigService({ TOSS_VIRTUAL_ACCOUNT_REFUND_KEY: key, FRONTEND_URL: 'https://example.test' });
    const corrections = new RefundAccountCorrectionService(db, toss as never, config, mail as never, boss as never);
    const worker = new RefundCancelRetryWorker(db, toss as never, finalizer(), boss as never, config, corrections);
    const service = new RefundService(db, toss as never, finalizer(), boss as never);
    await service.requestRefund(f.reservation.id, f.userId, 'buyer cancellation');
    const first = await refundOf(f.reservation.id);
    expect(first).toMatchObject({ status: 'sent_to_pg', resultCode: 'INVALID_ACCOUNT_INFO' });
    const original = readStoredPaymentCancelRequest(first.providerMetadata)!;
    return { f, key, old, replacement, toss, mail, corrections, worker, service, first, original, allowRefund: () => { reject = false; } };
  }

  it('recovers a rejected bank account on the original quote, emails once and resumes only one corrected command', async () => {
    const { f, key, old, replacement, toss, mail, corrections, worker, service, first, original, allowRefund } = await rejectedBankPayment();
    // The legacy job was scheduled in the future. A sweep must pick it up without another cancel POST.
    await worker.recoverStaleRefunds();
    const held = await refundOf(f.reservation.id);
    const pending = requiredRefundAccount(held)!;
    expect(pending).toMatchObject({ amount: 382000 });
    expect(await service.getRefundPreview(f.reservation.id, f.userId)).toMatchObject({
      refundTimeline: { accountCorrection: { requestId: pending.id, refundableAmount: 382000 } },
    });
    await Promise.all([corrections.deliverNotices(), corrections.deliverNotices()]);
    expect(mail.sendRefundAccountNotice).toHaveBeenCalledExactlyOnceWith(expect.any(String),
      'https://example.test/mypage/reservations/' + f.reservation.id, 'ko', pending.id);
    await expect(service.requestAdminRefund(f.reservation.id, adminId, 'retry')).rejects.toThrow('환불계좌');
    expect((await worker.handleJob({ refundId: held.id, attempt: first.retryCount + 1 })).status).toBe('already_terminal');
    const submit = (userId = f.userId, account = replacement) =>
      corrections.submit(f.reservation.id, userId, { ...account, requestId: pending.id });
    await expect(submit(adminId)).rejects.toThrow('환불 요청을 찾을 수 없습니다');
    await expect(submit(f.userId, old)).rejects.toThrow('이전에 거절된');
    await expect(submit(f.userId, { ...replacement, holderName: 'Another person' })).rejects.toThrow('입금자 명의');
    const orderId = f.snapshot.orderId;
    f.snapshot.orderId = 'other-order';
    await expect(submit()).rejects.toThrow('거래를 다시 확인');
    f.snapshot.orderId = orderId;
    expect(toss.cancelPayment).toHaveBeenCalledTimes(1);
    const originalRequestedAt = new Date(first.requestedAt.getTime() - 20 * 86400000);
    await db.update(refunds).set({ requestedAt: originalRequestedAt }).where(eq(refunds.id, held.id));
    const results = await Promise.all([submit(), submit()]);
    expect(results).toEqual([{ accepted: true }, { accepted: true }]);
    const resumed = await refundOf(f.reservation.id);
    const command = readStoredPaymentCancelRequest(resumed.providerMetadata)!;
    expect(command.options.idempotencyKey).not.toBe(original.options.idempotencyKey);
    expect(openRefundAccount(command.options.sealedRefundAccount!, f.payment.paymentKey, key)).toEqual(replacement);
    expect(JSON.stringify(resumed.providerMetadata)).not.toContain(replacement.accountNumber);
    expect(resumed.requestedAt).toEqual(originalRequestedAt);
    allowRefund();
    const job = { refundId: held.id, attempt: resumed.retryCount + 1 };
    await Promise.all([worker.handleJob(job), worker.handleJob(job)]);
    expect(await refundOf(f.reservation.id)).toMatchObject({ status: 'completed' });
    expect(toss.cancelPayment).toHaveBeenCalledTimes(2);
    expect(f.snapshot.cancels).toMatchObject([{ cancelAmount: 382000, cancelReason: command.reason }]);
    expect(f.snapshot.balanceAmount).toBe(0);
  });

  it.each(['original-completed', 'unrelated-pending'] as const)('reconciles %s on correction without sending another cancellation', async outcome => {
    const { f, first, original, replacement, toss, worker, corrections } = await rejectedBankPayment();
    await worker.handleJob({ refundId: first.id, attempt: first.retryCount + 1 });
    const held = await refundOf(f.reservation.id);
    const input = { ...replacement, requestId: requiredRefundAccount(held)!.id };
    const completed = outcome === 'original-completed';
    f.snapshot.cancels.push({ cancelAmount: f.snapshot.totalAmount, cancelStatus: completed ? 'DONE' : 'IN_PROGRESS',
      cancelReason: completed ? original.reason : 'other refund', transactionKey: randomUUID(), canceledAt: new Date().toISOString() });
    if (completed) {
      f.snapshot.status = 'CANCELED'; f.snapshot.balanceAmount = 0;
      expect(await corrections.submit(f.reservation.id, f.userId, input)).toEqual({ accepted: true });
    } else {
      await expect(corrections.submit(f.reservation.id, f.userId, input)).rejects.toThrow('기존 환불 요청을 대조');
    }
    const released = await refundOf(f.reservation.id);
    expect(readStoredPaymentCancelRequest(released.providerMetadata)).toEqual(original);
    const result = await worker.handleJob({ refundId: first.id, attempt: released.retryCount + 1 });
    expect(result.status).toBe(completed ? 'completed' : 'failed');
    expect(toss.cancelPayment).toHaveBeenCalledTimes(1);
  });

  it('recovers a recorded zero-refund cancellation without starting one for another free ticket', async () => {
    const f = await purchase({ price: 0 });
    const pg = provider(f.snapshot);
    const booking = new HistoricalSeatCancellationFixture(db, pg as never, {} as never, { broadcastSeatUpdate: vi.fn() } as never,
      {} as never, {} as never, qr, undefined, undefined, finalizer());
    const [first, next] = f.items;
    await db.update(ticketItems).set({ status: 'cancellation_pending', cancelledAt: new Date(),
      cancelReason: 'previous zero refund', refundableAmount: 0, cancellationFee: 0 }).where(eq(ticketItems.id, first!.id));
    expect((await booking.getReservationDetail(f.reservation.id, f.userId)).cancellationRecovery).toEqual({ kind: 'ticket', ticketItemId: first!.id });
    await expect(booking.recoverTicketItemCancellation(f.reservation.id, next!.id, f.userId)).rejects.toThrow('예매 전체');
    const result = await booking.recoverTicketItemCancellation(f.reservation.id, first!.id, f.userId);
    expect(result.ticketItems.find(item => item.id === first!.id)?.status).toBe('CANCELLED');
    expect(result.ticketItems.find(item => item.id === next!.id)?.status).toBe('ACTIVE');
    const credentials = await db.select().from(tickets).where(eq(tickets.ticketItemId, first!.id));
    expect(credentials.every(row => row.status === 'revoked')).toBe(true);
    expect(pg.cancelPayment).not.toHaveBeenCalled();
  });

  it.each([false, true])('cancels every remaining seat on a four-ticket booking (historical partial refund: %s)', async priorRefund => {
    const f = await purchase({ ticketCount: 4, bookedAt: new Date() });
    const toss = provider(f.snapshot);
    const settlement = finalizer();
    const booking = new HistoricalSeatCancellationFixture(db, toss as never, {} as never, {} as never,
      {} as never, {} as never, qr, undefined, undefined, settlement);
    if (priorRefund) await booking.cancelTicketItem(f.reservation.id, f.items[0]!.id, f.userId, 'Historical seat refund');
    const active = priorRefund ? f.items.slice(1) : f.items;
    const before = structuredClone(f.snapshot);
    for (const item of active) {
      await expect(booking.recoverTicketItemCancellation(f.reservation.id, item.id, f.userId)).rejects.toThrow('예매 전체');
    }
    expect(f.snapshot).toEqual(before);
    const refunds = new RefundService(db, toss as never, settlement);
    const preview = await refunds.getRefundPreview(f.reservation.id, f.userId);
    expect(preview.cancellationQuote!.items.map(i => i.ticketItemId).sort()).toEqual(active.map(i => i.id).sort());
    const result = await refunds.requestRefund(f.reservation.id, f.userId, '예매 전체 취소', { expectedRefundableAmount: before.balanceAmount });
    expect(result.refundTimeline?.currentState).toBe('COMPLETED');
    expect(f.snapshot.balanceAmount).toBe(0);
    expect(f.snapshot.cancels).toHaveLength(priorRefund ? 2 : 1);
    const detail = await booking.getReservationDetail(f.reservation.id, f.userId);
    expect(detail.status).toBe('CANCELLED');
    expect(detail.ticketItems).toHaveLength(4);
    expect(detail.ticketItems.every(item => item.status === 'CANCELLED' && !item.qrCredential)).toBe(true);
  });

  it('keeps historical and remaining USD ticket cancellations separate from a KRW add-on', async () => {
    const f = await purchase({ ticketCount: 2, price: 30000, bookedAt: new Date() });
    await db.update(payments).set({ providerChargeCurrency: 'USD', providerChargeAmountMinor: 6400,
      providerMetadata: { secretKeyScope: 'overseas-card' } }).where(eq(payments.id, f.payment.id));
    Object.assign(f.snapshot, { currency: 'USD', totalAmount: 64, balanceAmount: 64 });
    const parentToss = provider(f.snapshot);
    const settlement = finalizer();
    const buyer = new HistoricalSeatCancellationFixture(db, parentToss as never, {} as never, {} as never,
      {} as never, {} as never, qr, undefined, undefined, settlement);

    const addonOrder = randomUUID();
    const [child] = await db.insert(reservations).values({ userId: f.userId, showtimeId: f.showtime.id,
      reservationNumber: addonOrder.slice(0, 28), tossOrderId: addonOrder, status: 'CONFIRMED',
      totalAmount: 80000, addonAmount: 80000, addonTicketItemId: f.items[1]!.id, cancelDeadline: f.reservation.cancelDeadline }).returning();
    const addonKey = randomUUID();
    await db.insert(payments).values({ reservationId: child!.id, paymentKey: addonKey, tossOrderId: addonOrder,
      amount: 80000, method: 'CARD', currency: 'KRW', status: 'DONE', paidAt: new Date() });

    await buyer.cancelTicketItem(f.reservation.id, f.items[0]!.id, f.userId, 'Historical seat refund');
    const partial = await buyer.getReservationDetail(f.reservation.id, f.userId);
    expect(partial).toMatchObject({ status: 'CONFIRMED', ticketRefundAmount: null,
      refundProviderAmount: { currency: 'USD', amountMinor: 3200 } });
    expect(partial.ticketItems.filter(item => item.status === 'CANCELLED')).toMatchObject([
      { cancellation: { refundableAmount: 32000 } },
    ]);

    const refunds = new RefundService(db, parentToss as never, settlement);
    await refunds.requestRefund(f.reservation.id, f.userId, 'Remaining ticket and add-on');
    const addonToss = provider({ paymentKey: addonKey, orderId: addonOrder, status: 'DONE', currency: 'KRW',
      totalAmount: 80000, balanceAmount: 80000, isPartialCancelable: true, cancels: [] });
    const addonRefund = await refundOf(child!.id);
    await new RefundCancelRetryWorker(db, addonToss as never, settlement).handleJob({ refundId: addonRefund.id, attempt: 1 });

    const detail = await buyer.getReservationDetail(f.reservation.id, f.userId);
    expect(detail).toMatchObject({ status: 'CANCELLED', ticketRefundAmount: 32000, refundTimeline: { currentState: 'COMPLETED' },
      refundProviderAmount: { currency: 'USD', amountMinor: 6400 },
      addonRefundReceipts: [{ status: 'completed', refundableAmount: 80000, providerRefund: { currency: 'KRW', amountMinor: 80000 } }],
    });
    expect(detail.ticketItems.map(item => [item.status, item.cancellation?.refundableAmount])).toEqual([
      ['CANCELLED', 32000], ['CANCELLED', 32000],
    ]);
    expect(f.snapshot.cancels.map(cancel => cancel.cancelAmount)).toEqual([32, 32]);
  });

  it.each(['reservation', 'seat'] as const)('binds the actual PG transaction after a shortened %s cancellation reason', async scope => {
    const f = await purchase({});
    await db.update(payments).set({ method: 'VIRTUAL_ACCOUNT', providerMetadata: { sealedRefundAccount: 'fixture' } })
      .where(eq(payments.id, f.payment.id));
    Object.assign(f.snapshot, { method: '가상계좌' });
    const toss = provider(f.snapshot);
    const send = toss.cancelPayment.getMockImplementation()!;
    toss.cancelPayment.mockImplementation(async (...args) => {
      const result = await send(...args);
      result.cancels[0]!.cancelReason = '환불';
      return { ...result, lastTransactionKey: scope === 'seat' ? undefined : result.cancels[0]!.transactionKey };
    });
    const reason = '구매자 요청으로 환불합니다. '.repeat(6);
    if (scope === 'reservation') {
      const result = await new RefundService(db, toss as never, finalizer()).requestRefund(f.reservation.id, f.userId, reason);
      expect(result.refundTimeline?.currentState).toBe('COMPLETED');
      const row = await refundOf(f.reservation.id);
      expect(row.providerMetadata).toMatchObject({ cancelReason: reason, providerTransactionKey: f.snapshot.cancels[0]!.transactionKey });
      const replay = await finalizer().finalizeFullPaymentCancellation({ source: 'refund_retry', refundId: row.id,
        reason, providerResponse: { ...f.snapshot, method: '가상계좌' }, context: {
          reservation: { id: f.reservation.id, showtimeId: f.showtime.id },
          payment: { id: f.payment.id, paymentKey: f.payment.paymentKey }, seats: [], bookingPolicy: null,
        } });
      expect(replay.alreadyFinalized).toBe(true);
    } else {
      const buyer = new HistoricalSeatCancellationFixture(db, toss as never, {} as never, { broadcastSeatUpdate: vi.fn() } as never,
        {} as never, {} as never, qr, undefined, undefined, finalizer());
      await buyer.cancelTicketItem(f.reservation.id, f.items[0]!.id, f.userId, reason);
      const [item] = await db.select().from(ticketItems).where(eq(ticketItems.id, f.items[0]!.id));
      expect(item).toMatchObject({ status: 'cancelled', cancelReason: reason, cancellationCommand: { transactionKey: f.snapshot.cancels[0]!.transactionKey } });
    }
    expect(toss.cancelPayment).toHaveBeenCalledTimes(1);
  });

  it('recovers a failed overseas card refund from a verified GET and tolerates duplicate delivery', async () => {
    const f = await purchase({ ticketCount: 1, price: 380000, bookedAt: new Date() });
    await db.update(payments).set({ providerChargeCurrency: 'USD', providerChargeAmountMinor: 25976,
      providerMetadata: { secretKeyScope: 'overseas-card' } }).where(eq(payments.id, f.payment.id));
    Object.assign(f.snapshot, { currency: 'USD', totalAmount: 259.76, balanceAmount: 259.76 });
    const toss = provider(f.snapshot, { fail: () => new Error('lost response') });
    const settlement = finalizer();
    await new RefundService(db, toss as never, settlement).requestRefund(f.reservation.id, f.userId, '取消预订');
    const row = await refundOf(f.reservation.id);
    const stored = row.providerMetadata as { cancelRequest: { reason: string } };
    await db.update(refunds).set({ status: 'failed', failedAt: new Date(),
      resultCode: 'BALANCE_RECONCILIATION_REQUIRED', customerServiceCtaVisible: true,
      providerMetadata: { ...stored, manualReviewRequired: true, cancelRequest: { ...stored.cancelRequest,
        reason: `取消预订 [${row.id}]` } } }).where(eq(refunds.id, row.id));
    expect((await db.select().from(ticketItems).where(eq(ticketItems.reservationId, f.reservation.id)))[0]!.status).toBe('cancellation_pending');

    const verified = { ...f.snapshot, status: 'CANCELED', balanceAmount: 0, cancels: [{ cancelAmount: 259.76,
      cancelReason: `取消?? [${row.id}]`, cancelStatus: 'DONE', canceledAt: new Date().toISOString(), transactionKey: randomUUID() }] };
    const service = new PaymentService(db, undefined, undefined, undefined, undefined, settlement);
    const event = { eventId: randomUUID(), eventType: 'PAYMENT_STATUS_CHANGED' as const, data: verified };
    await Promise.all([service.finalizeConfirmedCancelWebhook(event, verified), service.finalizeConfirmedCancelWebhook(event, verified)]);
    expect(await service.finalizeConfirmedCancelWebhook(event, verified)).toBe('already_finalized');
    expect(toss.cancelPayment).toHaveBeenCalledTimes(1);
    const completed = await refundOf(f.reservation.id);
    expect(completed).toMatchObject({ status: 'completed', customerServiceCtaVisible: false, failedAt: null });
    expect(completed.providerMetadata).not.toHaveProperty('manualReviewRequired');
    const booking = new HistoricalSeatCancellationFixture(db, toss as never, {} as never, {} as never,
      {} as never, {} as never, qr, undefined, undefined, settlement);
    const detail = await booking.getReservationDetail(f.reservation.id, f.userId);
    expect(detail).toMatchObject({ status: 'CANCELLED', refundTimeline: { currentState: 'COMPLETED' } });
    expect(detail.ticketItems).toHaveLength(1);
    expect(detail.ticketItems[0]).toMatchObject({ status: 'CANCELLED', cancellation: { refundStatus: 'COMPLETED', refundableAmount: 382000 } });
    expect(detail.refundProviderAmount).toMatchObject({ currency: 'USD', amountMinor: 25976 });
    expect(detail.ticketItems[0]?.qrCredential).toBeFalsy();
  });

  it('finalizes a provider-completed refund for ticket items whose QR credential was never issued (#79)', async () => {
    const f = await purchase({ issueQr: false });
    const toss = provider(f.snapshot);

    const result = await new RefundService(db, toss as never, finalizer()).requestRefund(f.reservation.id, f.userId, 'No QR yet');

    expect(result.refundTimeline?.currentState).toBe('COMPLETED');
    const [reservation] = await db.select().from(reservations).where(eq(reservations.id, f.reservation.id));
    expect(reservation!.status).toBe('CANCELLED');
    const items = await db.select().from(ticketItems).where(eq(ticketItems.reservationId, f.reservation.id));
    expect(items.every((item) => item.status === 'cancelled')).toBe(true);
    expect((await seat(f.showtime.id, '1F:A-1')).status).toBe('held_cancelled');
  });

  it('keeps an earlier seat cancellation intact when a quote-less provider full cancel arrives (#81)', async () => {
    const f = await purchase();
    const earlierCancelledAt = new Date(Date.now() - 3600000);
    const [first, second] = f.items;
    await db.update(ticketItems).set({ status: 'cancelled', cancelledAt: earlierCancelledAt, cancelReason: 'seat',
      cancellationFee: 4000, serviceFeeRefund: 0, refundableAmount: 46000, reopenState: 'available' })
      .where(eq(ticketItems.id, first!.id));
    await db.update(tickets).set({ status: 'revoked', revokedAt: earlierCancelledAt }).where(eq(tickets.ticketItemId, first!.id));
    // The first seat was released and is now being bought by someone else.
    await db.update(seatInventories).set({ status: 'locked', soldAt: null })
      .where(and(eq(seatInventories.showtimeId, f.showtime.id), eq(seatInventories.seatKey, '1F:A-1')));

    await finalizer().finalizeFullPaymentCancellation({
      source: 'cancel_webhook',
      context: { reservation: { id: f.reservation.id, showtimeId: f.showtime.id },
        payment: { id: f.payment.id, paymentKey: f.payment.paymentKey }, bookingPolicy: null,
        seats: [{ seatId: '1F:A-1' }, { seatId: '1F:A-2' }] },
      reason: 'PG console cancel',
      // The console refunded the whole remaining balance: seat B (52,000) plus seat A's retained 6,000.
      providerResponse: { status: 'CANCELED', currency: 'KRW', totalAmount: 104000, balanceAmount: 0 },
    });

    const [cancelledFirst] = await db.select().from(ticketItems).where(eq(ticketItems.id, first!.id));
    expect(cancelledFirst).toMatchObject({ cancellationFee: 4000, refundableAmount: 46000, cancelReason: 'seat' });
    expect(cancelledFirst!.cancelledAt).toEqual(earlierCancelledAt);
    const [firstTicket] = await db.select().from(tickets).where(eq(tickets.ticketItemId, first!.id));
    expect(firstTicket!.revokedAt).toEqual(earlierCancelledAt);
    const [cancelledSecond] = await db.select().from(ticketItems).where(eq(ticketItems.id, second!.id));
    // Refund totals follow the provider: 46,000 + 58,000 = 104,000 KRW actually returned.
    expect(cancelledSecond).toMatchObject({ status: 'cancelled', refundableAmount: 58000, cancellationFee: 0, serviceFeeRefund: 2000 });
    const [payment] = await db.select().from(payments).where(eq(payments.id, f.payment.id));
    expect((payment!.providerMetadata as Record<string, unknown>).quotelessCancellationReconciliation).toMatchObject({
      status: 'ATTRIBUTED', providerCancelAmount: 58000, faceValueAmount: 52000, differenceAmount: 6000,
      attributedTicketItemId: second!.id,
    });
    expect((await seat(f.showtime.id, '1F:A-1')).status).toBe('locked');
    expect((await seat(f.showtime.id, '1F:A-2')).status).toBe('held_cancelled');
  });

  it('writes the release job id in the cancellation transaction and recovers seats whose job never ran (#24)', async () => {
    const sent = await purchase();
    const sentJobs: string[] = [];
    const okBoss = { isAvailable: true, send: vi.fn(async (_name: string, _payload: unknown, options: { id: string }) => {
      // The job id must already be committed when the job is created.
      expect((await seat(sent.showtime.id, '1F:A-1')).reopenJobId).toBe(options.id);
      sentJobs.push(options.id);
      return options.id;
    }) };
    await new RefundService(db, provider(sent.snapshot) as never, finalizer(okBoss)).requestRefund(sent.reservation.id, sent.userId, 'ok');
    expect((await seat(sent.showtime.id, '1F:A-1')).reopenJobId).toBe(sentJobs[0]);

    const lost = await purchase();
    const brokenBoss = { isAvailable: true, send: vi.fn().mockRejectedValue(new Error('connection refused')) };
    await new RefundService(db, provider(lost.snapshot) as never, finalizer(brokenBoss)).requestRefund(lost.reservation.id, lost.userId, 'lost');
    expect((await seat(lost.showtime.id, '1F:A-1'))).toMatchObject({ status: 'held_cancelled', reopenJobId: JOB_ENQUEUE_FAILED });

    // Imminent showtime and a seat already resold to another active ticket item stay untouched.
    const imminent = await purchase({ showtimeAt: new Date(Date.now() + 3 * 60000), cancelDeadline: new Date(Date.now() + 60000) });
    await finalizer().finalizeFullPaymentCancellation({ source: 'cancel_webhook',
      context: { reservation: { id: imminent.reservation.id, showtimeId: imminent.showtime.id },
        payment: { id: imminent.payment.id, paymentKey: imminent.payment.paymentKey }, bookingPolicy: null,
        seats: [{ seatId: '1F:A-1' }, { seatId: '1F:A-2' }] },
      reason: 'imminent', providerResponse: { status: 'CANCELED', balanceAmount: 0 } });

    const worker = new HeldCancelledSeatRecoveryWorker(db);
    await worker.releaseExpiredHeldSeats(new Date(Date.now() - 60000));
    expect((await seat(lost.showtime.id, '1F:A-1')).status).toBe('held_cancelled');

    const result = await worker.releaseExpiredHeldSeats(new Date(Date.now() + 30 * 60000));
    expect(result.releasedSeats).toBeGreaterThanOrEqual(2);
    expect((await seat(lost.showtime.id, '1F:A-1'))).toMatchObject({ status: 'available', reopenJobId: null });
    expect((await seat(lost.showtime.id, '1F:A-2')).status).toBe('available');
    const lostItems = await db.select().from(ticketItems).where(eq(ticketItems.reservationId, lost.reservation.id));
    expect(lostItems.every((item) => item.reopenState === 'available')).toBe(true);
    expect((await seat(imminent.showtime.id, '1F:A-1')).status).toBe('held_cancelled');
  });

  it('runs a duplicated retry attempt once and re-drives a refund whose job was lost (#53)', async () => {
    const f = await purchase();
    let releaseCancel!: () => void;
    const toss = provider(f.snapshot);
    const fail5xx = { current: true };
    const service = new RefundService(db, { ...toss, cancelPayment: vi.fn(async (...args: Parameters<typeof toss.cancelPayment>) => {
      if (fail5xx.current) throw new TossPaymentError('FAILED_INTERNAL_SYSTEM_PROCESSING', '내부 시스템 처리 작업이 실패했습니다');
      return toss.cancelPayment(...args);
    }) } as never, finalizer(), { isAvailable: true, send: vi.fn(async () => randomUUID()) } as never);
    const pending = await service.requestRefund(f.reservation.id, f.userId, '5xx');
    expect(pending.refundTimeline?.currentState).toBe('SENT_TO_PG');
    const refund = await refundOf(f.reservation.id);
    expect(refund.status).toBe('sent_to_pg');

    fail5xx.current = false;
    const slowToss = { queryPayment: toss.queryPayment, cancelPayment: vi.fn(async (...args: Parameters<typeof toss.cancelPayment>) => {
      await new Promise<void>((resolve) => { releaseCancel = resolve; });
      return toss.cancelPayment(...args);
    }) };
    const worker = new RefundCancelRetryWorker(db, slowToss as never, finalizer());
    const first = worker.handleJob({ refundId: refund.id, attempt: 1 });
    await vi.waitFor(() => expect(slowToss.cancelPayment).toHaveBeenCalledTimes(1));
    expect(await worker.handleJob({ refundId: refund.id, attempt: 1 })).toEqual({ status: 'stale_job' });
    releaseCancel();
    expect(await first).toEqual({ status: 'completed' });
    expect(slowToss.cancelPayment).toHaveBeenCalledTimes(1);

    // A second refund whose job was never enqueued is found by the stale sweep and completed inline.
    const g = await purchase();
    const gToss = provider(g.snapshot, { fail: () => new TossPaymentError('COMMON_ERROR', '일시적인 오류') });
    await new RefundService(db, gToss as never, finalizer()).requestRefund(g.reservation.id, g.userId, 'lost job');
    const gRefund = await refundOf(g.reservation.id);
    expect(gRefund.status).toBe('sent_to_pg');
    const recovered = new RefundCancelRetryWorker(db, provider(g.snapshot) as never, finalizer());
    expect((await recovered.recoverStaleRefunds(new Date())).found).toBe(0);
    const later = new Date(Date.now() + 60 * 60000);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(later);
    try {
      expect(await recovered.recoverStaleRefunds(later)).toMatchObject({ found: 1, attempted: 1 });
    } finally {
      vi.useRealTimers();
    }
    expect((await refundOf(g.reservation.id)).status).toBe('completed');
  });

  it('lets an admin resume a failed refund whose rights are still revoked (#53)', async () => {
    const f = await purchase();
    const toss = provider(f.snapshot, { fail: () => new TossPaymentError('FAILED_REFUND_PROCESS', '은행 응답 지연') });
    const service = new RefundService(db, toss as never, finalizer());
    await service.requestRefund(f.reservation.id, f.userId, 'stuck');
    // Legacy state produced by the former three-attempt budget.
    await db.update(refunds).set({ status: 'failed', resultCode: 'RETRY_EXHAUSTED', retryCount: 3, failedAt: new Date() })
      .where(eq(refunds.reservationId, f.reservation.id));
    expect((await service.requestRefund(f.reservation.id, f.userId, 'again')).idempotent).toBe(true);
    // The admin preview offers this attempt for recovery with its stored quote instead of blocking it.
    expect(await service.getAdminRefundPreview(f.reservation.id)).toMatchObject({
      canRequestRefund: false,
      adminRecoveryAvailable: true,
      blockedReason: null,
      cancellationQuote: { refundableAmount: 100000 },
    });

    const healthy = provider(f.snapshot);
    let releaseCancel!: () => void;
    const blockingHealthy = { queryPayment: healthy.queryPayment, cancelPayment: vi.fn(async (...args: Parameters<typeof healthy.cancelPayment>) => {
      await new Promise<void>((resolve) => { releaseCancel = resolve; });
      return healthy.cancelPayment(...args);
    }) };
    const admin = new RefundService(db, blockingHealthy as never, finalizer()).requestAdminRefund(f.reservation.id, adminId, '재처리');
    await vi.waitFor(() => expect(blockingHealthy.cancelPayment).toHaveBeenCalledTimes(1));

    // While the admin attempt is in flight, another instance's stale sweep must not run the same refund.
    const reopened = await refundOf(f.reservation.id);
    expect(reopened).toMatchObject({ status: 'sent_to_pg', retryCount: 4 });
    const sweeper = new RefundCancelRetryWorker(db, healthy as never, finalizer());
    expect(await sweeper.recoverStaleRefunds(new Date(Date.now() + 15 * 60000))).toEqual({ found: 0, attempted: 0 });
    // A stray job for the attempt before the admin recovery is rejected as stale.
    expect(await sweeper.handleJob({ refundId: reopened.id, attempt: 4 })).toEqual({ status: 'stale_job' });

    releaseCancel();
    const result = await admin;
    expect(result.refundTimeline?.currentState).toBe('COMPLETED');
    expect(healthy.cancelPayment).toHaveBeenCalledTimes(1);
    expect(blockingHealthy.cancelPayment.mock.calls[0]?.[1]).toBe(toss.cancelPayment.mock.calls[0]?.[1]);
    const [reservation] = await db.select().from(reservations).where(eq(reservations.id, f.reservation.id));
    expect(reservation!.status).toBe('CANCELLED');
  });


  it.each(['policy', 'full'] as const)('holds a rejected escrow partial refund for one operator decision (%s)', async resolution => {
    const f = await purchase({ price: 380000, ticketCount: 1 });
    await db.update(payments).set({ method: 'VIRTUAL_ACCOUNT', providerMetadata: { sealedRefundAccount: 'fixture' } })
      .where(eq(payments.id, f.payment.id));
    Object.assign(f.snapshot, { method: '가상계좌', useEscrow: true });
    let rejected = true;
    const toss = provider(f.snapshot, { fail: () => rejected
      ? new TossPaymentError('NOT_ALLOWED_PARTIAL_REFUND', '부분환불 거절', 403) : null });
    const service = new RefundService(db, toss as never, finalizer());
    const request = () => service.requestRefund(f.reservation.id, f.userId, '예매 취소');
    await Promise.all([request(), request()]);
    const first = await refundOf(f.reservation.id);
    const replay = await request();
    expect(replay).toMatchObject({ idempotent: true, canRequestRefund: false, refundableAmount: 380000,
      refundTimeline: { currentState: 'REQUESTED', operatorReview: { refundableAmount: 380000 },
        requestedAt: first.requestedAt.toISOString() } });
    expect(toss.cancelPayment).toHaveBeenCalledTimes(1);
    expect((await service.getRefundPreview(f.reservation.id, f.userId)).canRequestRefund).toBe(false);
    const booking = new HistoricalSeatCancellationFixture(db, toss as never, {} as never, {} as never,
      {} as never, {} as never, qr, undefined, undefined, finalizer());
    const detail = await booking.getReservationDetail(f.reservation.id, f.userId);
    expect(detail.refundTimeline).toEqual(replay.refundTimeline);
    expect(detail.ticketItems[0]?.status).toBe('ACTIVE');
    expect(detail.cancellationRecovery).toBeNull();
    await expect(service.requestAdminRefund(f.reservation.id, adminId, '기본 재시도')).rejects.toThrow('부분환불');
    expect(toss.cancelPayment).toHaveBeenCalledTimes(1);

    await expect(service.requestAdminRefund(f.reservation.id, adminId, '오래된 확인', {
      confirmedPartialRefundAttemptAt: f.reservation.createdAt.toISOString(),
    })).rejects.toThrow('최근 환불 요청');
    f.snapshot.isPartialCancelable = false;
    await expect(service.requestAdminRefund(f.reservation.id, adminId, '이제 불가능한 부분환불', {
      confirmedPartialRefundAttemptAt: first.requestedAt.toISOString(),
    })).rejects.toThrow('토스에서 현재');
    expect(toss.cancelPayment).toHaveBeenCalledTimes(1);
    f.snapshot.isPartialCancelable = true;
    rejected = false;
    const options = resolution === 'full' ? { fullRefundOverride: true }
      : { confirmedPartialRefundAttemptAt: first.requestedAt.toISOString() };
    const preview = await service.getAdminRefundPreview(f.reservation.id, options);
    const expected = resolution === 'full' ? 382000 : 380000;
    expect(preview.refundableAmount).toBe(expected);
    const result = await service.requestAdminRefund(f.reservation.id, adminId, '운영자 확인', {
      ...options, expectedRefundableAmount: expected, expectedProviderRefundAmountMinor: expected,
    });
    expect(result.refundTimeline?.currentState).toBe('COMPLETED');
    expect(f.snapshot.balanceAmount).toBe(382000 - expected);
    expect(f.snapshot.cancels).toHaveLength(1);
  });

  // Two schedulers see the same disposable database; only the durable consumer can advance a real refund.
  async function runEscrowQueues(refundId: string, toss: ReturnType<typeof provider>) {
    const PgBoss = loadPgBossConstructor();
    const url = 'postgres://postgres:test@' + container.getHost() + ':' + container.getMappedPort(5432) + '/refund_recovery_test';
    const boss = await initializePgBoss({ createBoss: () => new PgBoss(buildPgBossOptions(url, true)), processesJobs: true,
      required: true, maxAttempts: 1 });
    const service = new RefundService(db, toss as never, finalizer(), boss);
    const workers = Array.from({ length: 2 }, () => new EscrowRefundReviewWorker(db,
      new ConfigService({ TOSS_ESCROW_DELIVERY_ENABLED: 'true' }), service, boss));
    try {
      const posts = toss.cancelPayment.mock.calls.length;
      await Promise.all(workers.map(worker => worker.onModuleInit()));
      await vi.waitFor(async () => {
        const jobs = await db.execute(sql`SELECT name FROM pgboss.job WHERE data->>'refundId' = ${refundId}`);
        expect(jobs.rows.map(row => row.name).sort()).toEqual([PG_BOSS_JOB_NAMES.refundCancelRetry, PG_BOSS_JOB_NAMES.escrowRefundReview].sort());
      }, { timeout: 12_000, interval: 100 });
      expect(toss.cancelPayment).toHaveBeenCalledTimes(posts);
      const [pending] = await db.select().from(refunds).where(eq(refunds.id, refundId));
      expect(pending?.status).toBe('requested');
      const retry = new RefundCancelRetryWorker(db, toss as never, finalizer(), boss);
      await Promise.all([1, 2].map(() => retry.handleJob({ refundId, attempt: 1 })));
    } finally {
      await Promise.all(workers.map(worker => worker.onModuleDestroy()));
      await stopPgBossForShutdown(boss);
    }
  }

  it('automatically resumes a rejected escrow partial refund once after verified purchase confirmation', async () => {
    const f = await purchase({ ticketCount: 1, price: 380000 });
    await db.update(payments).set({ method: 'VIRTUAL_ACCOUNT', providerMetadata: { sealedRefundAccount: 'fixture' } })
      .where(eq(payments.id, f.payment.id));
    Object.assign(f.snapshot, { mId: 'test-mid', method: '가상계좌', useEscrow: true, escrowKey: 'escrow-fixture', virtualAccount: { refundStatus: 'NONE' } });
    let denied = true;
    const escrow = { id: 'escrow-fixture', targetId: f.payment.paymentKey, mid: 'test-mid', targetType: 'PAYMENT', status: 'IN_PROGRESS' };
    const toss = { ...provider(f.snapshot, { fail: () => denied ? new TossPaymentError('NOT_ALLOWED_PARTIAL_REFUND', '부분환불 거절', 403) : null }),
      virtualAccountMid: 'test-mid', queryEscrow: vi.fn(async () => ({ ...escrow })) };
    const service = new RefundService(db, toss as never, finalizer());
    await service.requestRefund(f.reservation.id, f.userId, '예매 취소');
    const first = await refundOf(f.reservation.id);
    expect(first.status).toBe('failed');
    expect(toss.cancelPayment).toHaveBeenCalledTimes(1);
    await service.resumeConfirmedEscrowRefund(first.id, () => 5_000);
    expect(toss.cancelPayment).toHaveBeenCalledTimes(1);
    escrow.status = 'CONFIRMED';
    escrow.targetId = 'other-payment';
    await service.resumeConfirmedEscrowRefund(first.id, () => 5_000);
    expect(toss.cancelPayment).toHaveBeenCalledTimes(1);
    escrow.targetId = f.payment.paymentKey;
    denied = false;
    // A used credential or a bank-side refund still pending may not be resubmitted.
    await db.update(ticketItems).set({ admissionState: 'entered' }).where(eq(ticketItems.id, f.items[0]!.id));
    await expect(service.resumeConfirmedEscrowRefund(first.id, () => 5_000)).rejects.toThrow('입장');
    expect(toss.cancelPayment).toHaveBeenCalledTimes(1);
    await db.update(ticketItems).set({ admissionState: 'not_entered' }).where(eq(ticketItems.id, f.items[0]!.id));
    Object.assign(f.snapshot, { virtualAccount: { refundStatus: 'PENDING' } });
    await service.resumeConfirmedEscrowRefund(first.id, () => 5_000);
    expect(toss.cancelPayment).toHaveBeenCalledTimes(1);
    Object.assign(f.snapshot, { virtualAccount: { refundStatus: 'NONE' } });
    await runEscrowQueues(first.id, toss);
    expect((await refundOf(f.reservation.id)).status).toBe('completed');
    expect((await service.getRefundPreview(f.reservation.id, f.userId)).refundTimeline?.requestedAt).toBe(first.requestedAt.toISOString());
    expect(f.snapshot.balanceAmount).toBe(2000);
    expect(f.snapshot.cancels).toHaveLength(1);
    expect(toss.cancelPayment).toHaveBeenCalledTimes(2);
  });

  it('re-drives an independently paid add-on only for its already cancelled ticket after escrow confirmation', async () => {
    const f = await purchase({ ticketCount: 1, showtimeAt: new Date(Date.now() + 4 * 86400000) });
    const id = randomUUID();
    const [addon] = await db.insert(reservations).values({
      userId: f.userId, showtimeId: f.showtime.id, addonTicketItemId: f.items[0]!.id,
      reservationNumber: id.slice(0, 28), tossOrderId: id, status: 'CONFIRMED', totalAmount: 50000, addonAmount: 50000,
      cancelDeadline: f.reservation.cancelDeadline,
    }).returning();
    const [paid] = await db.insert(payments).values({ reservationId: addon!.id, paymentKey: 'pay-' + id, tossOrderId: id,
      amount: 50000, method: 'VIRTUAL_ACCOUNT', paidAt: new Date(), status: 'DONE', providerMetadata: { sealedRefundAccount: 'fixture' },
    }).returning();
    const original = new RefundService(db, provider(f.snapshot) as never, finalizer());
    await original.requestRefund(f.reservation.id, f.userId, '예매 취소');
    const child = await refundOf(addon!.id);
    const snapshot = { paymentKey: paid!.paymentKey, orderId: id, method: '가상계좌', mId: 'test-mid', useEscrow: true,
      escrowKey: 'escrow-' + id, virtualAccount: { refundStatus: 'NONE' }, currency: 'KRW', status: 'DONE',
      totalAmount: 50000, balanceAmount: 50000, isPartialCancelable: false, cancels: [] };
    const toss = { ...provider(snapshot), virtualAccountMid: 'test-mid', queryEscrow: vi.fn(async () => ({
      targetType: 'PAYMENT', mid: 'test-mid', targetId: paid!.paymentKey, id: snapshot.escrowKey, status: 'CONFIRMED',
    })) };
    const retry = new RefundCancelRetryWorker(db, toss as never, finalizer());
    await retry.handleJob({ refundId: child.id, attempt: 1 });
    expect((await refundOf(addon!.id)).status).toBe('failed');
    snapshot.isPartialCancelable = true;
    await runEscrowQueues(child.id, toss);
    expect((await refundOf(addon!.id)).status).toBe('completed');
    expect(snapshot.balanceAmount).toBe(10000);
    expect(toss.cancelPayment).toHaveBeenCalledTimes(1);
  });

  it('routes a frozen escrow refund to review once when the retry worker observes a partial-refund restriction', async () => {
    const f = await purchase({ ticketCount: 1 });
    await db.update(payments).set({ method: 'VIRTUAL_ACCOUNT', providerMetadata: { sealedRefundAccount: 'fixture' } })
      .where(eq(payments.id, f.payment.id));
    Object.assign(f.snapshot, { useEscrow: true, isPartialCancelable: false });
    const toss = provider(f.snapshot);
    toss.queryPayment.mockResolvedValueOnce(structuredClone(f.snapshot)).mockRejectedValueOnce(new Error('provider unavailable'));
    const service = new RefundService(db, toss as never, finalizer());
    await service.requestRefund(f.reservation.id, f.userId, '취소 요청');
    const pending = await refundOf(f.reservation.id);
    expect(pending.status).toBe('sent_to_pg');
    const worker = new RefundCancelRetryWorker(db, toss as never, finalizer());
    await worker.handleJob({ refundId: pending.id, attempt: pending.retryCount + 1 });
    const replay = await service.requestRefund(f.reservation.id, f.userId, '다시 요청');
    expect(replay.refundTimeline?.operatorReview?.refundableAmount).toBe(50000);
    expect(await worker.handleJob({ refundId: pending.id, attempt: pending.retryCount + 2 })).toEqual({ status: 'already_terminal' });
    expect(toss.cancelPayment).not.toHaveBeenCalled();
  });

  it('uses the earliest recorded virtual-account rejection for legacy buyers and verified operator retries', async () => {
    const f = await purchase({ price: 380000, ticketCount: 1 });
    await db.update(payments).set({ method: 'VIRTUAL_ACCOUNT', providerMetadata: { sealedRefundAccount: 'fixture' } })
      .where(eq(payments.id, f.payment.id));
    Object.assign(f.snapshot, { useEscrow: true, isPartialCancelable: false });
    const toss = provider(f.snapshot);
    const service = new RefundService(db, toss as never, finalizer());
    await service.requestRefund(f.reservation.id, f.userId, '예매 취소');
    const current = await refundOf(f.reservation.id);
    const metadata = current.providerMetadata as Record<string, unknown>;
    expect(current.resultCode).toBe('NOT_PARTIAL_CANCELABLE');
    expect(toss.cancelPayment).not.toHaveBeenCalled();

    // Historical rows have no review marker. A later retry can have a different fee tier.
    const originalAt = new Date(current.requestedAt.getTime() - 86400000).toISOString();
    const original = { requestedAt: originalAt, rightsRestoredAt: originalAt, resultCode: 'NOT_ALLOWED_PARTIAL_REFUND',
      cancelRequest: metadata.cancelRequest, cancellationQuote: metadata.cancellationQuote };
    await db.update(refunds).set({ resultCode: 'NOT_ALLOWED_PARTIAL_REFUND', providerMetadata: {
      ...metadata, manualReviewRequired: undefined, previousAttempts: [original],
    } }).where(eq(refunds.id, current.id));
    // A fresh quote under today's show-date tier would retain an additional 30%.
    await db.update(showtimes).set({ dateTime: new Date(Date.now() + 86400000) }).where(eq(showtimes.id, f.showtime.id));
    const sameReceipt = await service.requestRefund(f.reservation.id, f.userId, '다시 요청');
    expect(sameReceipt).toMatchObject({ canRequestRefund: false, refundableAmount: 380000, refundTimeline: { requestedAt: originalAt } });
    expect(toss.cancelPayment).not.toHaveBeenCalled();
    f.snapshot.isPartialCancelable = true;
    const settled = await service.requestAdminRefund(f.reservation.id, adminId, '토스 확인', {
      confirmedPartialRefundAttemptAt: current.requestedAt.toISOString(), expectedRefundableAmount: 380000,
    });
    expect(settled.refundTimeline?.currentState).toBe('COMPLETED');
    expect(f.snapshot.balanceAmount).toBe(2000);
  });

  it('reports a PG-rejected admin refund to the admin as rights restored (u03 x u14 contract)', async () => {
    const f = await purchase();
    // A definite provider rejection that left the balance untouched: RefundService restores the rights.
    const toss = provider(f.snapshot, {
      fail: () => new TossPaymentError('NOT_CANCELABLE_PAYMENT', '취소할 수 없는 결제입니다', 400),
    });
    const audit = { write: vi.fn().mockResolvedValue(undefined) };
    const adminBooking = new AdminBookingService(
      db,
      { broadcastSeatUpdate: vi.fn() } as never,
      new RefundService(db, toss as never, finalizer()),
      audit as never,
    );

    const result = await adminBooking.refundBooking(f.reservation.id, adminId, 'PG 거절');

    // u14 reads rights_restored from RefundService's FAILED + canRequestRefund response.
    expect(result).toMatchObject({ outcome: 'rights_restored', currentState: 'FAILED' });
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({
      action: 'refund.admin_refund',
      status: 'failed',
      after: { refund: expect.objectContaining({ outcome: 'rights_restored' }) },
    }));
    const [reservation] = await db.select().from(reservations).where(eq(reservations.id, f.reservation.id));
    expect(reservation!.status).toBe('CONFIRMED');
    const items = await db.select().from(ticketItems).where(eq(ticketItems.reservationId, f.reservation.id));
    expect(items.every((item) => item.status === 'active')).toBe(true);
    expect(f.snapshot.balanceAmount).toBe(f.payment.amount);
  });

  it('refuses a refund before revoking anything when the provider balance disagrees with the ledger (#80)', async () => {
    const f = await purchase();
    f.snapshot.balanceAmount -= 52000; // refunded out of band, never recorded locally
    const toss = provider(f.snapshot);

    await expect(new RefundService(db, toss as never, finalizer()).requestAdminRefund(f.reservation.id, adminId, '잔액 불일치'))
      .rejects.toThrow('결제사 환불 잔액이 예매 기록과 다릅니다');

    expect(await db.select().from(refunds).where(eq(refunds.reservationId, f.reservation.id))).toHaveLength(0);
    const items = await db.select().from(ticketItems).where(eq(ticketItems.reservationId, f.reservation.id));
    expect(items.every((item) => item.status === 'active')).toBe(true);
    const credentials = await db.select().from(tickets).where(eq(tickets.reservationId, f.reservation.id));
    expect(credentials.every((ticket) => ticket.status === 'active')).toBe(true);
    expect(toss.cancelPayment).not.toHaveBeenCalled();
  });

  it('refuses an admin refund with 503 and revokes nothing while the PG payment cannot be queried (#80, fail closed)', async () => {
    const f = await purchase();
    const toss = provider(f.snapshot);
    toss.queryPayment.mockRejectedValue(new Error('fetch failed'));
    const service = new RefundService(db, toss as never, finalizer());

    const preview = await service.getAdminRefundPreview(f.reservation.id);
    expect(preview).toMatchObject({ canRequestRefund: false, providerCheckUnavailable: true,
      blockedReason: '결제사 결제 상태를 확인하지 못했습니다. 잠시 후 미리보기를 다시 조회해주세요.' });

    const audit = { write: vi.fn().mockResolvedValue(undefined) };
    const adminBooking = new AdminBookingService(db, { broadcastSeatUpdate: vi.fn() } as never, service, audit as never);
    const request = adminBooking.refundBooking(f.reservation.id, adminId, 'PG 장애 중 환불', {
      expectedRefundableAmount: preview.cancellationQuote!.refundableAmount,
    });
    await expect(request).rejects.toMatchObject({ status: 503 });
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({ action: 'refund.admin_refund', status: 'failed' }));

    expect(toss.cancelPayment).not.toHaveBeenCalled();
    expect(await db.select().from(refunds).where(eq(refunds.reservationId, f.reservation.id))).toHaveLength(0);
    const items = await db.select().from(ticketItems).where(eq(ticketItems.reservationId, f.reservation.id));
    expect(items.every((item) => item.status === 'active')).toBe(true);
    const credentials = await db.select().from(tickets).where(eq(tickets.reservationId, f.reservation.id));
    expect(credentials.length).toBeGreaterThan(0);
    expect(credentials.every((ticket) => ticket.status === 'active')).toBe(true);

    // Once the PG answers again the same refund goes through.
    toss.queryPayment.mockImplementation(async () => structuredClone(f.snapshot));
    const result = await adminBooking.refundBooking(f.reservation.id, adminId, 'PG 복구 후 환불', {
      expectedRefundableAmount: preview.cancellationQuote!.refundableAmount,
    });
    expect(result.outcome).toBe('completed');
  });

  it('cancels a 0 KRW tier locally for both full and single-seat cancellation (#82)', async () => {
    const full = await purchase({ price: 0 });
    const toss = provider(full.snapshot);
    const result = await new RefundService(db, toss as never, finalizer()).requestRefund(full.reservation.id, full.userId, '초대권 취소');
    expect(result.refundTimeline?.currentState).toBe('COMPLETED');
    expect(toss.cancelPayment).not.toHaveBeenCalled();
    expect(await refundOf(full.reservation.id)).toMatchObject({ status: 'completed', resultCode: 'NO_PROVIDER_REFUND' });
    const [payment] = await db.select().from(payments).where(eq(payments.id, full.payment.id));
    expect(payment!.status).toBe('DONE');
    const [reservation] = await db.select().from(reservations).where(eq(reservations.id, full.reservation.id));
    expect(reservation!.status).toBe('CANCELLED');

    const single = await purchase({ price: 0 });
    const singleToss = provider(single.snapshot);
    const gateway = { broadcastSeatUpdate: vi.fn() };
    const buyer = new HistoricalSeatCancellationFixture(db, singleToss as never, {} as never, gateway as never, {} as never, {} as never,
      qr, undefined, undefined, finalizer());
    const preview = await buyer.getTicketItemCancellationPreview(single.reservation.id, single.items[0]!.id, single.userId);
    expect(preview).toMatchObject({ refundableAmount: 0, canRequestRefund: true, providerRefund: { amountMinor: 0 } });
    await buyer.cancelTicketItem(single.reservation.id, single.items[0]!.id, single.userId, '한 좌석 취소');
    const [cancelled] = await db.select().from(ticketItems).where(eq(ticketItems.id, single.items[0]!.id));
    expect(cancelled).toMatchObject({ status: 'cancelled', refundableAmount: 0, cancellationCommand: null });
    expect((await seat(single.showtime.id, '1F:A-1')).status).toBe('available');
    expect(gateway.broadcastSeatUpdate).toHaveBeenCalledWith(single.showtime.id, '1F:A-1', 'available');
    expect(singleToss.cancelPayment).not.toHaveBeenCalled();
    expect(singleToss.queryPayment).not.toHaveBeenCalled();
  });

  it.each([
    ['existing checkout with capped fee', undefined, 3000],
    ['new checkout with fixed fee', true, 4000],
  ] as const)('uses the stored policy for full and seat cancellation: %s', async (_case, fixedCancellationFee, fee) => {
    const bookedAt = new Date(Date.now() - 8 * 86400000);
    const f = await purchase({ price: 30000, bookedAt, fixedCancellationFee });
    const toss = provider(f.snapshot);
    const refund = new RefundService(db, toss as never, finalizer());
    const buyer = new HistoricalSeatCancellationFixture(db, toss as never, {} as never, { broadcastSeatUpdate: vi.fn() } as never,
      {} as never, {} as never, qr, undefined, undefined, finalizer());
    const preview = await refund.getRefundPreview(f.reservation.id, f.userId);
    expect(preview.cancellationQuote).toMatchObject({
      cancellationFeeTotal: 2 * fee,
      serviceFeeRefundTotal: 0,
      refundableAmount: 2 * (30000 - fee),
      policyCodes: ['BOOKING_DAY_8_TO_SHOW_DAY_10'],
    });
    const partial = await buyer.getTicketItemCancellationPreview(f.reservation.id, f.items[0]!.id, f.userId);
    expect(await buyer.getMyReservations(f.userId)).toEqual([
      expect.objectContaining({ id: f.reservation.id, status: 'CONFIRMED', isPartiallyCancelled: false }),
    ]);
    expect(partial).toMatchObject({ refundableAmount: 30000 - fee, providerRefund: { amountMinor: 30000 - fee } });
    const cancellation = {
      expectedRefundableAmount: 30000 - fee,
      expectedProviderRefundAmountMinor: 30000 - fee,
    };
    await buyer.cancelTicketItem(f.reservation.id, f.items[0]!.id, f.userId, '한 좌석 취소', cancellation);
    expect(await buyer.getMyReservations(f.userId)).toEqual([
      expect.objectContaining({ id: f.reservation.id, status: 'CONFIRMED', isPartiallyCancelled: true }),
    ]);
    expect(toss.cancelPayment.mock.calls[0]?.[2].cancelAmount).toBe(30000 - fee);
    const remaining = await refund.getRefundPreview(f.reservation.id, f.userId);
    expect(remaining).toMatchObject({ refundableAmount: 30000 - fee, providerRefund: { amountMinor: 30000 - fee } });
    await refund.requestRefund(f.reservation.id, f.userId, '나머지 좌석 취소', cancellation);
    expect(await buyer.getMyReservations(f.userId)).toEqual([
      expect.objectContaining({ id: f.reservation.id, status: 'CANCELLED', isPartiallyCancelled: false }),
    ]);
    expect(toss.cancelPayment.mock.calls[1]?.[2].cancelAmount).toBe(30000 - fee);
    expect(f.snapshot.balanceAmount).toBe(2 * (fee + 2000));
  });

  it('retains only the ticket amount when a new fixed fee would exceed it', async () => {
    const f = await purchase({ price: 3000, bookedAt: new Date(Date.now() - 8 * 86400000), fixedCancellationFee: true });
    const toss = provider(f.snapshot);
    const buyer = new HistoricalSeatCancellationFixture(db, toss as never, {} as never, { broadcastSeatUpdate: vi.fn() } as never,
      {} as never, {} as never, qr, undefined, undefined, finalizer());
    const preview = await buyer.getTicketItemCancellationPreview(f.reservation.id, f.items[0]!.id, f.userId);
    expect(preview).toMatchObject({ refundableAmount: 0, cancellationQuote: { cancellationFeeTotal: 3000 } });
    await buyer.cancelTicketItem(f.reservation.id, f.items[0]!.id, f.userId, '저가 티켓 취소');
    expect(toss.cancelPayment).not.toHaveBeenCalled();
    const [cancelled] = await db.select().from(ticketItems).where(eq(ticketItems.id, f.items[0]!.id));
    expect(cancelled).toMatchObject({ status: 'cancelled', cancellationFee: 3000, refundableAmount: 0 });
    expect(f.snapshot.balanceAmount).toBe(10000);
  });

  it('allows only the admin full refund override after the cancellation window, on the show day (#23)', async () => {
    const showtimeAt = new Date(Date.now() + 3 * 3600000);
    const f = await purchase({ showtimeAt, cancelDeadline: new Date(Date.now() - 3600000) });
    const toss = provider(f.snapshot);
    const service = new RefundService(db, toss as never, finalizer());

    await expect(service.requestRefund(f.reservation.id, f.userId, 'late')).rejects.toThrow('취소 마감시간이 지났습니다');
    await expect(service.requestAdminRefund(f.reservation.id, adminId, 'default', {}))
      .rejects.toThrow('전액 환불(override)');
    const result = await service.requestAdminRefund(f.reservation.id, adminId, '공연 취소', { fullRefundOverride: true });

    expect(result.refundTimeline?.currentState).toBe('COMPLETED');
    expect(toss.cancelPayment).toHaveBeenCalledWith(f.payment.paymentKey, expect.any(String), expect.not.objectContaining({ cancelAmount: expect.anything() }));
    expect(f.snapshot.balanceAmount).toBe(0);
  });

  it('restores rights past the idempotency window and refunds only after the admin reviews the new quote (#53)', async () => {
    const f = await purchase();
    const toss = provider(f.snapshot, { fail: () => new TossPaymentError('FAILED_REFUND_PROCESS', '은행 응답 지연') });
    const service = new RefundService(db, toss as never, finalizer());
    await service.requestRefund(f.reservation.id, f.userId, 'stuck');
    await db.update(refunds).set({ status: 'failed', resultCode: 'RETRY_EXHAUSTED', retryCount: 3, failedAt: new Date() })
      .where(eq(refunds.reservationId, f.reservation.id));
    const storedQuote = (await refundOf(f.reservation.id)).providerMetadata as { cancellationQuote: { refundableAmount: number } };
    expect(storedQuote.cancellationQuote.refundableAmount).toBe(100000);

    // 16 days later: the frozen command can no longer be resent and the fee schedule has moved on.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.now() + 16 * 86400000));
    try {
      const healthy = provider(f.snapshot);
      const admin = new RefundService(db, healthy as never, finalizer());

      await expect(admin.requestAdminRefund(f.reservation.id, adminId, '재처리'))
        .rejects.toThrow('환불 미리보기를 다시 확인한 뒤 환불을 요청해주세요');
      expect(healthy.cancelPayment).not.toHaveBeenCalled();
      const restored = await refundOf(f.reservation.id);
      expect(restored).toMatchObject({ status: 'failed', resultCode: 'REFUND_RETRY_WINDOW_EXPIRED' });
      expect((restored.providerMetadata as Record<string, unknown>).rightsRestoredAt).toEqual(expect.any(String));
      const items = await db.select().from(ticketItems).where(eq(ticketItems.reservationId, f.reservation.id));
      expect(items.every((item) => item.status === 'active')).toBe(true);
      const credentials = await db.select().from(tickets).where(eq(tickets.reservationId, f.reservation.id));
      expect(credentials.every((ticket) => ticket.status === 'active')).toBe(true);

      // The refreshed preview shows the fee now due (booking day 8+): 2 x (50,000 - 4,000).
      const preview = await admin.getAdminRefundPreview(f.reservation.id);
      expect(preview).toMatchObject({ canRequestRefund: true, cancellationQuote: { refundableAmount: 92000 } });
      const result = await admin.requestAdminRefund(f.reservation.id, adminId, '재처리', { expectedRefundableAmount: 92000 });
      expect(result.refundTimeline?.currentState).toBe('COMPLETED');
      expect(healthy.cancelPayment).toHaveBeenCalledTimes(1);
      expect(healthy.cancelPayment.mock.calls[0]?.[2]).toMatchObject({ cancelAmount: 92000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the payment approval day for a single-seat cancellation across midnight (#83)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-01T15:10:00.000Z')); // 2026-07-02 00:10 KST
    try {
      const f = await purchase({
        bookedAt: new Date('2026-07-01T14:57:00.000Z'), // seat selected 2026-07-01 23:57 KST
        paidAt: new Date('2026-07-01T15:03:00.000Z'), // approved 2026-07-02 00:03 KST
        showtimeAt: new Date('2026-08-01T10:00:00.000Z'),
      });
      const toss = provider(f.snapshot);
      const buyer = new HistoricalSeatCancellationFixture(db, toss as never, {} as never, { broadcastSeatUpdate: vi.fn() } as never,
        {} as never, {} as never, qr, undefined, undefined, finalizer());

      const preview = await buyer.getTicketItemCancellationPreview(f.reservation.id, f.items[0]!.id, f.userId);
      expect(preview).toMatchObject({ refundableAmount: 52000, cancellationQuote: { policyCodes: ['SAME_DAY_BEFORE_MIDNIGHT'] } });

      await buyer.cancelTicketItem(f.reservation.id, f.items[0]!.id, f.userId, '당일 취소');
      const [cancelled] = await db.select().from(ticketItems).where(eq(ticketItems.id, f.items[0]!.id));
      expect(cancelled).toMatchObject({ status: 'cancelled', cancellationFee: 0, serviceFeeRefund: 2000, refundableAmount: 52000 });
      expect(toss.cancelPayment).toHaveBeenCalledWith(f.payment.paymentKey, expect.any(String),
        expect.objectContaining({ cancelAmount: 52000 }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('backs off a stale refund the sweep cannot move so it does not starve the others (#53)', async () => {
    const f = await purchase();
    await new RefundService(db, provider(f.snapshot, { fail: () => new TossPaymentError('COMMON_ERROR', '일시적인 오류') }) as never,
      finalizer()).requestRefund(f.reservation.id, f.userId, 'poison');
    const refund = await refundOf(f.reservation.id);
    expect(refund.status).toBe('sent_to_pg');
    const worker = new RefundCancelRetryWorker(db, provider(f.snapshot) as never, finalizer());
    const handleSpy = vi.spyOn(worker, 'handleJob').mockRejectedValue(new Error('poison row'));
    const runsFor = () => handleSpy.mock.calls.filter(([payload]) => payload.refundId === refund.id).length;

    const firstSweepAt = new Date(Date.now() + 15 * 60000);
    await worker.recoverStaleRefunds(firstSweepAt);
    expect(runsFor()).toBe(1);
    await worker.recoverStaleRefunds(firstSweepAt);
    expect(runsFor()).toBe(1);
    const deferred = await refundOf(f.reservation.id);
    expect((deferred.providerMetadata as { refundCancelRetry: { nextAttemptAt: string } }).refundCancelRetry.nextAttemptAt)
      .toBe(new Date(firstSweepAt.getTime() + 30 * 60000).toISOString());

    await worker.recoverStaleRefunds(new Date(firstSweepAt.getTime() + 41 * 60000));
    expect(runsFor()).toBe(2);

    // Leave no non-terminal refund behind for other cases.
    handleSpy.mockRestore();
    await db.update(refunds).set({ status: 'failed' }).where(eq(refunds.id, refund.id));
  });
});

import { randomUUID, randomBytes } from 'node:crypto';
import { issueVirtualAccountMetadata, openRefundAccount } from '../src/modules/payment/virtual-account.js';
import { buildFullPaymentCancelRequest, buildTicketItemPaymentCancelRequest } from '../src/modules/payment/payment-cancel-policy.js';
import { PendingPaymentExpirationWorker } from '../src/modules/jobs/pending-payment-expiration.worker.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { StartedTestContainer } from 'testcontainers';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { QrTicketService } from '../src/modules/ticket/qr-ticket.service.js';
import { ReservationService } from '../src/modules/reservation/reservation.service.js';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { CHECKOUT_CONFIGURABLE_PAYMENT_METHODS, type PaymentMethod } from '@grabit/shared';
import type { DrizzleDB } from '../src/database/drizzle.provider.js';
import * as schema from '../src/database/schema/index.js';
import { TossPaymentError, type TossPaymentResponse } from '../src/modules/payment/toss-payments.client.js';
import {
  buildPgBossOptions,
  loadPgBossConstructor,
  markBossAvailable,
  type PgBossContract,
} from '../src/modules/jobs/pgboss.provider.js';
import { PaymentService } from '../src/modules/payment/payment.service.js';
import { AdminBookingService } from '../src/modules/admin/admin-booking.service.js';
import { WalletRecoveryService } from '../src/modules/payment/wallet-recovery.service.js';
import { PaymentWebhookController } from '../src/modules/payment/payment-webhook.controller.js';
import { PaymentConfirmReconcileWorker } from '../src/modules/reservation/payment-confirm-reconcile.worker.js';
import {
  PAYMENT_CONFIRM_RECONCILE_JOB,
  ReservationFinalizationService,
  type PaymentConfirmReconcileJobPayload,
} from '../src/modules/reservation/reservation-finalization.service.js';
import { startPostgresContainer } from './helpers/postgres-container.js';
import { createPostgresPoolCleanup } from './helpers/postgres-pool-cleanup.js';

const {
  users, venues, performances, showtimes, reservations, reservationSeats, payments, ticketItems,
  reservationPaymentFailureDiagnostics,
} = schema;

// Audit #1, #2, #17, #18, #73: the confirm core against real PostgreSQL. Never reads
// DATABASE_URL; every test uses the disposable container created below.
describe('Payment confirm core — PostgreSQL', () => {
  let container: StartedTestContainer;
  let pool: Pool;
  let closePool: (() => Promise<void>) | undefined;
  let db: DrizzleDB;
  let observedQueries: string[] | undefined;
  let boss: (PgBossContract & { start(): Promise<void>; stop(options?: Record<string, unknown>): Promise<void> }) | undefined;

  beforeAll(async () => {
    const postgres = await startPostgresContainer({ database: 'confirm_core_test' });
    container = postgres.container;
    pool = new Pool({ host: postgres.host, port: postgres.port,
      user: 'postgres', password: 'test', database: 'confirm_core_test', max: 4 });
    closePool = createPostgresPoolCleanup(pool);
    db = drizzle(pool, { schema, logger: { logQuery: (query) => { observedQueries?.push(query); } } });
    await migrate(db, { migrationsFolder: 'src/database/migrations' });
  }, 120000);

  afterAll(async () => {
    await boss?.stop({ graceful: false });
    await closePool?.();
    await container?.stop();
  });

  /** A real pg-boss on the disposable database (never DATABASE_URL). */
  async function startBoss() {
    const PgBoss = loadPgBossConstructor();
    // The production option shape (bounded pool, application name), not the
    // pg-boss default pool of 10 (D8).
    const instance = new PgBoss(buildPgBossOptions(
      `postgres://postgres:test@${container.getHost()}:${container.getMappedPort(5432)}/confirm_core_test`,
      true,
      { max: 2, applicationName: 'grabit-it-confirm-core-pgboss' },
    ));
    instance.on?.('error', () => {});
    await instance.start();
    boss = markBossAvailable(instance, true) as typeof boss;
    return boss!;
  }

  const PAYPAL_CHECKOUT = { method: 'FOREIGN_EASY_PAY', provider: 'PAYPAL', currency: 'USD' } as const;

  function paypalPayment(paymentKey: string, orderId: string, overrides: Record<string, unknown> = {}) {
    return { paymentKey, orderId, status: 'DONE', currency: 'USD', method: '해외간편결제', totalAmount: 35.36,
      easyPay: { provider: 'PAYPAL' }, approvedAt: new Date().toISOString(), ...overrides };
  }

  function reconcilePayload(orderId: string, paymentKey: string): PaymentConfirmReconcileJobPayload {
    return {
      orderId,
      paymentKey,
      expectation: { route: 'PAYPAL', currency: 'USD', amountMinor: 3536 },
      providerCharge: { currency: 'USD', amountMinor: 3536, amountDecimal: '35.36', rate: '0.00068',
        quotedAt: new Date().toISOString() },
      reason: 'provider_confirm_unresolved',
      attempt: 1,
    };
  }

  async function endClientWindows(reservationId: string) {
    const ended = new Date(Date.now() - 5 * 60_000);
    await db.update(reservations).set({ admissionActiveUntilAt: ended, paymentDeadlineAt: ended })
      .where(eq(reservations.id, reservationId));
  }

  async function pendingOrder(options: {
    showtimeAt: Date;
    checkoutPaymentMethod?: PaymentMethod;
    providerChargeAmountMinor?: number;
    admissionActiveUntilAt?: Date;
    /** The performance policy; every checkout method unless a case narrows it. */
    allowedPaymentMethods?: string[];
  }) {
    const id = randomUUID();
    const [user] = await db.insert(users).values({ email: `${id}@example.test`, name: 'Fixture',
      phone: '+821000000000', gender: 'unspecified', birthDate: '1990-01-01',
      isPhoneVerified: true, isEmailVerified: true }).returning();
    const [venue] = await db.insert(venues).values({ name: `Fixture-${id}` }).returning();
    const [performance] = await db.insert(performances).values({ title: 'Fixture', genre: 'artist_celebrity',
      venueId: venue!.id, ageRating: '전체관람가', status: 'selling', publishState: 'published',
      startDate: new Date('2026-01-01'), endDate: new Date('2099-01-02') }).returning();
    await db.insert(schema.bookingPolicies).values({ performanceId: performance!.id, maxTicketsPerUser: 4,
      allowedPaymentMethods: options.allowedPaymentMethods ?? [...CHECKOUT_CONFIGURABLE_PAYMENT_METHODS] });
    const [showtime] = await db.insert(showtimes).values({ performanceId: performance!.id,
      dateTime: options.showtimeAt }).returning();
    const [reservation] = await db.insert(reservations).values({ userId: user!.id, showtimeId: showtime!.id,
      reservationNumber: id.slice(0, 28), tossOrderId: `GRP-${id}`, status: 'PENDING_PAYMENT',
      totalAmount: 52000, cancelDeadline: new Date('2098-12-31'),
      paymentDeadlineAt: new Date(Date.now() + 600000),
      admissionActiveUntilAt: options.admissionActiveUntilAt ?? new Date(Date.now() + 600000),
      checkoutPaymentMethod: options.checkoutPaymentMethod ?? { method: 'CARD', provider: 'CARD', currency: 'KRW' },
      checkoutStartedAt: new Date(),
      ...(options.providerChargeAmountMinor
        ? {
            providerChargeCurrency: 'USD',
            providerChargeAmountMinor: options.providerChargeAmountMinor,
            providerChargeRate: '0.00068',
            providerChargeQuotedAt: new Date(),
          }
        : {}),
    }).returning();
    await db.insert(reservationSeats).values({ reservationId: reservation!.id, seatId: '1F:A-1',
      tierName: 'VIP', price: 50000, row: 'A', number: '1' });
    return { userId: user!.id, reservation: reservation! };
  }

  function finalization(toss: Record<string, unknown>, pgBoss?: PgBossContract, qr?: QrTicketService) {
    const bookingService = {
      acquirePaymentConfirmLock: vi.fn().mockResolvedValue(true),
      refreshPaymentConfirmLock: vi.fn().mockResolvedValue(true),
      releasePaymentConfirmLock: vi.fn().mockResolvedValue(undefined),
      // Provider Handoff release guard (audit #9), recorded under the confirm lease.
      markPaymentConfirmAttempted: vi.fn().mockResolvedValue(undefined),
      extendOwnedSeatLocks: vi.fn().mockResolvedValue(undefined),
      assertOwnedSeatLocks: vi.fn().mockResolvedValue(undefined),
      consumeOwnedSeatLocks: vi.fn().mockResolvedValue({ consumedSeatIds: [] }),
    };
    const quoteService = {
      parseProviderDecimalToMinor: (value: string) => Math.round(Number(value) * 100),
    };
    return new ReservationFinalizationService(db, toss as never, bookingService as never,
      { broadcastSeatUpdate: vi.fn() } as never, qr, quoteService as never, pgBoss);
  }

  afterEach(() => vi.useRealTimers());

  it('allows rebooking after a local deadline expires before the wallet opens', async () => {
    const { reservation, userId } = await pendingOrder({ showtimeAt: new Date('2099-01-01'),
      checkoutPaymentMethod: { method: 'FOREIGN_EASY_PAY', provider: 'ALIPAY_PLUS', currency: 'USD' } });
    await endClientWindows(reservation.id);
    await db.update(reservations).set({ checkoutStartedAt: null }).where(eq(reservations.id, reservation.id));
    await new PendingPaymentExpirationWorker(db, {} as never).sweepExpiredPendingPayments();

    const service = new PaymentService(db);
    await expect(service.endUnconfirmedCheckout({ orderId: reservation.tossOrderId!, userId, keepSelection: true }))
      .resolves.toMatchObject({ ended: true, canKeepSelection: false });
    const [ended] = await db.select().from(reservations).where(eq(reservations.id, reservation.id));
    expect(ended).toMatchObject({ status: 'FAILED', checkoutStartedAt: null, walletRetryAt: expect.any(Date) });
    expect(await db.select().from(payments).where(eq(payments.reservationId, reservation.id))).toHaveLength(0);
  });

  it('keeps the wallet order open if a charge report arrives during the final provider lookup', async () => {
    const { reservation, userId } = await pendingOrder({ showtimeAt: new Date('2099-01-01'),
      checkoutPaymentMethod: { method: 'FOREIGN_EASY_PAY', provider: 'ALIPAY_PLUS', currency: 'USD' } });
    const old = new Date(Date.now() - 40 * 60_000);
    await db.update(reservations).set({ createdAt: old, checkoutStartedAt: old, paymentDeadlineAt: old,
      walletMissingSince: old }).where(eq(reservations.id, reservation.id));
    let started!: () => void, finish!: () => void;
    const checking = new Promise<void>(resolve => { started = resolve; });
    const release = new Promise<void>(resolve => { finish = resolve; });
    const toss = { queryPaymentByOrderId: async () => { started(); await release; throw new TossPaymentError('NOT_FOUND_PAYMENT', 'missing', 404); },
      queryTransactions: async () => [] };
    const locks = { acquirePaymentConfirmLock: async () => true, refreshPaymentConfirmLock: async () => true,
      releasePaymentConfirmLock: async () => {} };
    const service = new PaymentService(db, undefined, undefined, toss as never, undefined, undefined, locks as never);
    const wallet = new WalletRecoveryService(db, service, {} as never);
    const closing = service.closeMissingWallet({ orderId: reservation.tossOrderId!, userId });
    await checking;
    try { await wallet.openCase(reservation.tossOrderId!, userId, 'charge_report'); } finally { finish(); }
    await expect(closing).rejects.toBeInstanceOf(ConflictException);
    const [r] = await db.select().from(reservations).where(eq(reservations.id, reservation.id));
    expect(r).toMatchObject({ status: 'PENDING_PAYMENT', walletChargeReportedAt: expect.any(Date), walletRetryAt: null });
    await db.delete(reservations).where(eq(reservations.id, reservation.id));
  });

  it('checks a missing-key wallet offline, coalesces operator cases and only releases retry after a verified expiry', async () => {
    const { reservation, userId } = await pendingOrder({ showtimeAt: new Date('2099-01-01'),
      checkoutPaymentMethod: { method: 'FOREIGN_EASY_PAY', provider: 'ALIPAY_PLUS', currency: 'USD' },
      providerChargeAmountMinor: 3536 });
    const id = reservation.id, orderId = reservation.tossOrderId!, paymentKey = randomUUID();
    const started = new Date(Date.now() - 45 * 60_000);
    await db.update(reservations).set({ checkoutStartedAt: started, createdAt: started }).where(eq(reservations.id, id));
    const toss = { queryPaymentByOrderId: vi.fn().mockRejectedValue(new Error('NOT_FOUND_MERCHANT')),
      queryTransactions: vi.fn().mockResolvedValue([]), queryPayment: vi.fn() };
    const lock = { acquirePaymentConfirmLock: async () => true, refreshPaymentConfirmLock: async () => true,
      releasePaymentConfirmLock: async () => {} };
    const service = new PaymentService(db, undefined, undefined, toss as never, undefined, undefined, lock as never);
    const mail = { sendWalletUpdate: vi.fn().mockResolvedValue({ success: true }) };
    const review = new WalletRecoveryService(db, service, mail as never);
    const read = async () => (await db.select().from(reservations).where(eq(reservations.id, id)))[0]!;
    await Promise.all([review.sweep(), review.sweep()]);
    expect(toss.queryTransactions).toHaveBeenCalledTimes(1);
    const pending = await read();
    expect(pending).toMatchObject({ status: 'PENDING_PAYMENT', walletChargeReportedAt: null });
    expect(pending.walletCheckedAt).toBeNull(); // An empty ledger did not resolve the MID lookup failure.
    expect(pending.walletSupportThreadId).toBeTruthy();
    await expect(service.endUnconfirmedCheckout({ orderId, userId, keepSelection: false })).rejects.toThrow();
    await expect(review.openCase(orderId, randomUUID(), 'charge_report')).rejects.toMatchObject({ status: 404 });
    await Promise.all([review.openCase(orderId, userId, 'charge_report'), review.openCase(orderId, userId, 'charge_report')]);
    const threads = await db.select().from(schema.supportThreads).where(eq(schema.supportThreads.reservationId, id));
    expect(threads).toHaveLength(1);
    expect(threads[0]).toMatchObject({ priority: 'urgent', messageCount: 2 });
    expect(threads[0]?.summary).toContain('USD 35.36');
    const buyer = new ReservationService(db, toss as never, {} as never, {} as never, {} as never, {} as never);
    expect(await buyer.getReservationDetail(id, userId)).toMatchObject({
      walletState: 'checking', walletReview: { supportOpened: true, chargeReported: true },
    });
    expect((await buyer.getMyReservations(userId))[0]?.walletState).toBe('checking');
    const answer = { orderId, paymentKey, currency: 'USD', totalAmount: 35.36, status: 'EXPIRED',
      method: '해외간편결제', easyPay: { provider: 'ALIPAY' } };
    toss.queryPaymentByOrderId.mockResolvedValue(answer);
    toss.queryPayment.mockResolvedValue(answer);
    await db.update(reservations).set({ walletNextCheckAt: started }).where(eq(reservations.id, id));
    await review.sweep();
    expect(await read()).toMatchObject({ status: 'FAILED' });
    await Promise.all([review.sweep(), review.sweep()]);
    expect(mail.sendWalletUpdate.mock.calls.map(call => call[3])).toEqual([
      `wallet-${id}-review_opened`, `wallet-${id}-expired`,
    ]);
    expect(await read()).toMatchObject({ walletNotifiedState: 'expired' });
    expect(await service.endUnconfirmedCheckout({ orderId, userId, keepSelection: false })).toMatchObject({ ended: true });
    expect((await read()).walletRetryAt).toBeInstanceOf(Date);
    const newOrder = await db.insert(reservations).values({ userId, showtimeId: reservation.showtimeId,
      reservationNumber: randomUUID().slice(0, 28), status: 'CONFIRMED', totalAmount: 52000,
      cancelDeadline: reservation.cancelDeadline }).returning({ id: reservations.id });
    const admin = new AdminBookingService(db, {} as never, {} as never);
    expect((await admin.getBookings({ showtimeId: reservation.showtimeId })).stats.walletRecovery)
      .toMatchObject({ expiredOrders: 1, expiredGroups: 1, retriedGroups: 1, rebookedGroups: 1, delayedOrders: 0 });
    expect(newOrder[0]?.id).not.toBe(id);
    expect(await db.select().from(ticketItems).where(eq(ticketItems.reservationId, id))).toHaveLength(0);
  });

  async function issuedDeposit(lostConfirmReply = false) {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { userId, reservation } = await pendingOrder({ showtimeAt: new Date('2099-01-01'),
      checkoutPaymentMethod: { method: 'VIRTUAL_ACCOUNT', provider: 'CARD', currency: 'KRW' } });
    const key = randomBytes(32).toString('base64');
    const orderId = reservation.tossOrderId!;
    const paymentKey = 'va-' + randomUUID();
    const dueDate = new Date(Date.now() + 30 * 60_000).toISOString();
    const response = { orderId, paymentKey, mId: 'tgsangwbzqu', status: 'WAITING_FOR_DEPOSIT', method: '가상계좌',
      balanceAmount: 52000, lastTransactionKey: randomUUID(), approvedAt: new Date().toISOString(),
      totalAmount: 52000, currency: 'KRW', secret: randomUUID(), virtualAccount: { dueDate, expired: false,
        bankCode: '20', accountNumber: 'X123456789012', refundReceiveAccount: {
          bankCode: '06', accountNumber: '00000000000000', holderName: 'Fixture' } } };
    const toss = { virtualAccountReady: () => true, virtualAccountMid: response.mId,
      virtualAccountMetadata: (payment: TossPaymentResponse) => issueVirtualAccountMetadata(payment, key, response.mId),
      confirmPayment: vi.fn().mockResolvedValue(response), queryPayment: vi.fn(async () => ({ ...response, secret: null })),
      cancelPayment: vi.fn() };
    const service = finalization(toss);
    if (lostConfirmReply) toss.confirmPayment.mockRejectedValueOnce(new TossPaymentError('NETWORK_ERROR', 'lost reply'));
    const dto = { orderId, paymentKey, amount: 52000 };
    await service.confirmAndCreateReservation(dto, userId);
    await service.confirmAndCreateReservation(dto, userId);
    expect(toss.confirmPayment).toHaveBeenCalledTimes(lostConfirmReply ? 2 : 1);
    const lease = { acquirePaymentConfirmLock: vi.fn(async () => true), refreshPaymentConfirmLock: async () => true,
      releasePaymentConfirmLock: async () => true };
    const escrow = { onDigitalItemsIssued: vi.fn().mockResolvedValue(undefined) };
    const qr = new QrTicketService(db, new ConfigService({ QR_TICKET_SECRET: 'isolated-test-signing-secret-at-least-32-characters',
      QR_TICKET_SECRET_VERSION: 'test-v1', FRONTEND_URL: 'https://example.test' }), new JwtService(),
      { sendTicketEmail: vi.fn() } as never, { isAvailable: false } as never, escrow as never);
    const sync = new PaymentService(db, undefined, qr, toss as never, undefined, undefined, lease as never, undefined, escrow as never);
    const read = async () => {
      const [pay] = await db.select().from(payments).where(eq(payments.reservationId, reservation.id));
      const [order] = await db.select().from(reservations).where(eq(reservations.id, reservation.id));
      const [seat] = await db.select().from(schema.seatInventories).where(eq(schema.seatInventories.showtimeId, reservation.showtimeId));
      const items = await db.select().from(schema.ticketItems).where(eq(schema.ticketItems.reservationId, reservation.id));
      const credentials = await db.select({ id: schema.tickets.id }).from(schema.tickets)
        .where(eq(schema.tickets.reservationId, reservation.id));
      return { pay: pay!, order: order!, seat: seat!, items, credentials };
    };
    return { key, userId, orderId, paymentKey, response, toss, sync, read, reservation, lease, escrow };
  }

  it('acknowledges a deposit webhook after brief contention and preserves the verification window', async () => {
    const { sync, toss, response, lease, read, orderId, paymentKey } = await issuedDeposit();
    response.status = 'DONE';
    const depositHasLease = Promise.withResolvers<void>();
    const webhookContended = Promise.withResolvers<void>();
    toss.queryPayment.mockImplementationOnce(async () => {
      depositHasLease.resolve();
      await webhookContended.promise;
      return { ...response, secret: null };
    });
    lease.acquirePaymentConfirmLock.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      webhookContended.resolve();
      return false;
    });
    const controller = new PaymentWebhookController(sync, toss as never);
    const eventId = randomUUID();
    const event = { eventType: 'PAYMENT_STATUS_CHANGED' as const, eventId, data: { orderId, paymentKey, status: 'DONE' } };

    const deposit = controller.handleDepositCallback({ orderId, secret: response.secret, status: 'DONE' });
    await depositHasLease.promise;
    const results = await Promise.all([deposit, controller.handleTossWebhook(event)]);
    expect(results).toMatchObject([
      { acknowledged: true },
      { acknowledged: true, processingResultCode: 'VIRTUAL_ACCOUNT_VERIFYING_DEPOSIT' },
    ]);
    expect(lease.acquirePaymentConfirmLock).toHaveBeenCalledTimes(3);
    expect(await read()).toMatchObject({ order: { status: 'PENDING_PAYMENT' }, items: [], credentials: [] });
    // A concurrent failed delivery of the same event cannot replace its committed result.
    await sync.markWebhookEventFailed(eventId, 'PROCESSING_FAILED', 'late failure');
    await expect(controller.handleTossWebhook(event)).resolves.toMatchObject({
      duplicate: true, processingResultCode: 'VIRTUAL_ACCOUNT_VERIFYING_DEPOSIT',
    });
  });

  it('acknowledges an expired payment webhook after brief contention and leaves a persistent conflict retryable', async () => {
    const { reservation } = await pendingOrder({ showtimeAt: new Date('2099-01-01') });
    const data = { orderId: reservation.tossOrderId!, paymentKey: randomUUID(), status: 'EXPIRED' };
    const event = { eventType: 'PAYMENT_STATUS_CHANGED' as const, eventId: randomUUID(), data };
    const provider = { queryPayment: vi.fn().mockResolvedValue({ ...data, method: '카드', totalAmount: 52000, currency: 'KRW' }) };
    const lease = { acquirePaymentConfirmLock: vi.fn(async () => false), refreshPaymentConfirmLock: vi.fn(async () => true),
      releasePaymentConfirmLock: vi.fn(async () => undefined) };
    const service = new PaymentService(db, undefined, undefined, provider as never, undefined, undefined, lease as never);
    const controller = new PaymentWebhookController(service, provider as never);
    const ledger = async () => (await db.select().from(schema.paymentWebhookEvents)
      .where(eq(schema.paymentWebhookEvents.eventId, event.eventId)))[0]!;

    await expect(controller.handleTossWebhook(event)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(await ledger()).toMatchObject({ processingResultCode: 'PROCESSING_FAILED', processedAt: null });
    expect(lease.releasePaymentConfirmLock).not.toHaveBeenCalled();
    expect(lease.acquirePaymentConfirmLock).toHaveBeenCalledTimes(2);

    lease.acquirePaymentConfirmLock.mockResolvedValue(true).mockResolvedValueOnce(false);
    await expect(controller.handleTossWebhook(event)).resolves.toMatchObject({ acknowledged: true });
    expect(await ledger()).toMatchObject({ processedAt: expect.any(Date) });
    expect((await db.select().from(payments).where(eq(payments.reservationId, reservation.id)))[0]?.status).toBe('EXPIRED');
    expect(lease.releasePaymentConfirmLock).toHaveBeenCalledTimes(1);
  });

  it('recovers the original secret using the same confirm idempotency key after a lost issuance reply', async () => {
    const { sync, read, orderId, response, toss } = await issuedDeposit(true);
    expect(toss.confirmPayment.mock.calls[1]).toEqual(toss.confirmPayment.mock.calls[0]);
    expect(await read()).toMatchObject({ order: { status: 'PENDING_PAYMENT' }, items: [] });
    response.status = 'DONE';
    await expect(sync.syncVirtualAccount({ orderId, secret: response.secret })).resolves.toBe('VERIFYING_DEPOSIT');
  });

  it('holds the first DONE without issuing a QR and discards it when the bank reverses', async () => {
    const { read, response, sync, orderId } = await issuedDeposit();
    response.status = 'DONE';
    await sync.syncVirtualAccount({ orderId, secret: response.secret });
    expect(await read()).toMatchObject({ order: { status: 'PENDING_PAYMENT' }, pay: { status: 'IN_PROGRESS' },
      items: [], seat: { status: 'locked' } });
    response.status = 'WAITING_FOR_DEPOSIT';
    await sync.syncVirtualAccount({ orderId, secret: response.secret });
    expect(await read()).toMatchObject({ order: { status: 'PENDING_PAYMENT' }, items: [], seat: { status: 'locked' } });
  });

  it('restarts five minutes for a new bank transaction, and retries an unavailable final lookup without issuing', async () => {
    const { sync, read, orderId, response, toss } = await issuedDeposit();
    const callback = { orderId, secret: response.secret };
    response.status = 'DONE';
    await sync.syncVirtualAccount(callback);
    vi.setSystemTime(Date.now() + 299_999);
    response.lastTransactionKey = randomUUID();
    await sync.syncVirtualAccount(callback);
    vi.setSystemTime(Date.now() + 299_999);
    await sync.syncVirtualAccount(callback);
    expect((await read()).credentials).toHaveLength(0);
    vi.setSystemTime(Date.now() + 1);
    const worker = new PendingPaymentExpirationWorker(db, {} as never, undefined, undefined, sync);
    const healthyLookup = toss.queryPayment.getMockImplementation()!;
    toss.queryPayment.mockRejectedValue(new Error('PG unavailable'));
    expect((await worker.sweepVirtualAccounts(new Date(), true)).failed).toBeGreaterThan(0);
    expect((await read()).credentials).toHaveLength(0);
    toss.queryPayment.mockImplementation(healthyLookup);
    await worker.sweepVirtualAccounts(new Date(), true);
    expect((await read()).credentials).toHaveLength(1);
  });

  it('persists an authenticated reversal across a lookup outage and duplicate delivery before restoring eligibility', async () => {
    const { sync, read, orderId, response, toss } = await issuedDeposit();
    const callback = { orderId, secret: response.secret };
    response.status = 'DONE';
    await sync.syncVirtualAccount(callback);
    vi.setSystemTime(Date.now() + 295_000);
    const reversal = { ...callback, reversalNotice: { transactionKey: 'reversal-1' } };
    toss.queryPayment.mockRejectedValueOnce(new Error('PG unavailable'));
    await expect(sync.syncVirtualAccount(reversal)).rejects.toThrow('PG unavailable');
    vi.setSystemTime(Date.now() + 8000);
    await sync.syncVirtualAccount(reversal);
    expect((await read()).credentials).toHaveLength(0);
    vi.setSystemTime(Date.now() + 292_000);
    await sync.syncVirtualAccount(callback);
    expect((await read()).credentials).toHaveLength(1);
  });

  it('holds a partially refunded unissued deposit for review and releases it after a verified full refund', async () => {
    const { sync, read, orderId, response, toss } = await issuedDeposit();
    const callback = { orderId, secret: response.secret };
    response.status = 'DONE';
    await sync.syncVirtualAccount(callback);
    response.status = 'PARTIAL_CANCELED';
    response.balanceAmount = 2000;
    vi.setSystemTime(Date.now() + 300_000);
    await sync.syncVirtualAccount(callback);
    expect(await read()).toMatchObject({ order: { status: 'PENDING_PAYMENT' }, credentials: [],
      pay: { providerMetadata: { depositReview: true } }, seat: { status: 'locked' } });
    toss.queryPayment.mockResolvedValueOnce(Object.assign({ ...response, secret: null, balanceAmount: 0 },
      { cancels: [{ cancelStatus: 'DONE', cancelAmount: 50000 }, { cancelStatus: 'DONE', cancelAmount: 2000 }] }));
    await sync.syncVirtualAccount(callback);
    expect(await read()).toMatchObject({ order: { status: 'CANCELLED' }, credentials: [], seat: { status: 'available' } });
  });

  it('holds a seat through issue, duplicate deposits, bank reversal and redeposit without duplicate tickets', async () => {
    const { read, key, reservation, response, toss, sync, orderId, paymentKey, escrow } = await issuedDeposit();
    const pending = await read();
    expect(pending).toMatchObject({ order: { status: 'PENDING_PAYMENT' }, pay: { status: 'IN_PROGRESS', paidAt: null },
      seat: { status: 'locked', lockedBy: reservation.id }, items: [] });
    expect(JSON.stringify(pending.pay.providerMetadata)).not.toContain(response.secret);
    expect(JSON.stringify(pending.pay.providerMetadata)).not.toContain('00000000000000');
    await expect(sync.syncVirtualAccount({ orderId, secret: 'incorrect' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(toss.queryPayment).not.toHaveBeenCalled();
    response.status = 'DONE';
    const callback = { orderId, secret: response.secret };
    await sync.syncVirtualAccount(callback);
    await sync.syncVirtualAccount(callback);
    vi.setSystemTime(Date.now() + 299_999);
    await sync.syncVirtualAccount(callback);
    expect((await read()).items).toHaveLength(0);
    expect(escrow.onDigitalItemsIssued).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 1);
    const worker = new PendingPaymentExpirationWorker(db, {} as never, undefined, undefined, sync);
    expect((await worker.sweepVirtualAccounts(new Date(), true)).checked).toBeGreaterThan(0);
    await sync.syncVirtualAccount(callback);
    const paid = await read();
    expect(paid).toMatchObject({ order: { status: 'CONFIRMED' }, pay: { status: 'DONE' }, seat: { status: 'sold' } });
    expect(paid.items).toHaveLength(1);
    expect(paid.credentials).toHaveLength(1);
    expect(escrow.onDigitalItemsIssued).toHaveBeenCalledExactlyOnceWith(paid.pay.id);
    const full = buildFullPaymentCancelRequest({ payment: paid.pay, reason: 'refund' });
    const partial = buildTicketItemPaymentCancelRequest({ payment: paid.pay, reason: 'refund',
      ticketItem: { id: paid.items[0]!.id, refundableAmount: 40000 },
      activeTicketItems: [{ id: paid.items[0]!.id, refundableAmount: 40000 }] });
    for (const command of [full, partial]) expect(openRefundAccount(command.options.sealedRefundAccount!, paymentKey, key))
      .toEqual({ bank: '06', accountNumber: '00000000000000', holderName: 'Fixture' });
    expect(partial.options.cancelAmount).toBe(40000);
    response.status = 'WAITING_FOR_DEPOSIT';
    await sync.syncVirtualAccount(callback);
    expect(await read()).toMatchObject({ order: { status: 'PENDING_PAYMENT' }, items: [{ status: 'expired' }],
      pay: { status: 'IN_PROGRESS' }, seat: { status: 'locked', lockedBy: reservation.id } });
    response.status = 'DONE';
    await sync.syncVirtualAccount(callback);
    expect((await read()).items[0]?.status).toBe('expired');
    expect(escrow.onDigitalItemsIssued).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 300_000);
    await sync.syncVirtualAccount(callback);
    expect(await read()).toMatchObject({ order: { status: 'CONFIRMED' }, items: [{ id: paid.items[0]!.id, status: 'active' }] });
    expect(escrow.onDigitalItemsIssued).toHaveBeenCalledTimes(2);
  });

  it('returns an unpaid account without sending a refund account, after verifying buyer and provider identity', async () => {
    const { sync, orderId, userId, read, response, toss } = await issuedDeposit();
    await expect(sync.syncVirtualAccount({ orderId, userId: randomUUID(), close: true })).rejects.toThrow();
    expect(toss.queryPayment).not.toHaveBeenCalled();
    toss.queryPayment.mockResolvedValueOnce({ ...response, totalAmount: 1, secret: null });
    await expect(sync.syncVirtualAccount({ orderId, userId, close: true })).rejects.toThrow('거래 정보');
    expect(toss.cancelPayment).not.toHaveBeenCalled();
    toss.cancelPayment.mockResolvedValueOnce({ ...response, status: 'CANCELED' });
    await sync.syncVirtualAccount({ orderId, userId, close: true });
    expect(toss.cancelPayment).toHaveBeenCalledWith(response.paymentKey, '미입금 가상계좌 반납',
      { idempotencyKey: 'va-close-' + orderId });
    expect(await read()).toMatchObject({ order: { status: 'CANCELLED' }, pay: { status: 'CANCELED' }, items: [],
      seat: { status: 'available', lockedBy: null } });
  });

  it('issues the ticket if a deposit wins the race with an unpaid cancellation', async () => {
    const { sync, orderId, userId, read, response, toss } = await issuedDeposit();
    toss.cancelPayment.mockImplementationOnce(() => {
      response.status = 'DONE';
      throw new Error('Toss requires a refund account on a deposited payment');
    });
    await sync.syncVirtualAccount({ orderId, userId, close: true });
    expect((await read()).items).toHaveLength(0);
    vi.setSystemTime(Date.now() + 300_000);
    await sync.syncVirtualAccount({ orderId, userId });
    expect(await read()).toMatchObject({ order: { status: 'CONFIRMED' }, pay: { status: 'DONE' }, items: [{ status: 'active' }] });
  });

  it('refunds an unissuable deposit with the stored refund account and releases its durable hold', async () => {
    const { sync, orderId, response, toss, read, reservation } = await issuedDeposit();
    await db.update(reservationSeats).set({ price: 49000 }).where(eq(reservationSeats.reservationId, reservation.id));
    response.status = 'DONE';
    toss.cancelPayment.mockResolvedValueOnce({ ...response, status: 'CANCELED', balanceAmount: 0,
      cancels: [{ cancelStatus: 'DONE', cancelAmount: response.totalAmount }] });
    await sync.syncVirtualAccount({ orderId, secret: response.secret });
    vi.setSystemTime(Date.now() + 300_000);
    await sync.syncVirtualAccount({ orderId, secret: response.secret });
    expect(toss.cancelPayment).toHaveBeenCalledWith(response.paymentKey, expect.any(String),
      expect.objectContaining({ sealedRefundAccount: expect.any(String) }));
    expect(await read()).toMatchObject({ order: { status: 'FAILED' }, pay: { status: 'CANCELED' },
      items: [], seat: { status: 'available', lockedBy: null } });
  });

  it('expires a verified unpaid account without a webhook and releases only its reserved seats', async () => {
    const { read, response, sync, reservation, toss } = await issuedDeposit();
    await endClientWindows(reservation.id);
    response.virtualAccount.expired = true;
    await new PendingPaymentExpirationWorker(db, {} as never, undefined, undefined, sync).sweepExpiredPendingPayments();
    expect(await read()).toMatchObject({ order: { status: 'FAILED' }, pay: { status: 'EXPIRED' }, items: [],
      seat: { status: 'available', lockedBy: null } });
    expect(toss.cancelPayment).not.toHaveBeenCalled();
  });

  it('returns the buyer receipt with a real seat QR after one issuance pass', async () => {
    const { userId, reservation } = await pendingOrder({ showtimeAt: new Date('2099-01-01') });
    const paymentKey = `pay-${randomUUID()}`;
    const toss = { confirmPayment: vi.fn().mockResolvedValue({ paymentKey, orderId: reservation.tossOrderId,
      status: 'DONE', currency: 'KRW', method: '카드', totalAmount: 52000, approvedAt: new Date().toISOString() }),
      queryPayment: vi.fn(), cancelPayment: vi.fn() };
    const qr = new QrTicketService(db, new ConfigService({
      QR_TICKET_SECRET: 'isolated-confirm-read-test-signing-secret', QR_TICKET_SECRET_VERSION: 'test-v1',
    }), new JwtService(), {} as never, { isAvailable: false } as never);
    const issue = vi.spyOn(qr, 'ensureIssuedTicketsForReservation');
    const service = new ReservationService(db, toss as never, {} as never, {} as never,
      { assertBookingEnabled: () => {} } as never, {} as never, qr, finalization(toss, undefined, qr));
    const detail = await service.confirmAndCreateReservation({ paymentKey, orderId: reservation.tossOrderId!, amount: 52000 }, userId);
    expect(detail.status).toBe('CONFIRMED');
    expect(detail.ticketItems).toHaveLength(1);
    expect(detail.ticketItems[0]!.qrCredential?.token).toBeTruthy();
    expect(issue).toHaveBeenCalledTimes(1);
    expect(await db.select().from(schema.tickets).where(eq(schema.tickets.reservationId, reservation.id))).toHaveLength(1);
    expect(toss.cancelPayment).not.toHaveBeenCalled();

    observedQueries = [];
    const readback = await service.getReservationDetail(reservation.id, userId);
    const readQueries = observedQueries;
    observedQueries = undefined;
    expect(readback).toEqual(detail);
    expect(readQueries.length).toBeLessThanOrEqual(2);
    await expect(service.getReservationDetail(reservation.id, randomUUID())).rejects.toThrow('예매를 찾을 수 없습니다');
    await db.update(users).set({ email: 'updated-confirm-reader@example.test' }).where(eq(users.id, userId));
    expect((await service.getReservationDetail(reservation.id, userId)).ticketEmailDelivery.email)
      .toBe('updated-confirm-reader@example.test');
  });

  it('still issues QR credentials when a finalizer runs without the buyer receipt reader', async () => {
    const { userId, reservation } = await pendingOrder({ showtimeAt: new Date('2099-01-01') });
    const paymentKey = `pay-${randomUUID()}`;
    const toss = { confirmPayment: vi.fn().mockResolvedValue({ paymentKey, orderId: reservation.tossOrderId,
      status: 'DONE', currency: 'KRW', method: '카드', totalAmount: 52000, approvedAt: new Date().toISOString() }),
      queryPayment: vi.fn(), cancelPayment: vi.fn() };
    const qr = new QrTicketService(db, new ConfigService({
      QR_TICKET_SECRET: 'isolated-confirm-read-test-signing-secret', QR_TICKET_SECRET_VERSION: 'test-v1',
    }), new JwtService(), {} as never, { isAvailable: false } as never);
    await finalization(toss, undefined, qr).confirmAndCreateReservation({ paymentKey, orderId: reservation.tossOrderId!, amount: 52000 }, userId);
    expect(await db.select().from(schema.tickets).where(eq(schema.tickets.reservationId, reservation.id))).toHaveLength(1);
  });

  it('rejects a started showtime before calling Toss confirm', async () => {
    const { userId, reservation } = await pendingOrder({ showtimeAt: new Date(Date.now() - 60_000) });
    const paymentKey = `pay-${randomUUID()}`;
    // Authenticated but never confirmed: the provider proves it is unapproved.
    const toss = {
      confirmPayment: vi.fn(),
      queryPayment: vi.fn().mockResolvedValue({ paymentKey, orderId: reservation.tossOrderId,
        status: 'IN_PROGRESS', currency: 'KRW', method: '카드', totalAmount: 52000 }),
      cancelPayment: vi.fn(),
    };

    await expect(finalization(toss).confirmAndCreateReservation(
      { paymentKey, orderId: reservation.tossOrderId!, amount: 52000 }, userId,
    )).rejects.toBeInstanceOf(ForbiddenException);

    expect(toss.confirmPayment).not.toHaveBeenCalled();
    expect(await db.select().from(payments).where(eq(payments.reservationId, reservation.id))).toHaveLength(0);
  });

  it('issues a validated domestic approval in one transaction', async () => {
    const { userId, reservation } = await pendingOrder({ showtimeAt: new Date('2099-01-01') });
    const paymentKey = `pay-${randomUUID()}`;
    const toss = {
      confirmPayment: vi.fn().mockResolvedValue({ paymentKey, orderId: reservation.tossOrderId, status: 'DONE',
        currency: 'KRW', method: '카드', totalAmount: 52000, approvedAt: new Date().toISOString() }),
      queryPayment: vi.fn(),
      cancelPayment: vi.fn(),
    };

    await expect(finalization(toss).confirmAndCreateReservation(
      { paymentKey, orderId: reservation.tossOrderId!, amount: 52000 }, userId,
    )).resolves.toEqual({ reservationId: reservation.id });

    const [stored] = await db.select().from(reservations).where(eq(reservations.id, reservation.id));
    expect(stored!.status).toBe('CONFIRMED');
    expect(await db.select().from(payments).where(eq(payments.reservationId, reservation.id)))
      .toMatchObject([{ status: 'DONE', amount: 52000, currency: 'KRW', paymentKey }]);
    expect(await db.select().from(ticketItems).where(eq(ticketItems.reservationId, reservation.id))).toHaveLength(1);
    expect(toss.cancelPayment).not.toHaveBeenCalled();
  });

  it.each([1, 2])('charges a seat and %i paid units together and issues independent entitlements atomically', async (quantity) => {
    const { userId, reservation } = await pendingOrder({ showtimeAt: new Date('2099-01-01') });
    const displayCopy = Object.fromEntries(['ko', 'en', 'zh-CN', 'th'].map((lang) => [lang, { name: 'Hi-touch add-on', description: 'Paid option' }])) as never;
    const [addon] = await db.insert(schema.bookingAddons).values({ showtimeId: reservation.showtimeId, identity: 'hi-touch',
      displayCopy, price: 80000, capacity: quantity, maxPerTicket: quantity, eligibleTierNames: ['VIP'] }).returning();
    await db.insert(schema.bookingAddonHolds).values(Array.from({ length: quantity }, (_, index) => ({ addonId: addon!.id, userId, seatKey: '1F:A-1', unitIndex: index + 1,
      reservationId: reservation.id, expiresAt: new Date(Date.now() + 600000), price: 80000, displayCopy })));
    await db.update(reservations).set({ totalAmount: 52000 + 80000 * quantity, addonAmount: 80000 * quantity }).where(eq(reservations.id, reservation.id));
    const paymentKey = `pay-${randomUUID()}`;
    const toss = { confirmPayment: vi.fn().mockResolvedValue({ paymentKey, orderId: reservation.tossOrderId, status: 'DONE',
      currency: 'KRW', method: '카드', totalAmount: 52000 + 80000 * quantity, approvedAt: new Date().toISOString() }), queryPayment: vi.fn(), cancelPayment: vi.fn() };
    await expect(finalization(toss).confirmAndCreateReservation({ paymentKey, orderId: reservation.tossOrderId!, amount: 52000 + 80000 * quantity }, userId))
      .resolves.toEqual({ reservationId: reservation.id });
    expect(await db.select().from(payments).where(eq(payments.reservationId, reservation.id))).toMatchObject([{ amount: 52000 + 80000 * quantity, status: 'DONE' }]);
    const items = await db.select().from(ticketItems).where(eq(ticketItems.reservationId, reservation.id));
    expect(items).toMatchObject([{ price: 50000, addonAmount: 80000 * quantity, status: 'active' }]);
    expect(await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, items[0]!.id)))
      .toMatchObject(Array.from({ length: quantity }, () => ({ source: 'purchase', benefitKind: 'paid', state: 'active' })));
    expect(toss.cancelPayment).not.toHaveBeenCalled();
  });

  it.each([['PENDING_PAYMENT', 1], ['PENDING_PAYMENT', 2], ['FAILED', 1], ['FAILED', 2]] as const)('issues paid units on async DONE from %s (quantity %i), including replay', async (status, quantity) => {
    const { userId, reservation } = await pendingOrder({ showtimeAt: new Date('2099-01-01'),
      checkoutPaymentMethod: { method: 'FOREIGN_EASY_PAY', provider: 'ALIPAY_PLUS', currency: 'USD', pendingUrlRequired: true } });
    const displayCopy = Object.fromEntries(['ko', 'en', 'zh-CN', 'th'].map((lang) => [lang, { name: 'Hi-touch add-on', description: 'Paid option' }])) as never;
    const [addon] = await db.insert(schema.bookingAddons).values({ showtimeId: reservation.showtimeId, identity: 'hi-touch',
      displayCopy, price: 80000, capacity: quantity, maxPerTicket: quantity, eligibleTierNames: ['VIP'] }).returning();
    await db.insert(schema.bookingAddonHolds).values(Array.from({ length: quantity }, (_, index) => ({ addonId: addon!.id, userId, seatKey: '1F:A-1', unitIndex: index + 1, reservationId: reservation.id,
      expiresAt: new Date(Date.now() - 60000), price: 80000, displayCopy })));
    await db.update(reservations).set({ status, totalAmount: 52000 + 80000 * quantity, addonAmount: 80000 * quantity }).where(eq(reservations.id, reservation.id));
    const service = new PaymentService(db, { broadcastSeatUpdate: vi.fn() } as never);
    Object.assign(service, { bookingService: {
      acquirePaymentConfirmLock: async () => true, refreshPaymentConfirmLock: async () => true, releasePaymentConfirmLock: async () => {},
      extendOwnedSeatLocks: status === 'PENDING_PAYMENT' ? vi.fn().mockResolvedValue(undefined)
        : vi.fn().mockRejectedValue(new ConflictException('Seat lock expired')),
      getMyLocks: vi.fn().mockResolvedValue({ seatIds: [], expiresAt: null }),
      acquireRecoverySeatLocks: vi.fn().mockResolvedValue({ acquired: true }), releaseRecoverySeatLocks: vi.fn(),
    } });
    const payload = { eventId: randomUUID(), eventType: 'PAYMENT_STATUS_CHANGED', data: {
      paymentKey: `test-${randomUUID()}`, orderId: reservation.tossOrderId!, status: 'DONE',
      provider: 'ALIPAY_PLUS' as const, easyPay: 'ALIPAY', method: 'FOREIGN_EASY_PAY', currency: 'KRW', totalAmount: 52000 + 80000 * quantity,
    } };
    await service.upsertAsyncPaymentProgress(payload, 'DONE', 'payment_status_changed:done');
    await service.upsertAsyncPaymentProgress({ ...payload, eventId: randomUUID() }, 'DONE', 'payment_status_changed:done');
    const items = await db.select().from(ticketItems).where(eq(ticketItems.reservationId, reservation.id));
    expect(items).toMatchObject([{ addonAmount: 80000 * quantity, status: 'active' }]);
    expect(await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, items[0]!.id)))
      .toMatchObject(Array.from({ length: quantity }, () => ({ source: 'purchase', benefitKind: 'paid', state: 'active' })));
    expect(await db.select().from(payments).where(eq(payments.reservationId, reservation.id)))
      .toMatchObject([{ amount: 52000 + 80000 * quantity, status: 'DONE' }]);
  });

  it('claims, cancels and records a PayPal approval settled in KRW without issuing it (pay-server-4)', async () => {
    const { userId, reservation } = await pendingOrder({
      showtimeAt: new Date('2099-01-01'),
      checkoutPaymentMethod: { method: 'FOREIGN_EASY_PAY', provider: 'PAYPAL', currency: 'USD' },
      providerChargeAmountMinor: 3536,
    });
    const paymentKey = `pay-${randomUUID()}`;
    const toss = {
      confirmPayment: vi.fn().mockResolvedValue({ paymentKey, orderId: reservation.tossOrderId, status: 'DONE',
        currency: 'KRW', method: '카드', totalAmount: 35.36, approvedAt: new Date().toISOString() }),
      queryPayment: vi.fn(),
      cancelPayment: vi.fn().mockResolvedValue({ paymentKey, orderId: reservation.tossOrderId,
        status: 'CANCELED', totalAmount: 35.36, cancels: [{ cancelStatus: 'DONE' }] }),
    };

    await expect(finalization(toss).confirmAndCreateReservation(
      { paymentKey, orderId: reservation.tossOrderId!, provider: 'PAYPAL', providerChargeAmount: '35.36' }, userId,
    )).rejects.toThrow('결제 승인 정보가 주문과 일치하지 않아');

    expect(toss.cancelPayment).toHaveBeenCalledOnce();
    // The claim row made a late DONE harmless; the completed cancel closes the order.
    expect(await db.select().from(payments).where(eq(payments.reservationId, reservation.id)))
      .toMatchObject([{ paymentKey, status: 'CANCELED', asyncStatus: 'compensation_cancelled' }]);
    expect(await db.select().from(ticketItems).where(eq(ticketItems.reservationId, reservation.id))).toHaveLength(0);
    const [stored] = await db.select().from(reservations).where(eq(reservations.id, reservation.id));
    expect(stored!.status).toBe('FAILED');
    expect(await db.select().from(reservationPaymentFailureDiagnostics)
      .where(eq(reservationPaymentFailureDiagnostics.reservationId, reservation.id)))
      .toMatchObject([{ diagnosticCode: 'CONFIRM_APPROVAL_COMPENSATED', diagnosticSource: 'payment_confirm' }]);
  });

  it('compensates a mobile phone approval under a CARD-only performance policy (D1 #70)', async () => {
    const { userId, reservation } = await pendingOrder({ showtimeAt: new Date('2099-01-01'), allowedPaymentMethods: ['CARD'] });
    const paymentKey = `pay-${randomUUID()}`;
    const toss = {
      confirmPayment: vi.fn().mockResolvedValue({ paymentKey, orderId: reservation.tossOrderId, status: 'DONE',
        currency: 'KRW', method: '휴대폰', totalAmount: 52000, approvedAt: new Date().toISOString() }),
      queryPayment: vi.fn(),
      cancelPayment: vi.fn().mockResolvedValue({ paymentKey, orderId: reservation.tossOrderId,
        status: 'CANCELED', totalAmount: 52000, cancels: [{ cancelStatus: 'DONE' }] }),
    };

    await expect(finalization(toss).confirmAndCreateReservation(
      { paymentKey, orderId: reservation.tossOrderId!, amount: 52000 }, userId,
    )).rejects.toBeInstanceOf(BadRequestException);

    expect(toss.cancelPayment).toHaveBeenCalledWith(paymentKey, '허용되지 않은 결제수단으로 인한 자동 취소',
      expect.anything());
    expect(await db.select().from(payments).where(eq(payments.reservationId, reservation.id)))
      .toMatchObject([{ paymentKey, status: 'CANCELED', asyncStatus: 'compensation_cancelled' }]);
    expect(await db.select().from(ticketItems).where(eq(ticketItems.reservationId, reservation.id))).toHaveLength(0);
  });

  it('records a provider-verified ABORTED confirm like the terminal webhook', async () => {
    const { userId, reservation } = await pendingOrder({ showtimeAt: new Date('2099-01-01') });
    const paymentKey = `pay-${randomUUID()}`;
    const rejection = new TossPaymentError('REJECT_CARD_COMPANY', '카드사 거절', 403);
    const toss = {
      confirmPayment: vi.fn().mockRejectedValue(rejection),
      queryPayment: vi.fn().mockResolvedValue({ paymentKey, orderId: reservation.tossOrderId, status: 'ABORTED',
        currency: 'KRW', method: '카드', totalAmount: 52000 }),
      cancelPayment: vi.fn(),
    };

    // pay-server-7: a definite card rejection is a buyer-facing 400.
    await expect(finalization(toss).confirmAndCreateReservation(
      { paymentKey, orderId: reservation.tossOrderId!, amount: 52000 }, userId,
    )).rejects.toMatchObject({ cause: rejection, status: 400 });

    expect(await db.select().from(payments).where(eq(payments.reservationId, reservation.id)))
      .toMatchObject([{ status: 'ABORTED', asyncStatus: 'confirm_rejected', paidAt: null, paymentKey }]);
    const [stored] = await db.select().from(reservations).where(eq(reservations.id, reservation.id));
    expect(stored!.status).toBe('FAILED');
    expect(await db.select().from(reservationPaymentFailureDiagnostics)
      .where(eq(reservationPaymentFailureDiagnostics.reservationId, reservation.id)))
      .toMatchObject([{ diagnosticCode: 'PAYMENT_ABORTED', diagnosticSource: 'payment_confirm' }]);
    expect(toss.cancelPayment).not.toHaveBeenCalled();
  });

  it('cancels an earlier PayPal approval found when a retry hits an expired hold and records the compensation', async () => {
    const { userId, reservation } = await pendingOrder({
      showtimeAt: new Date('2099-01-01'),
      checkoutPaymentMethod: { method: 'FOREIGN_EASY_PAY', provider: 'PAYPAL', currency: 'USD' },
      providerChargeAmountMinor: 3536,
      admissionActiveUntilAt: new Date(Date.now() - 60_000),
    });
    const paymentKey = `pay-${randomUUID()}`;
    // An earlier attempt was approved and ended in a 503 before recording anything.
    const toss = {
      confirmPayment: vi.fn(),
      queryPayment: vi.fn().mockResolvedValue({ paymentKey, orderId: reservation.tossOrderId, status: 'DONE',
        currency: 'USD', method: '해외간편결제', easyPay: { provider: 'PAYPAL' }, totalAmount: 35.36,
        approvedAt: new Date().toISOString() }),
      cancelPayment: vi.fn().mockResolvedValue({ paymentKey, orderId: reservation.tossOrderId,
        status: 'CANCELED', totalAmount: 35.36, cancels: [{ cancelStatus: 'DONE' }] }),
    };

    await expect(finalization(toss).confirmAndCreateReservation(
      { paymentKey, orderId: reservation.tossOrderId!, provider: 'PAYPAL', providerChargeAmount: '35.36' }, userId,
    )).rejects.toBeInstanceOf(ConflictException);

    expect(toss.confirmPayment).not.toHaveBeenCalled();
    expect(toss.cancelPayment).toHaveBeenCalledOnce();
    expect(toss.cancelPayment).toHaveBeenCalledWith(paymentKey, '결제 유효 시간 초과로 인한 자동 취소',
      expect.anything());
    // The approval was claimed with a cancel_pending row before the cancel, so
    // a late DONE webhook cannot issue it, and the completed cancel is recorded.
    expect(await db.select().from(payments).where(eq(payments.reservationId, reservation.id)))
      .toMatchObject([{ paymentKey, status: 'CANCELED', asyncStatus: 'compensation_cancelled', provider: 'PAYPAL',
        providerChargeCurrency: 'USD', providerChargeAmountMinor: 3536 }]);
    const [stored] = await db.select().from(reservations).where(eq(reservations.id, reservation.id));
    expect(stored!.status).toBe('FAILED');
    expect(await db.select().from(ticketItems).where(eq(ticketItems.reservationId, reservation.id))).toHaveLength(0);
  });

  it('records a provider-expired payment found at an expired hold like the terminal webhook', async () => {
    const { userId, reservation } = await pendingOrder({
      showtimeAt: new Date('2099-01-01'),
      admissionActiveUntilAt: new Date(Date.now() - 60_000),
    });
    const paymentKey = `pay-${randomUUID()}`;
    const toss = {
      confirmPayment: vi.fn(),
      queryPayment: vi.fn().mockResolvedValue({ paymentKey, orderId: reservation.tossOrderId, status: 'EXPIRED',
        currency: 'KRW', method: '카드', totalAmount: 52000 }),
      cancelPayment: vi.fn(),
    };

    await expect(finalization(toss).confirmAndCreateReservation(
      { paymentKey, orderId: reservation.tossOrderId!, amount: 52000 }, userId,
    )).rejects.toBeInstanceOf(ConflictException);

    expect(await db.select().from(payments).where(eq(payments.reservationId, reservation.id)))
      .toMatchObject([{ status: 'EXPIRED', asyncStatus: 'confirm_rejected', paidAt: null, paymentKey }]);
    const [stored] = await db.select().from(reservations).where(eq(reservations.id, reservation.id));
    expect(stored!.status).toBe('FAILED');
    expect(await db.select().from(reservationPaymentFailureDiagnostics)
      .where(eq(reservationPaymentFailureDiagnostics.reservationId, reservation.id)))
      .toMatchObject([{ diagnosticCode: 'PAYMENT_EXPIRED', diagnosticSource: 'payment_confirm' }]);
    expect(toss.confirmPayment).not.toHaveBeenCalled();
    expect(toss.cancelPayment).not.toHaveBeenCalled();
  });
  it('converges a 503 PayPal approval through the pg-boss reconcile job without any client retry (#18)', async () => {
    const pgBoss = await startBoss();
    const { userId, reservation } = await pendingOrder({
      showtimeAt: new Date('2099-01-01'),
      checkoutPaymentMethod: PAYPAL_CHECKOUT,
      providerChargeAmountMinor: 3536,
    });
    const orderId = reservation.tossOrderId!;
    const paymentKey = `pay-${randomUUID()}`;
    // Toss approves, but neither the confirm response nor the lookup arrives.
    const toss = {
      confirmPayment: vi.fn().mockRejectedValue(new TossPaymentError('PROVIDER_TIMEOUT', 'timeout')),
      queryPayment: vi.fn()
        .mockRejectedValueOnce(new Error('fetch failed'))
        .mockRejectedValueOnce(new Error('fetch failed'))
        .mockResolvedValue(paypalPayment(paymentKey, orderId)),
      cancelPayment: vi.fn().mockResolvedValue(paypalPayment(paymentKey, orderId, {
        status: 'CANCELED', cancels: [{ cancelStatus: 'DONE' }] })),
    };
    const service = finalization(toss, pgBoss);
    const dto = { paymentKey, orderId, provider: 'PAYPAL' as const, providerChargeAmount: '35.36' };

    await expect(service.confirmAndCreateReservation(dto, userId)).rejects.toBeInstanceOf(ServiceUnavailableException);
    // A second unknown outcome for the same approval keeps one queued job.
    await expect(service.confirmAndCreateReservation(dto, userId)).rejects.toBeInstanceOf(ServiceUnavailableException);
    const queued = await pool.query(
      'SELECT state, singleton_key, start_after > now() AS delayed FROM pgboss.job WHERE name = $1',
      [PAYMENT_CONFIRM_RECONCILE_JOB],
    );
    expect(queued.rows).toEqual([{ state: 'created', singleton_key: `${orderId}:${paymentKey}`, delayed: true }]);
    expect(await db.select().from(payments).where(eq(payments.reservationId, reservation.id))).toHaveLength(0);

    // The client never comes back. Time passes: its windows end and the job is due.
    await endClientWindows(reservation.id);
    await pool.query('UPDATE pgboss.job SET start_after = now() WHERE name = $1', [PAYMENT_CONFIRM_RECONCILE_JOB]);
    await new PaymentConfirmReconcileWorker(service, pgBoss).onModuleInit();

    await vi.waitFor(async () => {
      const [payment] = await db.select().from(payments).where(eq(payments.reservationId, reservation.id));
      expect(payment).toMatchObject({ paymentKey, status: 'CANCELED', asyncStatus: 'compensation_cancelled' });
    }, { timeout: 30_000, interval: 250 });

    expect(toss.confirmPayment).toHaveBeenCalledTimes(2);
    expect(toss.cancelPayment).toHaveBeenCalledOnce();
    expect(toss.cancelPayment).toHaveBeenCalledWith(paymentKey, '결제 유효 시간 초과로 인한 자동 취소',
      expect.objectContaining({ idempotencyKey: expect.stringContaining('payment-confirm-reconcile-cancel:') }));
    const [stored] = await db.select().from(reservations).where(eq(reservations.id, reservation.id));
    expect(stored!.status).toBe('FAILED');
    expect(await db.select().from(ticketItems).where(eq(ticketItems.reservationId, reservation.id))).toHaveLength(0);
    expect(await db.select().from(reservationPaymentFailureDiagnostics)
      .where(eq(reservationPaymentFailureDiagnostics.reservationId, reservation.id)))
      .toMatchObject([{ diagnosticCode: 'CONFIRM_APPROVAL_COMPENSATED', diagnosticSource: 'payment_confirm_reconcile' }]);
    await vi.waitFor(async () => {
      const done = await pool.query('SELECT state FROM pgboss.job WHERE name = $1', [PAYMENT_CONFIRM_RECONCILE_JOB]);
      expect(done.rows).toEqual([{ state: 'completed' }]);
    }, { timeout: 10_000, interval: 250 });
  });

  it('never cancels the committed payment and refunds only another approval of the same order', async () => {
    const { userId, reservation } = await pendingOrder({
      showtimeAt: new Date('2099-01-01'),
      checkoutPaymentMethod: PAYPAL_CHECKOUT,
      providerChargeAmountMinor: 3536,
    });
    const orderId = reservation.tossOrderId!;
    const paymentKey = `pay-${randomUUID()}`;
    const duplicateKey = `pay-${randomUUID()}`;
    const toss = {
      confirmPayment: vi.fn().mockResolvedValue(paypalPayment(paymentKey, orderId)),
      queryPayment: vi.fn((key: string) => Promise.resolve(paypalPayment(key, orderId))),
      cancelPayment: vi.fn((key: string) => Promise.resolve(paypalPayment(key, orderId, {
        status: 'CANCELED', cancels: [{ cancelStatus: 'DONE' }] }))),
    };
    const service = finalization(toss);
    await expect(service.confirmAndCreateReservation(
      { paymentKey, orderId, provider: 'PAYPAL', providerChargeAmount: '35.36' }, userId,
    )).resolves.toEqual({ reservationId: reservation.id });
    await endClientWindows(reservation.id);

    await expect(service.reconcileUnresolvedConfirm(reconcilePayload(orderId, paymentKey)))
      .resolves.toEqual({ status: 'resolved', resolution: 'recorded' });
    expect(toss.cancelPayment).not.toHaveBeenCalled();

    await expect(service.reconcileUnresolvedConfirm(reconcilePayload(orderId, duplicateKey)))
      .resolves.toEqual({ status: 'resolved', resolution: 'duplicate_cancelled' });
    expect(toss.cancelPayment).toHaveBeenCalledOnce();
    expect(toss.cancelPayment).toHaveBeenCalledWith(duplicateKey, '중복 결제로 인한 자동 취소', expect.anything());
    expect(await db.select().from(payments).where(eq(payments.reservationId, reservation.id)))
      .toMatchObject([{ paymentKey, status: 'DONE', asyncStatus: 'sync' }]);
    const [stored] = await db.select().from(reservations).where(eq(reservations.id, reservation.id));
    expect(stored!.status).toBe('CONFIRMED');
    expect(await db.select().from(ticketItems).where(eq(ticketItems.reservationId, reservation.id))).toHaveLength(1);
  });

  it('gives one owner per compensation row: reconcile and the async DONE sweep record one diagnostic each (D9)', async () => {
    const asyncOwned = await pendingOrder({ showtimeAt: new Date('2099-01-01'), checkoutPaymentMethod: PAYPAL_CHECKOUT,
      providerChargeAmountMinor: 3536 });
    const confirmClaimed = await pendingOrder({ showtimeAt: new Date('2099-01-01'), checkoutPaymentMethod: PAYPAL_CHECKOUT,
      providerChargeAmountMinor: 3536 });
    const asyncKey = `pay-${randomUUID()}`;
    const claimKey = `pay-${randomUUID()}`;
    const reason = '판매 불가능 좌석으로 인한 자동 취소';
    const record = {
      version: 1,
      kind: 'seat_conflict',
      paymentKey: asyncKey,
      reason,
      payment: { method: 'FOREIGN_EASY_PAY', provider: 'PAYPAL', currency: 'KRW', amount: 52000,
        providerChargeCurrency: 'USD', providerChargeAmountMinor: 3536, secretKeyScope: 'default' },
      cancelRequest: { paymentKey: asyncKey, reason, options: { cancelRequestId: `cancel_${asyncOwned.reservation.id}` } },
      cancelRequestIds: [`cancel_${asyncOwned.reservation.id}`],
      attempts: 1,
      state: 'pending',
      requestedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
      lastAttemptAt: new Date(Date.now() - 60 * 60_000).toISOString(),
      lastCheckedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    };
    const baseRow = { method: 'FOREIGN_EASY_PAY', provider: 'PAYPAL', currency: 'KRW', amount: 52000,
      status: 'DONE' as const, asyncStatus: 'cancel_pending', paidAt: new Date(), cancelReason: reason,
      providerChargeCurrency: 'USD', providerChargeAmountMinor: 3536 };
    await db.insert(payments).values([
      { ...baseRow, reservationId: asyncOwned.reservation.id, paymentKey: asyncKey,
        tossOrderId: asyncOwned.reservation.tossOrderId!,
        providerMetadata: { asyncDoneCompensation: record, asyncDoneCompensationOpen: true } },
      { ...baseRow, reservationId: confirmClaimed.reservation.id, paymentKey: claimKey,
        tossOrderId: confirmClaimed.reservation.tossOrderId!,
        providerMetadata: { confirmCompensationClaim: true } },
    ]);
    await endClientWindows(asyncOwned.reservation.id);
    await endClientWindows(confirmClaimed.reservation.id);
    const cancelled = (key: string, orderId: string) => paypalPayment(key, orderId, {
      status: 'CANCELED',
      cancels: [{ cancelAmount: 35.36, cancelReason: reason, canceledAt: new Date().toISOString(), cancelStatus: 'DONE' }],
    });
    const orderOf = (key: string) => (key === asyncKey ? asyncOwned : confirmClaimed).reservation.tossOrderId!;
    const toss = {
      confirmPayment: vi.fn(),
      queryPayment: vi.fn((key: string) => Promise.resolve(cancelled(key, orderOf(key)))),
      cancelPayment: vi.fn(),
    };
    const lease = {
      acquirePaymentConfirmLock: vi.fn().mockResolvedValue(true),
      refreshPaymentConfirmLock: vi.fn().mockResolvedValue(true),
      releasePaymentConfirmLock: vi.fn().mockResolvedValue(undefined),
    };
    const reconcile = finalization(toss);
    const sweep = new PaymentService(db, undefined, undefined, toss as never, undefined, undefined, lease as never);

    // The reconcile job of an async-owned row neither looks it up nor cancels it.
    await expect(reconcile.reconcileUnresolvedConfirm(reconcilePayload(asyncOwned.reservation.tossOrderId!, asyncKey)))
      .resolves.toEqual({ status: 'resolved', resolution: 'async_compensation_owned' });
    expect(toss.queryPayment).not.toHaveBeenCalled();

    // The sweep converges its own row and never adopts the confirm claim.
    await expect(sweep.recoverAsyncDoneCompensations()).resolves.toMatchObject({ cancelled: 1, attention: 0 });
    expect(toss.queryPayment).toHaveBeenCalledTimes(1);
    expect(toss.queryPayment).toHaveBeenCalledWith(asyncKey, expect.anything());

    // The claim is converged by its reconcile job only, then both paths are no-ops.
    await expect(reconcile.reconcileUnresolvedConfirm(reconcilePayload(confirmClaimed.reservation.tossOrderId!, claimKey)))
      .resolves.toEqual({ status: 'resolved', resolution: 'compensated' });
    await expect(reconcile.reconcileUnresolvedConfirm(reconcilePayload(asyncOwned.reservation.tossOrderId!, asyncKey)))
      .resolves.toEqual({ status: 'resolved', resolution: 'recorded' });
    await expect(sweep.recoverAsyncDoneCompensations()).resolves.toMatchObject({ checked: 0, attention: 0 });

    expect(toss.cancelPayment).not.toHaveBeenCalled();
    for (const [order, code] of [
      [asyncOwned, 'ASYNC_DONE_SEAT_UNAVAILABLE_CANCELLED'],
      [confirmClaimed, 'CONFIRM_APPROVAL_COMPENSATED'],
    ] as const) {
      expect(await db.select().from(payments).where(eq(payments.reservationId, order.reservation.id)))
        .toMatchObject([{ status: 'CANCELED', asyncStatus: 'compensation_cancelled' }]);
      expect((await db.select().from(reservations).where(eq(reservations.id, order.reservation.id)))[0]!.status)
        .toBe('FAILED');
      expect(await db.select().from(reservationPaymentFailureDiagnostics)
        .where(eq(reservationPaymentFailureDiagnostics.reservationId, order.reservation.id)))
        .toMatchObject([{ diagnosticKind: 'payment_compensated_cancel', diagnosticCode: code }]);
    }
  });

  it('keeps a claimed order unissuable while its cancel is in progress', async () => {
    const { userId, reservation } = await pendingOrder({
      showtimeAt: new Date('2099-01-01'),
      checkoutPaymentMethod: PAYPAL_CHECKOUT,
      providerChargeAmountMinor: 3536,
      admissionActiveUntilAt: new Date(Date.now() - 60_000),
    });
    const orderId = reservation.tossOrderId!;
    const paymentKey = `pay-${randomUUID()}`;
    const toss = {
      confirmPayment: vi.fn(),
      queryPayment: vi.fn().mockResolvedValue(paypalPayment(paymentKey, orderId)),
      // PayPal accepts the cancel asynchronously.
      cancelPayment: vi.fn().mockResolvedValue(paypalPayment(paymentKey, orderId, {
        cancels: [{ cancelStatus: 'IN_PROGRESS' }] })),
    };
    const service = finalization(toss);
    await endClientWindows(reservation.id);

    await expect(service.reconcileUnresolvedConfirm(reconcilePayload(orderId, paymentKey)))
      .resolves.toMatchObject({ status: 'retry', reason: 'compensation_cancel_pending' });
    expect(await db.select().from(payments).where(eq(payments.reservationId, reservation.id)))
      .toMatchObject([{ paymentKey, status: 'DONE', asyncStatus: 'cancel_pending' }]);

    // A late client confirm cannot issue the claimed approval.
    await expect(service.confirmAndCreateReservation(
      { paymentKey, orderId, provider: 'PAYPAL', providerChargeAmount: '35.36' }, userId,
    )).rejects.toBeInstanceOf(ConflictException);
    // The next run sees the cancel in progress and does not send another.
    toss.queryPayment.mockResolvedValue(paypalPayment(paymentKey, orderId, { cancels: [{ cancelStatus: 'IN_PROGRESS' }] }));
    await expect(service.reconcileUnresolvedConfirm(reconcilePayload(orderId, paymentKey)))
      .resolves.toMatchObject({ status: 'retry', reason: 'provider_cancel_in_progress' });
    expect(toss.cancelPayment).toHaveBeenCalledOnce();
    expect(toss.confirmPayment).not.toHaveBeenCalled();
    expect(await db.select().from(ticketItems).where(eq(ticketItems.reservationId, reservation.id))).toHaveLength(0);
  });
});

import { randomUUID } from 'node:crypto';
import { ProviderChargeQuoteService } from '../src/modules/payment/provider-charge-quote.service.js';
import { ConfigService } from '@nestjs/config';
import { ConflictException } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import type { StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DrizzleDB } from '../src/database/drizzle.provider.js';
import * as schema from '../src/database/schema/index.js';
import { finalizeReservationAddons, releaseUnboundAddonHolds, reservationAddonTotal, selectAddonHoldsForOrder } from '../src/database/booking-addon-inventory.js';
import { BookingAddonsService, type AddonActor } from '../src/modules/booking-addons/booking-addons.service.js';
import { ReservationFinalizationService } from '../src/modules/reservation/reservation-finalization.service.js';
import { PaymentService } from '../src/modules/payment/payment.service.js';
import { EscrowDeliveryStore } from '../src/modules/payment/escrow-delivery.store.js';
import type { EscrowDeliveryService } from '../src/modules/payment/escrow-delivery.service.js';
import { RefundCancelRetryWorker } from '../src/modules/jobs/refund-cancel-retry.worker.js';
import { ReservationService } from '../src/modules/reservation/reservation.service.js';
import { HistoricalSeatCancellationFixture } from './helpers/historical-seat-cancellation.js';
import type { PrepareReservationRequest } from '@grabit/shared';
import { restoreCancellationPendingBenefitEntitlements } from '../src/database/benefit-entitlement-restoration.js';
import { PaymentCancellationFinalizerService } from '../src/modules/cancellation/payment-cancellation-finalizer.service.js';
import { RefundService } from '../src/modules/refund/refund.service.js';
import { BenefitRunnerService } from '../src/modules/admin/benefit-runner.service.js';
import { AdminBookingService } from '../src/modules/admin/admin-booking.service.js';
import { FinanceLedgerService } from '../src/modules/admin/finance-ledger.service.js';
import { AdminService } from '../src/modules/admin/admin.service.js';
import { startPostgresContainer } from './helpers/postgres-container.js';
import { createPostgresPoolCleanup } from './helpers/postgres-pool-cleanup.js';

const copy = Object.fromEntries(['ko', 'en', 'zh-CN', 'th'].map((lang) => [lang, { name: 'PHOTO 2:1 add-on', description: 'Paid option' }])) as never;
const seat = (number: number, tierName = 'SVIP') => ({ seatId: `A-${number}`, seatKey: `1F:A-${number}`, floorKey: '1F', floorLabel: '1층', tierName, row: 'A', number: String(number), price: 380000 });

// All writes target this disposable container. Never reads DATABASE_URL or production credentials.
describe('Paid addon inventory — real PostgreSQL contention and payment boundaries', () => {
  let container: StartedTestContainer;
  let pool: Pool;
  let closePool: (() => Promise<void>) | undefined;
  let db: DrizzleDB;
  beforeAll(async () => {
    const pg = await startPostgresContainer({ database: 'booking_addons_test' });
    container = pg.container;
    pool = new Pool({ host: pg.host, port: pg.port, database: 'booking_addons_test', user: 'postgres', password: 'test', max: 16 });
    closePool = createPostgresPoolCleanup(pool);
    db = drizzle(pool, { schema });
    await migrate(db, { migrationsFolder: 'src/database/migrations' });
  }, 120000);
  afterAll(async () => { await closePool?.(); await container?.stop(); });

  async function fixture(capacity = 1, count = 2, maxPerTicket = 1) {
    const [performance] = await db.insert(schema.performances).values({ title: randomUUID(), genre: 'artist_celebrity',
      ageRating: '만 15세 이상', startDate: new Date('2099-01-01'), endDate: new Date('2099-01-02'),
      status: 'upcoming', publishState: 'draft' }).returning();
    const [showtime] = await db.insert(schema.showtimes).values({ performanceId: performance!.id, dateTime: new Date('2099-01-01') }).returning();
    await db.insert(schema.priceTiers).values({ performanceId: performance!.id, tierName: 'SVIP', price: 380000 });
    await db.insert(schema.seatMaps).values({ performanceId: performance!.id, floorKey: '1F', svgUrl: 'https://example.test/map.svg',
      seatConfig: { tiers: [{ tierName: 'SVIP', seatIds: Array.from({ length: count }, (_, i) => `A-${i + 1}`) }, { tierName: 'VIP', seatIds: ['B-1'] }] } });
    const actors: AddonActor[] = [];
    const locks = new Map<string, string[]>();
    for (let i = 0; i < count; i++) {
      const [user] = await db.insert(schema.users).values({ email: `${randomUUID()}@example.test`, name: 'Addon test',
        phone: '+821000000000', gender: 'unspecified', birthDate: '1990-01-01', role: 'admin', isEmailVerified: true, isPhoneVerified: true }).returning();
      actors.push({ id: user!.id, role: 'admin', adminCapabilityBundle: null, adminCapabilities: [], isEmailVerified: true, isPhoneVerified: true });
      locks.set(user!.id, [seat(i + 1).seatKey, '1F:B-1']);
    }
    const booking = {
      assertShowtimeBookingOpen: vi.fn().mockResolvedValue(undefined),
      assertOwnedSeatLocks: vi.fn(async (userId: string, _showtimeId: string, keys: string[]) => {
        if (!keys.every((key) => locks.get(userId)?.includes(key))) throw new ConflictException('Seat lock expired');
      }),
      getMyLocks: vi.fn(async (userId: string) => ({ seatIds: locks.get(userId) ?? [], expiresAt: Date.now() + 600000 })),
      setOwnedSeatLockTtl: vi.fn().mockResolvedValue(undefined),
    };
    const gateway = { publishAddonStockChanged: vi.fn().mockResolvedValue(true), broadcastSeatUpdate: vi.fn() };
    const service = new BookingAddonsService(db, booking as never, gateway as never, { assertBookingEnabled: vi.fn() } as never);
    const snapshot = await service.save(showtime!.id, { identity: 'photo', displayCopy: copy, price: 150000,
      capacity, maxPerTicket, eligibleTierNames: ['SVIP'], active: true, sortOrder: 0 }, actors[0]!);
    return { service, gateway, booking, actors, locks, performanceId: performance!.id, showtimeId: showtime!.id, addonId: snapshot.addons[0]!.id };
  }
  async function pending(f: Awaited<ReturnType<typeof fixture>>, index: number, bundled = true, price = seat(index + 1).price) {
    const [order] = await db.insert(schema.reservations).values({ userId: f.actors[index]!.id, showtimeId: f.showtimeId,
      reservationNumber: randomUUID().slice(0, 28), tossOrderId: randomUUID(), totalAmount: price + 2000 + (bundled ? 150000 : 0), addonAmount: bundled ? 150000 : 0,
      paymentDeadlineAt: new Date(Date.now() + 420000), cancelDeadline: new Date('2098-12-31') }).returning();
    const selections = [{ addonId: f.addonId, seatKey: seat(index + 1).seatKey }];
    await db.insert(schema.reservationSeats).values({ reservationId: order!.id, seatId: seat(index + 1).seatKey,
      tierName: 'SVIP', price, row: 'A', number: String(index + 1) });
    if (bundled) await db.transaction((tx) => selectAddonHoldsForOrder(tx, { userId: f.actors[index]!.id, showtimeId: f.showtimeId,
      selections, seats: [seat(index + 1)], reservationId: order!.id, expectedTotal: 150000 }));
    return order!;
  }
  async function issue(order: typeof schema.reservations.$inferSelect, index: number, price = seat(index + 1).price) {
    return db.transaction(async (tx) => {
      await tx.update(schema.reservations).set({ status: 'CONFIRMED' }).where(eq(schema.reservations.id, order.id));
      const [payment] = await tx.insert(schema.payments).values({ reservationId: order.id, paymentKey: randomUUID(),
        tossOrderId: order.tossOrderId!, method: 'CARD', amount: order.totalAmount, status: 'DONE', paidAt: new Date() }).returning();
      const [ticket] = await tx.insert(schema.ticketItems).values({ ...seat(index + 1), price, reservationId: order.id,
        paymentId: payment!.id, showtimeId: order.showtimeId }).returning();
      await finalizeReservationAddons(tx, order.id);
      return ticket!;
    });
  }

  function holderCheckout(f: Awaited<ReturnType<typeof fixture>>, ticket: typeof schema.ticketItems.$inferSelect, unitIndex = 1,
    escrow?: EscrowDeliveryService) {
    const now = new Date().toISOString();
    const input: PrepareReservationRequest = { orderId: `GRP-${randomUUID()}`, showtimeId: f.showtimeId,
      addonTicketItemId: ticket.id, seats: [], addons: [{ addonId: f.addonId, seatKey: ticket.seatKey, unitIndex }], amount: 150000,
      paymentMethod: { method: 'CARD', provider: 'CARD', currency: 'KRW' },
      consentItems: [{ key: 'terms', accepted: true, version: 'test', language: 'ko', sourceFlow: 'booking' }],
      queueAdmission: { queueSessionId: 'holder', admissionToken: 'cookie-bound', refreshFamilyId: 'browser', deviceSlotKey: 'browser',
        admittedAt: now, activeUntilAt: now, reentryGraceUntilAt: now }, paymentDeadlineAt: now,
      bookingPolicy: { maxTicketsPerOrder: 4, cancellationChangePolicy: 'CANCEL_ONLY', sameGradeChangeEnabled: false,
        paymentWindowMinutes: 7, seatHoldMinutes: 10 } };
    const locks = { acquirePaymentConfirmLock: async () => true, refreshPaymentConfirmLock: async () => true,
      releasePaymentConfirmLock: vi.fn().mockResolvedValue(undefined), markPaymentConfirmAttempted: vi.fn() };
    const provider = { confirmPayment: vi.fn(async ({ paymentKey, orderId, amount }) => ({
      paymentKey, orderId, status: 'DONE', currency: 'KRW', method: '카드', totalAmount: amount, approvedAt: now })) };
    const fx = new ProviderChargeQuoteService(new ConfigService({
      NODE_ENV: 'test', PAYPAL_CHECKOUT_ENABLED: 'false', ALIPAY_CHECKOUT_ENABLED: 'true', PAYPAL_KRW_USD_RATE: '0.0007',
      TOSS_FOREIGN_EASY_PAY_SECRET_KEY: 'isolated-local-fixture',
    }));
    const finalizer = new ReservationFinalizationService(db, provider as never, locks as never, f.gateway as never, undefined, fx,
      undefined, undefined, escrow);
    const checkout = new ReservationService(db, provider as never, f.booking as never, f.gateway as never,
      { assertBookingEnabled: vi.fn() } as never, { assertRequiredConsents: vi.fn(), captureConsent: vi.fn() } as never,
      undefined, finalizer, fx);
    return { input, checkout, provider, locks, fx };
  }

  it.each(['sync', 'async'])('charges only the add-on and attaches it once to the existing seat (%s)', async (mode) => {
    const f = await fixture(1);
    const original = await pending(f, 0, false);
    const ticket = await issue(original, 0);
    const store = new EscrowDeliveryStore(db);
    const escrow = { onDigitalItemsIssued: vi.fn((paymentId: string) => store.readOrder(paymentId)) };
    const { input, checkout, provider, locks, fx } = holderCheckout(f, ticket, 1, escrow as never);
    if (mode === 'async') {
      await db.insert(schema.bookingPolicies).values({ performanceId: f.performanceId, allowedPaymentMethods: ['CARD', 'FOREIGN_EASY_PAY'] });
      input.paymentMethod = { method: 'FOREIGN_EASY_PAY', provider: 'ALIPAY_PLUS', currency: 'USD', pendingUrlRequired: true };
    }
    const actor = f.actors[0]!;
    expect((await f.service.ticketOptions(ticket.id, actor)).offers[0]).toMatchObject({ available: 1, remainingUnits: [1] });
    await expect(checkout.prepareReservation({ ...input, amount: 1 }, actor)).rejects.toThrow('금액');
    const prepared = await checkout.prepareReservation(input, actor);
    expect(await checkout.prepareReservation(input, actor)).toMatchObject({ reservationId: prepared.reservationId });
    expect(f.booking.assertOwnedSeatLocks).not.toHaveBeenCalled();
    expect((await f.service.ticketOptions(ticket.id, actor)).offers[0]).toMatchObject({ available: 0, remainingUnits: [] });
    const pay = { paymentKey: randomUUID(), orderId: input.orderId, amount: 150000 };
    if (mode === 'sync') {
      for (let n = 0; n < 2; n++) {
        const receipt = await checkout.confirmAndCreateReservation(pay, actor);
        expect(receipt).toMatchObject({ addonTicketItemId: ticket.id, addonParentReservationId: original.id,
          totalAmount: 150000, status: 'CONFIRMED', seats: [], ticketItems: [] });
      }
      expect(provider.confirmPayment).toHaveBeenCalledTimes(1);
    } else {
      expect(prepared.providerChargeQuote?.amountDecimal).toBe('105.00');
      const service = new PaymentService(db, f.gateway as never, undefined, undefined, fx, undefined, locks as never, undefined, escrow as never);
      const payload = { eventType: 'PAYMENT_STATUS_CHANGED', data: { paymentKey: pay.paymentKey, orderId: pay.orderId, status: 'DONE',
        provider: 'ALIPAY_PLUS' as const, easyPay: 'ALIPAY', method: 'FOREIGN_EASY_PAY', currency: 'USD', totalAmount: 105 } };
      for (let n = 0; n < 2; n++) await service.upsertAsyncPaymentProgress({ ...payload, eventId: randomUUID() }, 'DONE', 'payment_status_changed:done');
    }
    const [child] = await db.select().from(schema.payments).where(eq(schema.payments.reservationId, prepared.reservationId));
    expect(escrow.onDigitalItemsIssued).toHaveBeenCalledExactlyOnceWith(child!.id);
    if (mode === 'sync') {
      const [entitlement] = await db.select().from(schema.ticketBenefitEntitlements)
        .where(eq(schema.ticketBenefitEntitlements.ticketItemId, ticket.id));
      expect(await escrow.onDigitalItemsIssued.mock.results[0]!.value).toMatchObject({ hold: null, receivedAt: entitlement!.createdAt });
      const claim = await store.claim(child!.id, child!.paidAt!, true, false);
      const send = vi.fn();
      await db.transaction(async tx => {
        await tx.execute(sql`SELECT id FROM reservations WHERE id = ${original.id} FOR UPDATE`);
        expect(await store.submitUnderOrderLock(child!.id, claim!.claimToken, send))
          .toMatchObject({ outcome: 'retry', reason: 'ORDER_OR_CLAIM_BUSY' });
      });
      expect(send).not.toHaveBeenCalled();
    }
    const receipt = await checkout.getReservationDetail(original.id, actor.id);
    expect(receipt).toMatchObject({ totalAmount: 382000, ticketAddonAccess: [{ ticketItemId: ticket.id, hasOrders: true }],
      ticketItems: [{ id: ticket.id, benefitEntitlements: [{ source: 'purchase', state: 'active' }] }] });
    expect(await checkout.getMyReservations(actor.id)).toHaveLength(1);
    const admin = new AdminBookingService(db, f.gateway as never, {} as never);
    for (const filters of [{}, { seatTier: 'SVIP' }, { floorKey: '1F', seatQuery: 'A-1' }]) {
      const bookings = await admin.getBookings({ showtimeId: f.showtimeId, ...filters });
      expect(bookings.stats.totalRevenue).toBe(532000);
      expect(bookings.tierStats).toEqual(expect.arrayContaining([expect.objectContaining({
        tierName: 'SVIP', soldSeats: 1, activeRevenue: 532000,
      })]));
    }
    const childOnly = await admin.getBookings({ showtimeId: f.showtimeId, search: input.orderId });
    expect(childOnly.stats.totalRevenue).toBe(150000);
    expect(childOnly.tierStats.find(row => row.tierName === 'SVIP')).toMatchObject({ soldSeats: 0, activeRevenue: 150000 });
    const ledgerDate = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
    const ledger = await new FinanceLedgerService(db, {} as never, {} as never).getLedger({ eventId: f.performanceId,
      showtimeId: f.showtimeId, dateFrom: ledgerDate, dateTo: ledgerDate, dateBasis: 'paid_at', asOf: new Date().toISOString(),
      includeProvider: 'false', providerDateBasis: 'paidOutDate' });
    expect(ledger.summary).toMatchObject({ remainingTicketKrw: 532000, activeTicketPriceKrw: 380000, activeAddonKrw: 150000, activeBookingFeeKrw: 2000 });
    expect(ledger.rows.find(row => row.addonTicketItemId === ticket.id)).toMatchObject({
      remainingTicketKrw: 150000, activeTicketPriceKrw: 0, activeAddonKrw: 150000, activeBookingFeeKrw: 0,
      originalOrderKrw: 150000, retainedServiceFeeKrw: 0, tickets: [],
    });
    expect(await db.select().from(schema.tickets).where(eq(schema.tickets.reservationId, prepared.reservationId))).toHaveLength(0);
    expect((await f.service.snapshot(f.showtimeId, actor)).addons[0]).toMatchObject({ available: 0, sold: 1 });
    await expect(checkout.prepareReservation({ ...input, orderId: randomUUID() }, actor)).rejects.toThrow('이미 구매');
  });

  it('preserves a two-unit payment in progress and sells only units 3 and 4 after raising the ticket limit', async () => {
    const f = await fixture(10, 1, 2);
    const actor = f.actors[0]!;
    const ticket = await issue(await pending(f, 0, false), 0);
    const { input, checkout } = holderCheckout(f, ticket);
    const pair = (first: number) => ({
      ...input, orderId: randomUUID(), amount: 300000,
      addons: [first, first + 1].map(unitIndex => ({ addonId: f.addonId, seatKey: ticket.seatKey, unitIndex })),
    });
    const originalPair = pair(1);
    const prepared = await checkout.prepareReservation(originalPair, actor);
    await f.service.save(f.showtimeId, { identity: 'photo', displayCopy: copy, price: 150000, capacity: 10,
      maxPerTicket: 4, eligibleTierNames: ['SVIP'], active: true, sortOrder: 0 }, actor);
    expect((await checkout.prepareReservation(originalPair, actor)).reservationId).toBe(prepared.reservationId);
    const confirm = (order: typeof originalPair) => checkout.confirmAndCreateReservation({
      paymentKey: randomUUID(), orderId: order.orderId, amount: order.amount,
    }, actor);
    await confirm(originalPair);
    expect((await f.service.ticketOptions(ticket.id, actor)).offers[0]?.remainingUnits).toEqual([3, 4]);
    const topUp = pair(3);
    await checkout.prepareReservation(topUp, actor);
    await confirm(topUp);
    expect((await f.service.ticketOptions(ticket.id, actor)).offers[0]?.remainingUnits).toEqual([]);
  });

  it('checks the issued ticket again when an approval races with entry, and compensates only the add-on', async () => {
    const f = await fixture(1);
    const actor = f.actors[0]!;
    const original = await pending(f, 0, false);
    const ticket = await issue(original, 0);
    const { input, checkout, provider } = holderCheckout(f, ticket);
    const child = await checkout.prepareReservation(input, actor);
    const key = randomUUID();
    provider.confirmPayment.mockImplementationOnce(async () => {
      await db.update(schema.ticketItems).set({ admissionState: 'entered' }).where(eq(schema.ticketItems.id, ticket.id));
      return { paymentKey: key, orderId: input.orderId, status: 'DONE', currency: 'KRW', method: '카드',
        totalAmount: input.amount, approvedAt: new Date().toISOString() };
    });
    const cancel = vi.fn().mockResolvedValue({ paymentKey: key, orderId: input.orderId, status: 'CANCELED',
      currency: 'KRW', totalAmount: input.amount, balanceAmount: 0, cancels: [{ cancelStatus: 'DONE' }] });
    Object.assign(provider, { cancelPayment: cancel });
    await expect(checkout.confirmAndCreateReservation({ paymentKey: key, orderId: input.orderId, amount: input.amount }, actor)).rejects.toThrow();
    expect(cancel.mock.calls.map(args => args[0])).toEqual([key]);
    expect(await db.select().from(schema.payments).where(eq(schema.payments.reservationId, original.id))).toMatchObject([{ status: 'DONE', amount: 382000 }]);
    expect(await db.select().from(schema.payments).where(eq(schema.payments.reservationId, child.reservationId))).toMatchObject([{ status: 'CANCELED' }]);
    expect(await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, ticket.id))).toHaveLength(0);
  });

  it('protects ownership, tier, the original purchased slot and the ticket status at prepare', async () => {
    const f = await fixture(4, 2, 2);
    const actor = f.actors[0]!;
    await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, actor);
    const ticket = await issue(await pending(f, 0), 0);
    const { input, checkout } = holderCheckout(f, ticket);
    expect((await f.service.ticketOptions(ticket.id, actor)).offers[0]?.remainingUnits).toEqual([2]);
    await expect(checkout.prepareReservation(input, f.actors[1]!)).rejects.toThrow('티켓을 찾을');
    await expect(checkout.prepareReservation(input, actor)).rejects.toThrow('이미 구매');
    const next = holderCheckout(f, ticket, 2).input;
    await db.update(schema.ticketItems).set({ tierName: 'VIP' }).where(eq(schema.ticketItems.id, ticket.id));
    await expect(checkout.prepareReservation(next, actor)).rejects.toThrow('등급');
    await db.update(schema.ticketItems).set({ tierName: 'SVIP', admissionState: 'entered' }).where(eq(schema.ticketItems.id, ticket.id));
    await expect(checkout.prepareReservation(next, actor)).rejects.toThrow('추가할 수 없습니다');
    await db.update(schema.ticketItems).set({ admissionState: 'not_entered', status: 'cancellation_pending' }).where(eq(schema.ticketItems.id, ticket.id));
    await expect(checkout.prepareReservation(next, actor)).rejects.toThrow('추가할 수 없습니다');
    await db.update(schema.ticketItems).set({ status: 'active' }).where(eq(schema.ticketItems.id, ticket.id));
    await db.update(schema.showtimes).set({ dateTime: new Date(Date.now() - 1000) }).where(eq(schema.showtimes.id, f.showtimeId));
    await expect(checkout.prepareReservation(next, actor)).rejects.toThrow();
  });

  it('serializes two holders competing for the last unit and restores it after an unpaid order ends', async () => {
    const f = await fixture(1);
    const requests = await Promise.all(f.actors.map(async (actor, i) => {
      const ticket = await issue(await pending(f, i, false), i);
      return { actor, ...holderCheckout(f, ticket) };
    }));
    const results = await Promise.allSettled(requests.map(r => r.checkout.prepareReservation(r.input, r.actor)));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const winner = results.findIndex(r => r.status === 'fulfilled');
    const order = results[winner] as PromiseFulfilledResult<{ reservationId: string }>;
    await requests[winner]!.checkout.cancelPendingReservation(order.value.reservationId, requests[winner]!.actor.id);
    const other = requests[1-winner]!;
    await expect(other.checkout.prepareReservation(other.input, other.actor)).resolves.toMatchObject({ orderId: other.input.orderId });
  });

  it.each([
    { price: 380000, scope: 'seat', daysToShow: 20, daysBooked: 0, originalRefund: 382000, childRefund: 150000 },
    { price: 380000, scope: 'reservation', daysToShow: 20, daysBooked: 0, originalRefund: 382000, childRefund: 150000 },
    { price: 380000, scope: 'seat', daysToShow: 20, daysBooked: 12, originalRefund: 376000, childRefund: 150000 },
    { price: 380000, scope: 'reservation', daysToShow: 8, daysBooked: 12, originalRefund: 342000, childRefund: 135000 },
    { price: 0, scope: 'seat', daysToShow: 8, daysBooked: 12, originalRefund: 0, childRefund: 135000 },
    { price: 3000, scope: 'seat', daysToShow: 20, daysBooked: 12, originalRefund: 0, childRefund: 149000 },
  ])('refunds the supplemental charge via its own PG key ($scope, ticket $price, D-$daysToShow, booked $daysBooked days ago)', async sample => {
    const f = await fixture(1);
    const actor = f.actors[0]!;
    const original = await pending(f, 0, false, sample.price);
    const ticket = await issue(original, 0, sample.price);
    await db.update(schema.reservations).set({ fixedCancellationFee: true }).where(eq(schema.reservations.id, original.id));
    const day = 86_400_000;
    await db.update(schema.showtimes).set({ dateTime: new Date(Date.now() + sample.daysToShow * day) }).where(eq(schema.showtimes.id, f.showtimeId));
    await db.update(schema.payments).set({ paidAt: new Date(Date.now() - sample.daysBooked * day) }).where(eq(schema.payments.id, ticket.paymentId));
    await db.insert(schema.seatInventories).values({ showtimeId: f.showtimeId, seatId: ticket.seatId,
      seatKey: ticket.seatKey, floorKey: ticket.floorKey, status: 'sold' });
    const { input, checkout } = holderCheckout(f, ticket);
    const child = await checkout.prepareReservation(input, actor);
    const childKey = randomUUID();
    await checkout.confirmAndCreateReservation({ paymentKey: childKey, orderId: input.orderId, amount: input.amount }, actor);
    const amounts = (key: string) => key === childKey ? 150000 : original.totalAmount;
    const expectedRefund = (key: string) => key === childKey ? sample.childRefund : sample.originalRefund;
    const provider = { queryPayment: vi.fn(async (key: string) => ({ status: 'DONE', totalAmount: amounts(key), balanceAmount: amounts(key), isPartialCancelable: true })),
      cancelPayment: vi.fn(async (key: string, reason: string, options: { cancelAmount?: number }) => {
        const amount = options.cancelAmount ?? amounts(key);
        expect(amount).toBe(expectedRefund(key));
        return { paymentKey: key, status: amount === amounts(key) ? 'CANCELED' : 'PARTIAL_CANCELED', currency: 'KRW',
          totalAmount: amounts(key), balanceAmount: amounts(key) - amount,
          cancels: [{ cancelReason: reason, cancelAmount: amount, cancelStatus: 'DONE', transactionKey: randomUUID() }] };
      }) };
    const boss = { isAvailable: true, send: vi.fn().mockResolvedValue(null) };
    const finalizer = new PaymentCancellationFinalizerService(db, boss as never);
    const refunds = new RefundService(db, provider as never, finalizer);
    await expect(refunds.getRefundPreview(child.reservationId, actor.id)).rejects.toThrow('원래 티켓 예매');
    await expect(refunds.requestRefund(child.reservationId, actor.id, 'add-on only')).rejects.toThrow('원래 티켓 예매');
    await expect(refunds.requestAdminRefund(child.reservationId, actor.id, 'add-on only', { fullRefundOverride: true }))
      .rejects.toThrow('원래 티켓 예매');
    expect(provider.cancelPayment).not.toHaveBeenCalled();
    if (sample.scope === 'seat') {
      const service = new HistoricalSeatCancellationFixture(db, provider as never, f.booking as never, f.gateway as never,
        {} as never, {} as never, undefined, undefined, undefined, finalizer);
      await service.cancelTicketItem(original.id, ticket.id, actor.id, 'cancel ticket');
    } else {
      const preview = await refunds.getRefundPreview(original.id, actor.id);
      expect(preview.buyerSummary).toMatchObject({ refundableAmount: sample.originalRefund + sample.childRefund,
        charges: [{ refundableAmount: sample.childRefund, products: [{ quantity: 1, displayCopy: copy }] }] });
      await refunds.requestRefund(original.id, actor.id, 'cancel ticket', {
        expectedBuyerQuoteVersion: preview.buyerSummary!.version, expectedRefundableAmount: sample.originalRefund,
      });
      const detail = await checkout.getReservationDetail(original.id, actor.id);
      expect(detail).toMatchObject({ ticketRefundAmount: sample.originalRefund,
        addonRefundReceipts: [{ status: 'requested', refundableAmount: sample.childRefund }] });
    }
    const [refund] = await db.select().from(schema.refunds).where(eq(schema.refunds.reservationId, child.reservationId));
    expect(refund).toMatchObject({ status: 'requested', providerMetadata: { cancellationQuote: { refundableAmount: sample.childRefund } } });
    expect(boss.send).toHaveBeenCalledWith('refund-cancel-retry', { refundId: refund!.id, attempt: 1 }, { singletonKey: refund!.id });
    const sales = await new AdminBookingService(db, f.gateway as never, {} as never).getBookings({ showtimeId: f.showtimeId });
    expect(sales.stats.totalRevenue).toBe(0);
    expect(sales.tierStats.find(row => row.tierName === 'SVIP')).toMatchObject({ soldSeats: 0, activeRevenue: 0, cancelledSeats: 1 });
    expect((await f.service.snapshot(f.showtimeId, actor)).addons[0]?.available).toBe(0);
    const worker = new RefundCancelRetryWorker(db, provider as never, finalizer, boss as never);
    await worker.handleJob({ refundId: refund!.id, attempt: 1 });
    await worker.handleJob({ refundId: refund!.id, attempt: 1 });
    const [parentPayment] = await db.select().from(schema.payments).where(eq(schema.payments.id, ticket.paymentId));
    expect(provider.cancelPayment.mock.calls.map(([key]) => key)).toEqual(sample.originalRefund === 0 ? [childKey] : [parentPayment!.paymentKey, childKey]);
    expect((await f.service.ticketOptions(ticket.id, actor)).orders[0]).toMatchObject({ status: 'CANCELLED', refundStatus: 'completed', refundableAmount: sample.childRefund });
    if (sample.scope === 'reservation') {
      expect((await checkout.getReservationDetail(original.id, actor.id)).addonRefundReceipts)
        .toMatchObject([{ status: 'completed', products: [{ quantity: 1 }], paymentMethod: expect.stringMatching(/^(카드|CARD)$/), paymentCurrency: 'KRW' }]);
    }
    expect((await f.service.snapshot(f.showtimeId, actor)).addons[0]?.available).toBe(1);
  });

  it('rejects an obsolete total when another top-up is paid after preview, before revoking the ticket', async () => {
    const f = await fixture(4, 1, 4);
    const actor = f.actors[0]!;
    const original = await pending(f, 0, false);
    const ticket = await issue(original, 0);
    const { input, checkout } = holderCheckout(f, ticket);
    const provider = { queryPayment: vi.fn().mockResolvedValue({ totalAmount: original.totalAmount,
      balanceAmount: original.totalAmount, isPartialCancelable: true }), cancelPayment: vi.fn() };
    const service = new RefundService(db, provider as never, new PaymentCancellationFinalizerService(db));
    const preview = async () => (await service.getRefundPreview(original.id, actor.id)).buyerSummary!;
    await checkout.prepareReservation(input, actor);
    const first = await preview();
    expect(first.charges).toEqual([]);
    await checkout.confirmAndCreateReservation({ paymentKey: randomUUID(), orderId: input.orderId, amount: input.amount }, actor);
    const second = await preview();
    const pair = { ...input, orderId: randomUUID(), amount: 300000,
      addons: [2, 3].map(unitIndex => ({ addonId: f.addonId, seatKey: ticket.seatKey, unitIndex })) };
    await checkout.prepareReservation(pair, actor);
    expect(await preview()).toEqual(second);
    await checkout.confirmAndCreateReservation({ paymentKey: randomUUID(), orderId: pair.orderId, amount: pair.amount }, actor);
    const latest = await preview();
    expect(latest.charges).toMatchObject([{ paidAmount: 150000, products: [{ quantity: 1 }] },
      { paidAmount: 300000, products: [{ quantity: 2 }] }]);
    expect(latest.refundableAmount).toBe(first.refundableAmount + 450000);
    await expect(service.requestRefund(original.id, actor.id, 'cancel', { expectedBuyerQuoteVersion: second.version }))
      .rejects.toThrow('환불 금액이 변경');
    expect(provider.cancelPayment).not.toHaveBeenCalled();
    expect(await db.select().from(schema.refunds).where(eq(schema.refunds.reservationId, original.id))).toHaveLength(0);
    expect(await db.select().from(schema.ticketItems).where(eq(schema.ticketItems.id, ticket.id))).toMatchObject([{ status: 'active' }]);
  });

  it('awards the last unit to exactly one of 20 simultaneous buyers', async () => {
    const f = await fixture(1, 20);
    const results = await Promise.allSettled(f.actors.map((actor, i) => f.service.setHold(f.showtimeId, f.addonId, seat(i + 1).seatKey, true, actor)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(19);
    expect((await f.service.snapshot(f.showtimeId, f.actors[0]!)).addons[0]).toMatchObject({ available: 0, held: 1, sold: 0 });
  });
  it('is idempotent on selection retry and immediately restores a deselected unit', async () => {
    const f = await fixture(); const actor = f.actors[0]!;
    await Promise.all([1, 2, 3].map(() => f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, actor)));
    expect((await f.service.snapshot(f.showtimeId, actor)).selections).toHaveLength(1);
    await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, false, actor);
    expect((await f.service.snapshot(f.showtimeId, actor)).addons[0]?.available).toBe(1);
    const event = f.gateway.publishAddonStockChanged.mock.calls.at(-1)?.[1];
    expect(event).toMatchObject({ showtimeId: f.showtimeId, revision: expect.any(Number), stocks: [{ id: f.addonId, available: 1, held: 0 }] });
    expect(JSON.stringify(event)).not.toContain(actor.id);
    expect(JSON.stringify(event)).not.toContain(seat(1).seatKey);
  });
  it('rejects an ineligible tier or another buyer’s seat without consuming stock', async () => {
    const f = await fixture();
    await expect(f.service.setHold(f.showtimeId, f.addonId, '1F:B-1', true, f.actors[0]!)).rejects.toThrow();
    await expect(f.service.setHold(f.showtimeId, f.addonId, seat(2).seatKey, true, f.actors[0]!)).rejects.toThrow();
    expect((await f.service.snapshot(f.showtimeId, f.actors[0]!)).addons[0]?.available).toBe(1);
  });
  it('releases an expired unbound hold but keeps a pending payment allocation past its original TTL', async () => {
    const f = await fixture();
    await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, f.actors[0]!);
    await db.execute(sql`UPDATE booking_addon_holds SET expires_at = now() - interval '1 minute' WHERE addon_id = ${f.addonId}`);
    await f.service.setHold(f.showtimeId, f.addonId, seat(2).seatKey, true, f.actors[1]!);
    const order = await pending(f, 1);
    await db.execute(sql`UPDATE booking_addon_holds SET expires_at = now() - interval '1 minute' WHERE reservation_id = ${order.id}`);
    await expect(f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, f.actors[0]!)).rejects.toThrow();
    await releaseUnboundAddonHolds(db, f.actors[1]!.id, f.showtimeId, seat(2).seatKey);
    expect(await reservationAddonTotal(db, order.id)).toBe(150000);
    expect((await f.service.snapshot(f.showtimeId, f.actors[0]!)).addons[0]?.available).toBe(0);
  });
  it('binds exact selections, issues one paid entitlement and restores stock only after ticket cancellation', async () => {
    const f = await fixture();
    await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, f.actors[0]!);
    const order = await pending(f, 0);
    await expect(reservationAddonTotal(db, order.id, [])).rejects.toThrow();
    const ticket = await issue(order, 0);
    await db.transaction((tx) => finalizeReservationAddons(tx, order.id));
    expect(await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, ticket.id)))
      .toMatchObject([{ source: 'purchase', benefitKind: 'paid', state: 'active' }]);
    expect((await db.select().from(schema.ticketItems).where(eq(schema.ticketItems.id, ticket.id)))[0]?.addonAmount).toBe(150000);
    await db.update(schema.ticketItems).set({ status: 'cancellation_pending' }).where(eq(schema.ticketItems.id, ticket.id));
    expect((await f.service.snapshot(f.showtimeId, f.actors[0]!)).addons[0]?.available).toBe(0);
    await db.update(schema.ticketItems).set({ status: 'cancelled' }).where(eq(schema.ticketItems.id, ticket.id));
    expect((await f.service.snapshot(f.showtimeId, f.actors[0]!)).addons[0]?.available).toBe(1);
  });
  it('refuses a late approval after a failed order’s unit was resold, rolling back its ticket', async () => {
    const f = await fixture();
    await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, f.actors[0]!);
    const first = await pending(f, 0);
    await db.update(schema.reservations).set({ status: 'FAILED' }).where(eq(schema.reservations.id, first.id));
    await f.service.setHold(f.showtimeId, f.addonId, seat(2).seatKey, true, f.actors[1]!);
    const second = await pending(f, 1);
    await issue(second, 1);
    await expect(issue(first, 0)).rejects.toThrow('재고');
    expect(await db.select().from(schema.ticketItems).where(eq(schema.ticketItems.reservationId, first.id))).toHaveLength(0);
    expect((await db.select().from(schema.reservations).where(eq(schema.reservations.id, first.id)))[0]?.status).toBe('FAILED');
  });
  it('keeps draft stock private from ordinary buyers and restricted administrators', async () => {
    const f = await fixture();
    await expect(f.service.snapshot(f.showtimeId, { ...f.actors[0]!, role: 'user' })).rejects.toThrow();
    await expect(f.service.snapshot(f.showtimeId, { ...f.actors[0]!, adminCapabilityBundle: 'scanner' })).rejects.toThrow();
  });

  it.each([false, true])('removes an unused private performance with addon settings (unbound hold: %s)', async (hasHold) => {
    const f = await fixture(); const actor = f.actors[0]!;
    if (hasHold) await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, actor);
    const admin = new AdminService(db, { invalidatePerformance: vi.fn() } as never, { write: vi.fn() } as never);
    await admin.deletePerformance(f.performanceId, { actorUserId: actor.id });
    expect(await db.select().from(schema.bookingAddons).where(eq(schema.bookingAddons.id, f.addonId))).toHaveLength(0);
    expect(await db.select().from(schema.bookingAddonHolds).where(eq(schema.bookingAddonHolds.addonId, f.addonId))).toHaveLength(0);
  });

  it('preserves configured products and their bound allocations when a purchase prevents deletion', async () => {
    const f = await fixture(); const actor = f.actors[0]!;
    await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, actor);
    const order = await pending(f, 0);
    const admin = new AdminService(db, { invalidatePerformance: vi.fn() } as never, { write: vi.fn() } as never);
    await expect(admin.deletePerformance(f.performanceId, { actorUserId: actor.id })).rejects.toThrow('운영 이력');
    await expect(db.delete(schema.bookingAddons).where(eq(schema.bookingAddons.id, f.addonId))).rejects.toThrow();
    expect(await reservationAddonTotal(db, order.id)).toBe(150000);
  });

  it('removes addon settings when an unused showtime is removed from a retained performance', async () => {
    const f = await fixture(); const actor = f.actors[0]!;
    await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, actor);
    const [kept] = await db.insert(schema.showtimes).values({ performanceId: f.performanceId, dateTime: new Date('2099-01-02T06:00:00Z') }).returning();
    const admin = new AdminService(db, { invalidatePerformance: vi.fn() } as never, { write: vi.fn() } as never);
    await admin.updatePerformance(f.performanceId, { showtimes: [{ showtimeId: kept!.id, dateTime: '2099-01-02T15:00:00' }] }, { actorUserId: actor.id });
    expect(await db.select().from(schema.showtimes).where(eq(schema.showtimes.performanceId, f.performanceId))).toMatchObject([{ id: kept!.id }]);
    expect(await db.select().from(schema.bookingAddons).where(eq(schema.bookingAddons.id, f.addonId))).toHaveLength(0);
    expect(await db.select().from(schema.bookingAddonHolds).where(eq(schema.bookingAddonHolds.addonId, f.addonId))).toHaveLength(0);
  });

  it('allows releasing a held option after its product is paused but refuses a new selection', async () => {
    const f = await fixture(); const actor = f.actors[0]!;
    await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, actor);
    await f.service.save(f.showtimeId, { identity: 'photo', displayCopy: copy, price: 150000, capacity: 1,
      eligibleTierNames: ['SVIP'], active: false, sortOrder: 0 }, actor);
    await expect(f.service.setHold(f.showtimeId, f.addonId, seat(2).seatKey, true, f.actors[1]!)).rejects.toThrow();
    const released = await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, false, actor);
    expect(released.selections).toHaveLength(0);
    expect(released.addons[0]).toMatchObject({ available: 1, active: false });
  });

  it('prepares and resumes the combined checkout atomically, rejecting changed selections and already-bound holds', async () => {
    const f = await fixture();
    const actor = f.actors[0]!;
    await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, actor);
    const service = new ReservationService(db, {} as never, f.booking as never, {} as never,
      { assertBookingEnabled: vi.fn() } as never,
      { assertRequiredConsents: vi.fn(), captureConsent: vi.fn() } as never);
    const now = new Date().toISOString();
    const input: PrepareReservationRequest = { orderId: `GRP-${randomUUID()}`, showtimeId: f.showtimeId,
      seats: [seat(1)], addons: [{ addonId: f.addonId, seatKey: seat(1).seatKey }], amount: 532000,
      paymentMethod: { method: 'CARD', provider: 'CARD', currency: 'KRW' },
      consentItems: [{ key: 'terms', accepted: true, version: 'test', language: 'ko', sourceFlow: 'booking' }],
      queueAdmission: { queueSessionId: 'test', admissionToken: 'test', refreshFamilyId: 'test', deviceSlotKey: 'test', admittedAt: now, activeUntilAt: now, reentryGraceUntilAt: now },
      paymentDeadlineAt: now,
      bookingPolicy: { maxTicketsPerOrder: 4, cancellationChangePolicy: 'CANCEL_ONLY', sameGradeChangeEnabled: false, paymentWindowMinutes: 7, seatHoldMinutes: 10 } };
    const prepared = await service.prepareReservation(input, actor);
    const [pendingOrder] = await db.select().from(schema.reservations).where(eq(schema.reservations.id, prepared.reservationId));
    expect(pendingOrder?.fixedCancellationFee).toBe(true);
    expect(await service.prepareReservation(input, actor)).toMatchObject({ reservationId: prepared.reservationId });
    const recovered = await service.getReservationByOrderId(input.orderId, actor.id);
    expect(recovered).toMatchObject({ totalAmount: 532000,
      addons: [{ addonId: f.addonId, seatKey: seat(1).seatKey, price: 150000 }] });
    await expect(service.prepareReservation({ ...input, addons: [], amount: 382000 }, actor)).rejects.toThrow('애드온');
    await expect(service.prepareReservation({ ...input, orderId: `GRP-${randomUUID()}` }, actor)).rejects.toThrow('선점');
    expect(await db.select().from(schema.reservations).where(eq(schema.reservations.userId, actor.id))).toHaveLength(1);
  });

  it('restores a purchased benefit after a rejected cancellation even if its product is now inactive', async () => {
    const f = await fixture();
    await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, f.actors[0]!);
    const order = await pending(f, 0);
    const ticket = await issue(order, 0);
    await db.update(schema.bookingAddons).set({ active: false }).where(eq(schema.bookingAddons.id, f.addonId));
    await db.update(schema.ticketBenefitEntitlements).set({ state: 'inactive', inactiveReason: 'cancellation_pending' })
      .where(eq(schema.ticketBenefitEntitlements.ticketItemId, ticket.id));
    await db.transaction((tx) => restoreCancellationPendingBenefitEntitlements(tx as DrizzleDB, [ticket.id], new Date()));
    expect(await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, ticket.id)))
      .toMatchObject([{ source: 'purchase', state: 'active', inactiveReason: null }]);
    expect((await f.service.snapshot(f.showtimeId, f.actors[0]!)).addons[0]?.available).toBe(0);
  });

  it('exports purchased benefits with the existing entitlement report', async () => {
    const f = await fixture(); const actor = f.actors[0]!;
    await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, actor);
    await issue(await pending(f, 0), 0);
    const result = await new BenefitRunnerService(db, {} as never, { write: vi.fn() } as never)
      .exportEntitlements(f.showtimeId, { actorUserId: actor.id });
    expect(result.rowCount).toBe(1);
    expect(result.csv).toContain('purchase');
    expect(result.csv).toContain('paid');
  });

  it('counts paid options in admin revenue, ticket exports and the finance ledger', async () => {
    const f = await fixture(); const actor = f.actors[0]!;
    await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, actor);
    await issue(await pending(f, 0), 0);
    const audit = { write: vi.fn() };
    const admin = new AdminBookingService(db, {} as never, {} as never, audit as never);
    const bookings = await admin.getBookings({ performanceId: f.performanceId, showtimeId: f.showtimeId });
    expect(bookings.stats.totalRevenue).toBe(532000);
    expect(bookings.tierStats[0]?.activeRevenue).toBe(532000);
    const exported = await admin.exportReservations({ actorUserId: actor.id,
      filters: { showtimeId: f.showtimeId, exportType: 'raw_pii', reason: 'Addon regression' } });
    expect(exported.csv).toContain('"Add-on Amount"');
    expect(exported.csv).toContain('"380000","2000","532000"');
    expect(exported.csv).toContain('"150000"');
    const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
    const ledger = await new FinanceLedgerService(db, {} as never, audit as never).getLedger({ eventId: f.performanceId,
      showtimeId: f.showtimeId, dateFrom: today, dateTo: today, dateBasis: 'paid_at', asOf: new Date().toISOString(),
      includeProvider: 'false', providerDateBasis: 'paidOutDate' });
    expect(ledger.summary).toMatchObject({ remainingTicketKrw: 532000, activeTicketPriceKrw: 380000, activeAddonKrw: 150000, activeBookingFeeKrw: 2000 });
    expect(ledger.rows[0]?.tickets[0]).toMatchObject({ priceKrw: 380000, addonKrw: 150000, serviceFeeKrw: 2000 });
  });

  it.each(['seat', 'reservation'] as const)('refunds the paid option with its %s and releases stock only after success', async (scope) => {
    const f = await fixture(); const actor = f.actors[0]!;
    await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, actor);
    const order = await pending(f, 0); const ticket = await issue(order, 0);
    await db.insert(schema.seatInventories).values({ showtimeId: f.showtimeId, seatId: ticket.seatId,
      seatKey: ticket.seatKey, floorKey: ticket.floorKey, status: 'sold' });
    const cancelPayment = vi.fn().mockImplementation(async (paymentKey, reason) => {
      expect((await f.service.snapshot(f.showtimeId, actor)).addons[0]?.available).toBe(0);
      return { paymentKey, currency: 'KRW', status: 'CANCELED', totalAmount: 532000, balanceAmount: 0,
        cancels: [{ cancelReason: reason, cancelAmount: 532000, cancelStatus: 'DONE', transactionKey: randomUUID() }] };
    });
    const provider = { cancelPayment, queryPayment: vi.fn().mockResolvedValue({ status: 'DONE', totalAmount: 532000, balanceAmount: 532000, isPartialCancelable: true }) };
    const finalizer = new PaymentCancellationFinalizerService(db, { isAvailable: false } as never);
    if (scope === 'seat') {
      const service = new HistoricalSeatCancellationFixture(db, provider as never, {} as never, {} as never, {} as never, {} as never, undefined, undefined, undefined, finalizer);
      const preview = await service.getTicketItemCancellationPreview(order.id, ticket.id, actor.id);
      expect(preview.cancellationQuote).toMatchObject({ ticketSubtotal: 380000, addonSubtotal: 150000, refundableAmount: 532000 });
      await service.cancelTicketItem(order.id, ticket.id, actor.id, 'Cancel ticket and option');
    } else {
      const result = await new RefundService(db, provider as never, finalizer).requestRefund(order.id, actor.id, 'Cancel ticket and option');
      expect(result.cancellationQuote).toMatchObject({ ticketSubtotal: 380000, addonSubtotal: 150000, refundableAmount: 532000 });
    }
    expect(cancelPayment).toHaveBeenCalledTimes(1);
    expect((await db.select().from(schema.ticketItems).where(eq(schema.ticketItems.id, ticket.id)))[0])
      .toMatchObject({ status: 'cancelled', refundableAmount: 532000 });
    expect((await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, ticket.id)))[0]?.state).toBe('inactive');
    expect((await f.service.snapshot(f.showtimeId, actor)).addons[0]?.available).toBe(1);
  });

  it('refuses a hold released concurrently with the seat and allows event operators to save a private configuration', async () => {
    const f = await fixture();
    f.booking.assertOwnedSeatLocks.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new ConflictException('Seat released'));
    await expect(f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, f.actors[0]!)).rejects.toThrow('Seat released');
    expect((await f.service.snapshot(f.showtimeId, f.actors[0]!)).addons[0]?.available).toBe(1);
    await expect(f.service.save(f.showtimeId, { identity: 'photo', displayCopy: copy, price: 150000,
      capacity: 2, eligibleTierNames: ['SVIP'], active: true, sortOrder: 0 }, { ...f.actors[0]!, adminCapabilityBundle: 'operator' }))
      .resolves.toMatchObject({ addons: [{ capacity: 2 }] });
  });

  it('holds photo 4 / hi-touch 16 for four tickets and issues twenty independent benefits exactly once', async () => {
    const f = await fixture(58, 4); const actor = f.actors[0]!;
    const seats = [1, 2, 3, 4].map((number) => seat(number));
    f.locks.set(actor.id, seats.map((item) => item.seatKey));
    const configured = await f.service.save(f.showtimeId, { identity: 'hi-touch', displayCopy: copy,
      price: 80000, capacity: 430, maxPerTicket: 4, eligibleTierNames: ['SVIP'], active: true, sortOrder: 1 }, actor);
    const hiTouchId = configured.addons.find((addon) => addon.identity === 'hi-touch')!.id;
    const selections = seats.flatMap((item) => [
      { addonId: f.addonId, seatKey: item.seatKey, unitIndex: 1 },
      ...[1, 2, 3, 4].map(unitIndex => ({ addonId: hiTouchId, seatKey: item.seatKey, unitIndex })),
    ]);
    await Promise.all(selections.map((selection) => f.service.setHold(f.showtimeId, selection.addonId,
      selection.seatKey, true, actor, selection.unitIndex)));
    const held = await f.service.snapshot(f.showtimeId, actor);
    expect(held.selections).toHaveLength(20);
    expect(held.addons.find((addon) => addon.id === f.addonId)).toMatchObject({ maxPerTicket: 1, held: 4, available: 54 });
    expect(held.addons.find((addon) => addon.id === hiTouchId)).toMatchObject({ maxPerTicket: 4, held: 16, available: 414 });
    await expect(f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, actor, 2)).rejects.toThrow('초과');
    await expect(f.service.setHold(f.showtimeId, hiTouchId, seat(1).seatKey, true, actor, 5)).rejects.toThrow('초과');

    const addonAmount = 4 * 150000 + 16 * 80000;
    const totalAmount = 4 * 382000 + addonAmount;
    const [order] = await db.insert(schema.reservations).values({ userId: actor.id, showtimeId: f.showtimeId,
      reservationNumber: randomUUID().slice(0, 28), tossOrderId: randomUUID(), totalAmount, addonAmount,
      paymentDeadlineAt: new Date(Date.now() + 420000), cancelDeadline: new Date('2098-12-31') }).returning();
    await db.insert(schema.reservationSeats).values(seats.map((item) => ({ reservationId: order!.id,
      seatId: item.seatKey, tierName: item.tierName, price: item.price, row: item.row, number: item.number })));
    await db.transaction((tx) => selectAddonHoldsForOrder(tx, { userId: actor.id, showtimeId: f.showtimeId,
      seats, selections, reservationId: order!.id, expectedTotal: addonAmount }));
    expect(await reservationAddonTotal(db, order!.id, selections)).toBe(1880000);
    await expect(reservationAddonTotal(db, order!.id, selections.slice(0, -1))).rejects.toThrow('선택');
    await db.transaction(async (tx) => {
      await tx.update(schema.reservations).set({ status: 'CONFIRMED' }).where(eq(schema.reservations.id, order!.id));
      const [payment] = await tx.insert(schema.payments).values({ reservationId: order!.id, paymentKey: randomUUID(),
        tossOrderId: order!.tossOrderId!, method: 'CARD', amount: totalAmount, status: 'DONE', paidAt: new Date() }).returning();
      await tx.insert(schema.ticketItems).values(seats.map((item) => ({ ...item, reservationId: order!.id,
        paymentId: payment!.id, showtimeId: f.showtimeId })));
      await finalizeReservationAddons(tx, order!.id);
      await finalizeReservationAddons(tx, order!.id);
    });
    const benefits = await db.select().from(schema.ticketBenefitEntitlements)
      .where(eq(schema.ticketBenefitEntitlements.showtimeId, f.showtimeId));
    expect(benefits).toHaveLength(20);
    expect(new Set(benefits.map((benefit) => benefit.bookingAddonHoldId)).size).toBe(20);
    const tickets = await db.select().from(schema.ticketItems).where(eq(schema.ticketItems.reservationId, order!.id));
    expect(tickets).toHaveLength(4);
    for (const ticket of tickets) {
      expect(ticket.addonAmount).toBe(470000);
      expect(benefits.filter((benefit) => benefit.ticketItemId === ticket.id)).toHaveLength(5);
    }
    // Real cancellation finalizer preserves stock until provider cancellation succeeds.
    await db.insert(schema.seatInventories).values(tickets.map((ticket) => ({ showtimeId: f.showtimeId,
      seatId: ticket.seatId, seatKey: ticket.seatKey, floorKey: ticket.floorKey, status: 'sold' as const })));
    const provider = { cancelPayment: vi.fn().mockImplementation(async (paymentKey, reason) => ({ paymentKey, currency: 'KRW', status: 'CANCELED', totalAmount, balanceAmount: 0,
      cancels: [{ cancelReason: reason, cancelAmount: totalAmount, cancelStatus: 'DONE', transactionKey: randomUUID() }] })),
      queryPayment: vi.fn().mockResolvedValue({ status: 'DONE', totalAmount, balanceAmount: totalAmount, isPartialCancelable: true }) };
    const finalizer = new PaymentCancellationFinalizerService(db, { isAvailable: false } as never);
    await new RefundService(db, provider as never, finalizer).requestRefund(order!.id, actor.id, 'Cancel all twenty options');
    const released = await f.service.snapshot(f.showtimeId, actor);
    expect(released.addons.find((addon) => addon.id === f.addonId)).toMatchObject({ available: 58, sold: 0 });
    expect(released.addons.find((addon) => addon.id === hiTouchId)).toMatchObject({ available: 430, sold: 0 });
    expect((await db.select().from(schema.ticketBenefitEntitlements)
      .where(eq(schema.ticketBenefitEntitlements.showtimeId, f.showtimeId))).every((benefit) => benefit.state === 'inactive')).toBe(true);
  });

  it('keeps two slots independent and rejects reducing a live ticket limit below an existing slot', async () => {
    const f = await fixture(2, 2, 2); const actor = f.actors[0]!;
    await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, actor);
    await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, actor, 2);
    await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, false, actor);
    expect((await f.service.snapshot(f.showtimeId, actor)).selections).toMatchObject([{ unitIndex: 2 }]);
    await expect(f.service.save(f.showtimeId, { identity: 'photo', displayCopy: copy, price: 150000,
      capacity: 2, maxPerTicket: 1, eligibleTierNames: ['SVIP'], active: true, sortOrder: 0 }, actor)).rejects.toThrow('한도');
    await releaseUnboundAddonHolds(db, actor.id, f.showtimeId, seat(1).seatKey);
    expect((await f.service.snapshot(f.showtimeId, actor)).selections).toHaveLength(0);
    await expect(f.service.save(f.showtimeId, { identity: 'photo', displayCopy: copy, price: 150000,
      capacity: 2, maxPerTicket: 1, eligibleTierNames: ['SVIP'], active: true, sortOrder: 0 }, actor))
      .resolves.toMatchObject({ addons: [{ maxPerTicket: 1, available: 2 }] });
  });

  it('serializes competing first and second units against the same last inventory unit', async () => {
    const f = await fixture(1, 2, 2);
    const attempts = f.actors.flatMap((actor, i) => [1, 2].map((unitIndex) =>
      f.service.setHold(f.showtimeId, f.addonId, seat(i + 1).seatKey, true, actor, unitIndex)));
    const results = await Promise.allSettled(attempts);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((await f.service.snapshot(f.showtimeId, f.actors[0]!)).addons[0]).toMatchObject({ held: 1, available: 0 });
  });

  it('rejects forged over-limit and duplicated unit selections again at the order transaction boundary', async () => {
    const f = await fixture(4, 2, 2); const actor = f.actors[0]!;
    await f.service.setHold(f.showtimeId, f.addonId, seat(1).seatKey, true, actor);
    await db.insert(schema.bookingAddonHolds).values({ addonId: f.addonId, userId: actor.id, seatKey: seat(1).seatKey,
      unitIndex: 3, expiresAt: new Date(Date.now() + 600000), price: 150000, displayCopy: copy });
    await expect(db.transaction((tx) => selectAddonHoldsForOrder(tx, { userId: actor.id, showtimeId: f.showtimeId,
      seats: [seat(1)], selections: [{ addonId: f.addonId, seatKey: seat(1).seatKey, unitIndex: 3 }] }))).rejects.toThrow('초과');
    await expect(db.transaction((tx) => selectAddonHoldsForOrder(tx, { userId: actor.id, showtimeId: f.showtimeId,
      seats: [seat(1)], selections: [{ addonId: f.addonId, seatKey: seat(1).seatKey },
        { addonId: f.addonId, seatKey: seat(1).seatKey, unitIndex: 1 }] }))).rejects.toThrow('중복');
    await expect(f.service.setHold(f.showtimeId, f.addonId, seat(2).seatKey, true, actor, 2)).rejects.toThrow('Seat lock');
  });

});

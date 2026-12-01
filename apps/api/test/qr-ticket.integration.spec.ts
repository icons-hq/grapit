import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InternalServerErrorException } from '@nestjs/common';
import { Pool } from 'pg';
import type { StartedTestContainer } from 'testcontainers';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, eq, sql } from 'drizzle-orm';
import * as schema from '../src/database/schema/index.js';
import type { DrizzleDB } from '../src/database/drizzle.provider.js';
import { startPostgresContainer } from './helpers/postgres-container.js';
import { createPostgresPoolCleanup } from './helpers/postgres-pool-cleanup.js';
import { AdminAuditService } from '../src/modules/admin/admin-audit.service.js';
import type { EmailService } from '../src/modules/auth/email/email.service.js';
import { QrTicketService } from '../src/modules/ticket/qr-ticket.service.js';
import { EscrowDeliveryService } from '../src/modules/payment/escrow-delivery.service.js';
import { EscrowDeliveryStore } from '../src/modules/payment/escrow-delivery.store.js';
import { finalizeReservationAddons } from '../src/database/booking-addon-inventory.js';
import { restoreDepositedOrder, suspendDepositedOrder } from '../src/modules/payment/virtual-account-inventory.js';
import { QrReminderDeliveryStore, QR_REMINDER_LEASE_MS } from '../src/modules/ticket/qr-reminder-delivery.js';
import { FieldCheckInService } from '../src/modules/field-operations/field-check-in.service.js';

const SECRET_VERSION = 'qr-it-v1';
const SECRET = 'qr-integration-signing-secret-at-least-32-characters';

type ReminderHandler = {
  handleReminderEmailJob(payload: { ticketId: string; reservationId: string }, jobId?: string): Promise<void>;
};

/** Hold issuance after the unlocked snapshot but before its transaction. */
function holdNextTransaction(db: DrizzleDB) {
  let markReached!: () => void;
  let releaseHeld!: () => void;
  const reached = new Promise<void>((resolve) => { markReached = resolve; });
  const released = new Promise<void>((resolve) => { releaseHeld = resolve; });
  const proxied = new Proxy(db, {
    get(target, property) {
      const member = Reflect.get(target, property, target) as unknown;
      if (property === 'transaction' && typeof member === 'function') {
        return async (...args: unknown[]) => {
          markReached();
          await released;
          return (member as (...args: unknown[]) => unknown).apply(target, args);
        };
      }
      return typeof member === 'function' ? (member as (...args: unknown[]) => unknown).bind(target) : member;
    },
  });
  return { db: proxied as DrizzleDB, reached, release: () => releaseHeld() };
}

describe('QR ticket issuance, reminder email and keyring — PostgreSQL', () => {
  let container: StartedTestContainer;
  let pool: Pool;
  let closePool: (() => Promise<void>) | undefined;
  let db: DrizzleDB;
  let actorId: string;
  let observedQueries: string[] | undefined;

  function config(overrides: Record<string, string> = {}) {
    return new ConfigService({
      QR_TICKET_SECRET: SECRET,
      QR_TICKET_SECRET_VERSION: SECRET_VERSION,
      FRONTEND_URL: 'https://example.test',
      ...overrides,
    });
  }

  function createService(input: {
    database?: DrizzleDB;
    emailService?: unknown;
    pgBoss?: unknown;
    configService?: ConfigService;
    escrowDelivery?: EscrowDeliveryService;
  } = {}) {
    return new QrTicketService(
      input.database ?? db,
      input.configService ?? config(),
      new JwtService(),
      { qrTicketReminderPayloadHash: (to: string, email: unknown) => createHash('sha256').update(JSON.stringify({ to, email })).digest('hex'),
        ...(input.emailService ?? { sendQrTicketReminderEmail: vi.fn().mockResolvedValue({ success: true }) }) } as never,
      (input.pgBoss ?? { isAvailable: false }) as never,
      input.escrowDelivery,
    );
  }

  beforeAll(async () => {
    const postgres = await startPostgresContainer({ database: 'qr_ticket_test' });
    container = postgres.container;
    pool = new Pool({ host: postgres.host, port: postgres.port, user: 'postgres', password: 'test', database: 'qr_ticket_test', max: 8 });
    closePool = createPostgresPoolCleanup(pool);
    db = drizzle(pool, { schema, logger: { logQuery: (query) => { observedQueries?.push(query); } } });
    await migrate(db, { migrationsFolder: 'src/database/migrations' });
    actorId = randomUUID();
    await db.insert(schema.users).values({ id: actorId, email: `${actorId}@example.test`, name: 'Scanner', role: 'admin',
      phone: '+821000000000', gender: 'unspecified', birthDate: '1990-01-01' });
  }, 120000);
  afterAll(async () => { await closePool?.(); await container?.stop(); });

  async function fixture(seatCount = 2) {
    const id = randomUUID();
    const [buyer] = await db.insert(schema.users).values({ email: `${id}@example.test`, name: 'Buyer', phone: '+821000000000',
      gender: 'unspecified', birthDate: '1990-01-01', isEmailVerified: true }).returning();
    const [event] = await db.insert(schema.performances).values({ title: 'QR rehearsal', genre: 'artist_celebrity', ageRating: 'All ages',
      status: 'selling', publishState: 'published', startDate: new Date('2099-01-01'), endDate: new Date('2099-01-02') }).returning();
    const [show] = await db.insert(schema.showtimes).values({ performanceId: event!.id, dateTime: new Date('2099-01-01T10:00:00Z') }).returning();
    const [order] = await db.insert(schema.reservations).values({ userId: buyer!.id, showtimeId: show!.id, reservationNumber: id.slice(0, 28),
      tossOrderId: id, status: 'CONFIRMED', totalAmount: 52000 * seatCount, cancelDeadline: new Date('2098-12-31') }).returning();
    const [payment] = await db.insert(schema.payments).values({ reservationId: order!.id, paymentKey: id, tossOrderId: id,
      method: 'CARD', amount: 52000 * seatCount, status: 'DONE' }).returning();
    const items = await db.insert(schema.ticketItems).values(Array.from({ length: seatCount }, (_, index) => ({
      reservationId: order!.id, paymentId: payment!.id, showtimeId: show!.id, seatId: `1F:A-${index + 1}`, seatKey: `1F:A-${index + 1}`,
      floorKey: '1F', floorLabel: '1층', row: 'A', number: String(index + 1), tierName: 'VIP', price: 50000, serviceFee: 2000,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
    }))).returning();
    items.sort((left, right) => Number(left.number) - Number(right.number));
    return { buyer: buyer!, event: event!, show: show!, order: order!, payment: payment!, items };
  }

  function issueInput(f: Awaited<ReturnType<typeof fixture>>) {
    return { reservationId: f.order.id, paymentId: f.payment.id };
  }

  describe('Toss escrow delivery after local payment completion', () => {
    async function escrowFixture() {
      const f = await fixture();
      const mid = 'tgsangwbzqu';
      const paidAt = new Date(Date.now() - 10_000);
      // Older virtual accounts did not persist useEscrow at issuance.
      await db.update(schema.payments).set({ paidAt, method: 'VIRTUAL_ACCOUNT', providerMetadata: {} }).where(eq(schema.payments.id, f.payment.id));
      await db.insert(schema.reservationSeats).values(f.items.map(i => ({
        reservationId: f.order.id, seatId: i.seatKey, tierName: i.tierName, price: i.price, row: i.row, number: i.number,
      })));
      const payment = { paymentKey: f.payment.paymentKey, mId: mid, orderId: f.payment.tossOrderId, method: '가상계좌',
        status: 'DONE', currency: 'KRW', totalAmount: f.payment.amount, balanceAmount: f.payment.amount,
        useEscrow: true, escrowKey: 'escrow-' + f.payment.id };
      const escrow = { id: payment.escrowKey, mid, targetId: payment.paymentKey, targetType: 'PAYMENT',
        status: 'IN_PROGRESS', products: [{ id: 'product-' + f.payment.id }], deliveryIds: [] as string[] };
      const toss = { virtualAccountMid: mid, queryPayment: vi.fn(async () => payment), queryEscrow: vi.fn(async () => escrow),
        registerDirectDelivery: vi.fn(async (targetId: string) => ({ id: 'delivery-id', targetId, targetType: 'ESCROW_PRODUCT',
          deliveryMethod: 'DIRECT', status: 'COMPLETED' })) };
      const service = new EscrowDeliveryService(db, toss as never, config({ TOSS_ESCROW_DELIVERY_ENABLED: 'true' }));
      const ledger = () => db.select().from(schema.tossEscrowDeliveries).where(eq(schema.tossEscrowDeliveries.paymentId, f.payment.id));
      return { f, id: f.payment.id, toss, payment, escrow, service, ledger, paidAt };
    }

    it('starts on issuance of all seats, even if a preceding recovery check deferred a missing QR', async () => {
      const { f, id, toss, service, ledger } = await escrowFixture();
      expect(await service.process(id)).toMatchObject({ outcome: 'waiting', reason: 'QR_NOT_ISSUED' });
      expect(toss.queryPayment).not.toHaveBeenCalled();
      const qr = createService({ escrowDelivery: service });
      const issued = await qr.ensureIssuedTicketsForReservation(issueInput(f));
      await vi.waitFor(async () => expect(await ledger()).toMatchObject([{ outcome: 'registered', deliveryId: 'delivery-id' }]));
      expect(toss.registerDirectDelivery).toHaveBeenCalledExactlyOnceWith('product-' + id, f.buyer.name,
        issued.map(t => t.issuedAt).sort().at(-1)!.slice(0, 19) + '+00:00', expect.stringMatching(/^grabit-escrow-/));
      await qr.ensureIssuedTicketsForReservation(issueInput(f));
      expect((await service.process(id)).outcome).toBe('registered');
      expect(await service.duePayments(100)).not.toContain(id);
      expect(toss.queryPayment).toHaveBeenCalledTimes(1);
    });

    it('reopens the old add-on hold and delivers the bundle once all paid units and QRs have been issued', async () => {
      const { f, id, payment, paidAt, service, toss, ledger } = await escrowFixture();
      const store = new EscrowDeliveryStore(db);
      const label = { name: '하이터치', description: '유료 참여권' };
      const displayCopy = { ko: label, en: label, th: label, 'zh-CN': label };
      const price = 80000;
      const [addon] = await db.insert(schema.bookingAddons).values({ showtimeId: f.show.id, identity: 'hi-touch', displayCopy,
        price, capacity: 2, maxPerTicket: 2, eligibleTierNames: ['VIP'] }).returning();
      const holds = await db.insert(schema.bookingAddonHolds).values([1, 2].map(unitIndex => ({ addonId: addon!.id,
        reservationId: f.order.id, userId: f.buyer.id, seatKey: f.items[0]!.seatKey, unitIndex, price, displayCopy, expiresAt: paidAt }))).returning();
      payment.totalAmount += 2 * price;
      payment.balanceAmount = payment.totalAmount;
      await db.update(schema.reservations).set({ totalAmount: payment.totalAmount, addonAmount: 2 * price }).where(eq(schema.reservations.id, f.order.id));
      await db.update(schema.payments).set({ amount: payment.totalAmount }).where(eq(schema.payments.id, id));
      await db.insert(schema.tossEscrowDeliveries).values({ paymentId: id, confirmedAt: paidAt, outcome: 'review', reason: 'ONSITE_ADDON' });

      expect(await store.duePayments(100)).toContain(id);
      expect(await service.process(id)).toMatchObject({ outcome: 'waiting', reason: 'QR_NOT_ISSUED' });
      await createService({ escrowDelivery: service }).ensureIssuedTicketsForReservation(issueInput(f));
      expect(await service.preview(id)).toMatchObject({ outcome: 'waiting', reason: 'ADDON_NOT_ISSUED' });
      await service.process(id, 'operator');
      await db.transaction(tx => finalizeReservationAddons(tx, f.order.id));
      const second = eq(schema.ticketBenefitEntitlements.bookingAddonHoldId, holds[1]!.id);
      await db.update(schema.ticketBenefitEntitlements).set({ state: 'inactive' }).where(second);
      expect(await service.preview(id)).toMatchObject({ outcome: 'waiting', reason: 'ADDON_NOT_ISSUED' });
      expect(toss.registerDirectDelivery).not.toHaveBeenCalled();

      const lastIssue = new Date();
      await db.update(schema.ticketBenefitEntitlements).set({ state: 'redeemed', createdAt: lastIssue }).where(second);
      await service.onDigitalItemsIssued(id);
      expect(await ledger()).toMatchObject([{ outcome: 'registered' }]);
      expect(toss.registerDirectDelivery).toHaveBeenCalledExactlyOnceWith('product-' + id, f.buyer.name,
        lastIssue.toISOString().slice(0, 19) + '+00:00', expect.any(String));
      expect(await store.duePayments(100)).not.toContain(id);
    });

    it('previews the KST cohort without a ledger write, then reconciles a lost successful POST', async () => {
      const { f, id, escrow, toss, service, ledger } = await escrowFixture();
      await db.update(schema.reservations).set({ createdAt: new Date('2026-11-26T15:00:00Z') }).where(eq(schema.reservations.id, f.order.id));
      const store = new EscrowDeliveryStore(db);
      expect((await store.virtualAccountsOnDate('2026-11-27')).map(row => row.id)).toContain(id);
      expect((await store.virtualAccountsOnDate('2026-11-26')).map(row => row.id)).not.toContain(id);
      await createService().ensureIssuedTicketsForReservation(issueInput(f));
      expect(await service.preview(id)).toEqual({ outcome: 'ready', useEscrow: true });
      expect(await ledger()).toEqual([]);
      expect(toss.registerDirectDelivery).not.toHaveBeenCalled();
      toss.registerDirectDelivery.mockImplementationOnce(async () => {
        escrow.deliveryIds.push('accepted-before-timeout');
        throw new TypeError('connection lost');
      });
      expect((await service.process(id)).outcome).toBe('retry');
      expect(await service.process(id, 'operator')).toMatchObject({ outcome: 'already_registered', deliveryId: 'accepted-before-timeout' });
      expect(toss.registerDirectDelivery).toHaveBeenCalledTimes(1);
    });

    it('serializes concurrent sends and keeps the idempotency key across retries', async () => {
      const { f, id, toss, service } = await escrowFixture();
      await createService().ensureIssuedTicketsForReservation(issueInput(f));
      toss.registerDirectDelivery.mockRejectedValueOnce(new TypeError('unavailable'));
      expect((await service.process(id)).outcome).toBe('retry');
      const result = await Promise.all([service.process(id, 'operator'), service.process(id, 'operator')]);
      expect(result.map(r => r.outcome)).toContain('registered');
      expect(toss.registerDirectDelivery.mock.calls).toHaveLength(2);
      expect(toss.registerDirectDelivery.mock.calls[0]).toEqual(toss.registerDirectDelivery.mock.calls[1]);
    });

    it('requires review when the recipient changed after a POST with an unknown result', async () => {
      const { f, id, toss, service } = await escrowFixture();
      await createService().ensureIssuedTicketsForReservation(issueInput(f));
      toss.registerDirectDelivery.mockRejectedValueOnce(new TypeError('connection lost'));
      expect((await service.process(id)).outcome).toBe('retry');
      await db.update(schema.users).set({ name: '다른 수령인' }).where(eq(schema.users.id, f.buyer.id));
      expect(await service.process(id, 'operator')).toMatchObject({ outcome: 'review', reason: 'DELIVERY_DETAILS_CHANGED' });
      expect(toss.registerDirectDelivery).toHaveBeenCalledTimes(1);
    });

    it('checks a reopened escrow when the bank restores the same payment and approval timestamp', async () => {
      const { f, id, paidAt, escrow, payment, toss, service } = await escrowFixture();
      await createService().ensureIssuedTicketsForReservation(issueInput(f));
      expect((await service.process(id)).outcome).toBe('registered');
      await suspendDepositedOrder(db, id, f.order.id, new Date());
      expect((await service.process(id)).outcome).toBe('ineligible');
      await restoreDepositedOrder(db, id, f.order.id, paidAt);
      payment.escrowKey = escrow.id = 'reopened-escrow';
      escrow.products = [{ id: 'reopened-product' }];
      expect(await service.duePayments(100)).toContain(id);
      expect((await service.process(id)).outcome).toBe('registered');
      expect(toss.registerDirectDelivery.mock.calls.map(call => call[0])).toEqual(['product-' + id, 'reopened-product']);
    });

    it('holds unverified payment, recipient and product states and rechecks a concurrent refund before POST', async () => {
      const { f, id, escrow, payment, toss, service } = await escrowFixture();
      await createService().ensureIssuedTicketsForReservation(issueInput(f));
      for (const override of [{ mId: 'other' }, { balanceAmount: 0 }, { status: 'WAITING_FOR_DEPOSIT' }, { useEscrow: false }]) {
        toss.queryPayment.mockResolvedValueOnce({ ...payment, ...override });
        expect((await service.preview(id)).outcome).not.toBe('ready');
      }
      for (const override of [{ targetId: 'other' }, { status: 'CANCEL_REQUESTED' }, { status: 'CONFIRMED' },
        { status: 'CANCELED' }, { products: [{ id: 'one' }, { id: 'two' }] }]) {
        toss.queryEscrow.mockResolvedValueOnce({ ...escrow, ...override });
        expect((await service.preview(id)).outcome).not.toBe('ready');
      }
      await db.update(schema.reservations).set({ addonAmount: 1000 }).where(eq(schema.reservations.id, f.order.id));
      expect(await service.preview(id)).toMatchObject({ outcome: 'review', reason: 'ADDON_ORDER_MISMATCH' });
      await db.update(schema.reservations).set({ addonAmount: 0 }).where(eq(schema.reservations.id, f.order.id));
      await db.update(schema.users).set({ name: ' ' }).where(eq(schema.users.id, f.buyer.id));
      expect(await service.preview(id)).toMatchObject({ reason: 'RECEIVER_UNVERIFIED' });
      await db.update(schema.users).set({ name: 'Buyer' }).where(eq(schema.users.id, f.buyer.id));
      toss.queryEscrow.mockImplementationOnce(async () => {
        await db.insert(schema.refunds).values({ reservationId: f.order.id, paymentId: id, provider: 'CARD', status: 'requested' });
        return escrow;
      });
      expect(await service.process(id)).toMatchObject({ outcome: 'review', reason: 'REFUND_HISTORY' });
      toss.queryPayment.mockResolvedValueOnce({ ...payment, useEscrow: false });
      expect(await service.process(id, 'operator')).toMatchObject({ outcome: 'ineligible', reason: 'NOT_ESCROW' });
      expect(toss.registerDirectDelivery).not.toHaveBeenCalled();
    });

    it('resumes delivery of previously issued tickets after a proved virtual-account partial refund rejection', async () => {
      const { f, id, payment, paidAt, toss, service } = await escrowFixture();
      await createService().ensureIssuedTicketsForReservation(issueInput(f));
      const amount = payment.totalAmount - 2000;
      const [refund] = await db.insert(schema.refunds).values({ reservationId: f.order.id, paymentId: id,
        provider: 'CARD', status: 'requested' }).returning();
      expect(await service.process(id)).toMatchObject({ reason: 'REFUND_HISTORY' });

      const where = eq(schema.refunds.id, refund!.id);
      const metadata = { rightsRestoredAt: new Date().toISOString(),
        providerRefund: { originalAmountMinor: payment.totalAmount, balanceBeforeMinor: payment.totalAmount, amountMinor: amount, currency: 'KRW' },
        cancellationQuote: { refundableAmount: amount },
        cancelRequest: { paymentKey: payment.paymentKey, reason: 'cancel', options: { idempotencyKey: 'first-request',
          sealedRefundAccount: 'sealed-test-value', cancelAmount: amount } } };
      await db.update(schema.refunds).set({ status: 'failed', failedAt: new Date(), resultCode: 'NOT_ALLOWED_PARTIAL_REFUND',
        providerMetadata: { ...metadata, cancelRequest: null } }).where(where);
      expect(await service.duePayments(100)).not.toContain(id);
      await db.update(schema.refunds).set({ providerMetadata: metadata }).where(where);
      expect(await service.duePayments(100)).toContain(id);

      // A fresh QR issued after the buyer first requested cancellation cannot justify a delivery.
      await db.update(schema.refunds).set({ createdAt: paidAt }).where(where);
      expect((await service.preview(id)).outcome).toBe('review');
      await db.update(schema.refunds).set({ createdAt: refund!.createdAt }).where(where);
      toss.queryPayment.mockResolvedValueOnce(Object.assign({}, payment, { cancels: [{ cancelStatus: 'IN_PROGRESS' }] }));
      expect((await service.process(id)).outcome).toBe('retry');
      expect(toss.registerDirectDelivery).not.toHaveBeenCalled();
      await db.update(schema.tossEscrowDeliveries).set({ nextAttemptAt: new Date(0) }).where(eq(schema.tossEscrowDeliveries.paymentId, id));
      expect(await service.process(id)).toMatchObject({ outcome: 'registered' });
      expect(await service.duePayments(100)).not.toContain(id);
      expect(toss.registerDirectDelivery).toHaveBeenCalledTimes(1);
    });

    it('defers the POST while an uncommitted cancellation owns the reservation', async () => {
      const { f, id, escrow, toss, service } = await escrowFixture();
      await createService().ensureIssuedTicketsForReservation(issueInput(f));
      let cancellation: Awaited<ReturnType<typeof prepareCancellation>> | undefined;
      toss.queryEscrow.mockImplementationOnce(async () => {
        cancellation = await prepareCancellation(f, f.items[0]!.id, new Date());
        return escrow;
      });
      try {
        expect(await service.process(id)).toMatchObject({ outcome: 'retry', reason: 'ORDER_OR_CLAIM_BUSY' });
        expect(toss.registerDirectDelivery).not.toHaveBeenCalled();
        await cancellation!.query('COMMIT');
      } catch (error) {
        await cancellation?.query('ROLLBACK');
        throw error;
      } finally {
        cancellation?.release();
      }
      expect(await service.process(id, 'operator')).toMatchObject({ outcome: 'waiting', reason: 'QR_NOT_ISSUED' });
      expect(toss.registerDirectDelivery).not.toHaveBeenCalled();
    });

    it('keeps a concurrent cancellation from revoking the QR during the direct delivery POST', async () => {
      const { f, id, toss, service } = await escrowFixture();
      await createService().ensureIssuedTicketsForReservation(issueInput(f));
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      toss.registerDirectDelivery.mockImplementationOnce(async targetId => {
        await released;
        return { id: 'delivered', targetId, targetType: 'ESCROW_PRODUCT', deliveryMethod: 'DIRECT', status: 'COMPLETED' };
      });
      const sending = service.process(id);
      await vi.waitFor(() => expect(toss.registerDirectDelivery).toHaveBeenCalledTimes(1));
      const cancellation = prepareCancellation(f, f.items[0]!.id, new Date());
      try {
        await waitForLockWait('FOR UPDATE OF r, p, ti');
        expect(await activeCredentials(f.items[0]!.id)).toHaveLength(1);
      } finally {
        release();
        const client = await cancellation;
        try { await client.query('COMMIT'); } finally { client.release(); }
      }
      expect(await sending).toMatchObject({ outcome: 'registered', deliveryId: 'delivered' });
      expect(await activeCredentials(f.items[0]!.id)).toHaveLength(0);
    });
  });

  async function activeCredentials(ticketItemId: string) {
    return db.select().from(schema.tickets)
      .where(and(eq(schema.tickets.ticketItemId, ticketItemId), eq(schema.tickets.status, 'active')));
  }

  /** Same row locks and writes as the ticket-item cancellation prepare. */
  async function prepareCancellation(f: Awaited<ReturnType<typeof fixture>>, ticketItemId: string, preparedAt: Date) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT r.id FROM reservations r
        INNER JOIN payments p ON p.reservation_id = r.id
        INNER JOIN ticket_items ti ON ti.reservation_id = r.id AND ti.payment_id = p.id
        WHERE r.id = $1 AND ti.id = $2 FOR UPDATE OF r, p, ti`, [f.order.id, ticketItemId]);
      await client.query(`UPDATE ticket_items SET status = 'cancellation_pending', cancelled_at = $2,
        reopen_state = 'held_cancelled', updated_at = $2 WHERE id = $1`, [ticketItemId, preparedAt]);
      await client.query(`UPDATE tickets SET status = 'revoked', revoked_at = $2, updated_at = $2
        WHERE ticket_item_id = $1 AND status = 'active'`, [ticketItemId, preparedAt]);
      return client;
    } catch (error) {
      await client.query('ROLLBACK');
      client.release();
      throw error;
    }
  }

  /** Same writes as restorePreparedTicketItemCancellation after a definite PG rejection. */
  async function restorePreparedCancellation(f: Awaited<ReturnType<typeof fixture>>, ticketItemId: string, preparedAt: Date) {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM reservations WHERE id = ${f.order.id} FOR UPDATE`);
      await tx.update(schema.ticketItems).set({ status: 'active', cancelledAt: null, reopenState: 'not_required', updatedAt: new Date() })
        .where(and(eq(schema.ticketItems.id, ticketItemId), eq(schema.ticketItems.status, 'cancellation_pending')));
      await tx.update(schema.tickets).set({ status: 'active', revokedAt: null, updatedAt: new Date() })
        .where(and(eq(schema.tickets.ticketItemId, ticketItemId), eq(schema.tickets.status, 'revoked'), eq(schema.tickets.revokedAt, preparedAt)));
    });
  }

  async function waitForLockWait(fragment: string) {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const result = await pool.query(
        "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like $1",
        [`%${fragment}%`],
      );
      if (result.rows[0].n > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Expected a query containing "${fragment}" to wait on a PostgreSQL row lock`);
  }

  describe('self-healing issuance vs. cancellation prepare (audit #110)', () => {
    it('bounds database round trips for first issuance and subsequent QR reads', async () => {
      const f = await fixture(3);
      const service = createService();
      observedQueries = [];
      const first = await service.ensureIssuedTicketsForReservation(issueInput(f));
      const firstQueries = observedQueries;
      observedQueries = [];
      const repeated = await service.ensureIssuedTicketsForReservation(issueInput(f));
      const repeatedQueries = observedQueries;
      observedQueries = undefined;
      expect(first).toHaveLength(3);
      expect(repeated).toEqual(first);
      // Includes BEGIN/COMMIT; reminder scheduling is disabled in this fixture.
      expect(firstQueries.length).toBeLessThanOrEqual(6);
      expect(repeatedQueries.length).toBe(1);
    });

    it('rechecks all seats when cancellation commits after the unlocked snapshot, so the restore path stays valid', async () => {
      const f = await fixture();
      const issuer = createService();
      const [originalA1] = await issuer.ensureIssuedTicketsForReservation(issueInput(f));
      // A missing A-2 credential triggers issuance after the shared snapshot.
      await db.update(schema.tickets).set({ status: 'revoked' })
        .where(eq(schema.tickets.ticketItemId, f.items[1]!.id));
      const held = holdNextTransaction(db);
      const racingReader = createService({ database: held.db });

      // The snapshot contains active A-1; pause before its locked re-read.
      const read = racingReader.ensureIssuedTicketsForReservation(issueInput(f));
      await held.reached;
      const preparedAt = new Date(Date.UTC(2026, 6, 10, 9, 0, 0));
      const prepare = await prepareCancellation(f, f.items[0]!.id, preparedAt);
      await prepare.query('COMMIT');
      prepare.release();
      held.release();

      const returned = await read;
      expect(returned.map((ticket) => ticket.ticketItemId)).toEqual([f.items[1]!.id]);
      expect(await activeCredentials(f.items[0]!.id)).toHaveLength(0);

      // PG rejected the cancel: the original credential comes back without a unique violation.
      await expect(restorePreparedCancellation(f, f.items[0]!.id, preparedAt)).resolves.toBeUndefined();
      const restored = await activeCredentials(f.items[0]!.id);
      expect(restored.map((ticket) => ticket.id)).toEqual([originalA1!.id]);
      const afterRestore = await issuer.getOwnedTicketsForReservation(f.order.id, f.buyer.id);
      expect(afterRestore.map((ticket) => ticket.id)).toContain(originalA1!.id);
    });

    it('makes a first issuance wait for an in-flight cancellation prepare and then skip the cancelled seat', async () => {
      const f = await fixture();
      const preparedAt = new Date(Date.UTC(2026, 6, 10, 9, 5, 0));
      const prepare = await prepareCancellation(f, f.items[0]!.id, preparedAt);
      let settled = false;
      const read = createService().ensureIssuedTicketsForReservation(issueInput(f))
        .finally(() => { settled = true; });
      try {
        await waitForLockWait('FOR SHARE OF r');
        expect(settled).toBe(false);
        await prepare.query('COMMIT');
      } finally {
        await prepare.query('ROLLBACK');
        prepare.release();
      }

      const returned = await read;
      expect(returned.map((ticket) => ticket.ticketItemId)).toEqual([f.items[1]!.id]);
      expect(await activeCredentials(f.items[0]!.id)).toHaveLength(0);
      expect(await activeCredentials(f.items[1]!.id)).toHaveLength(1);
    });

    it('lets concurrent first reads converge on one credential per seat', async () => {
      const f = await fixture(3);
      const results = await Promise.all([1, 2, 3, 4].map(() => createService().ensureIssuedTicketsForReservation(issueInput(f))));
      const credentialIds = results.map((tickets) => tickets.map((ticket) => ticket.id).join(','));
      expect(new Set(credentialIds).size).toBe(1);
      for (const item of f.items) {
        expect(await activeCredentials(item.id)).toHaveLength(1);
      }
    });
  });

  describe('reminder scheduling and sending (audit #107, #108)', () => {
    it('sends the confirmation at first issuance and the durable worker does not send it twice', async () => {
      const f = await fixture(2);
      const emailService = { sendQrTicketReminderEmail: vi.fn().mockResolvedValue({ success: true, id: 'confirmation-receipt' }) };
      const jobId = randomUUID();
      const service = createService({ emailService, pgBoss: { isAvailable: true, send: vi.fn().mockResolvedValue(jobId) } });
      const issued = await service.ensureIssuedTicketsForReservation(issueInput(f));
      await vi.waitFor(async () => {
        const [state] = await db.select().from(schema.qrReminderDeliveries).where(eq(schema.qrReminderDeliveries.reservationId, f.order.id));
        expect(state?.providerMessageId).toBe('confirmation-receipt');
      });
      await (service as unknown as ReminderHandler).handleReminderEmailJob({ ticketId: issued[0]!.id, reservationId: f.order.id }, jobId);
      expect(emailService.sendQrTicketReminderEmail).toHaveBeenCalledOnce();
      const input = emailService.sendQrTicketReminderEmail.mock.calls[0]![1];
      expect(input).toMatchObject({ charge: { currency: 'KRW', amount: 104000 }, reservationNumber: f.order.reservationNumber });
      expect(input.ticketUrl).toContain('/mypage/reservations/' + f.order.id);
      expect(input).not.toHaveProperty('tickets');
    });

    it('records one reminder job and sends one email covering every seat even when jobs run concurrently', async () => {
      const f = await fixture(3);
      const sentJobIds: string[] = [];
      const pgBoss = {
        isAvailable: true,
        send: vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 50));
          const jobId = randomUUID();
          sentJobIds.push(jobId);
          return jobId;
        }),
        work: vi.fn(),
        stop: vi.fn(),
      };
      const emailService = {
        sendQrTicketReminderEmail: vi.fn<EmailService['sendQrTicketReminderEmail']>(async () => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          return { success: true };
        }),
      };
      await createService().ensureIssuedTicketsForReservation(issueInput(f));
      await Promise.all([1, 2].map(() => createService({ pgBoss, emailService }).ensureIssuedTicketsForReservation(issueInput(f))));

      const credentials = await db.select().from(schema.tickets).where(eq(schema.tickets.reservationId, f.order.id));
      const recordedJobIds = credentials.map((ticket) => ticket.emailJobId).filter((jobId): jobId is string => Boolean(jobId));
      expect(pgBoss.send).toHaveBeenCalledTimes(2);
      expect(recordedJobIds).toHaveLength(1);
      expect(sentJobIds).toContain(recordedJobIds[0]);
      const anchor = credentials.find((ticket) => ticket.emailJobId)!;
      const supersededJobId = sentJobIds.find((jobId) => jobId !== recordedJobIds[0])!;

      const worker = createService({ pgBoss, emailService }) as unknown as ReminderHandler;
      const otherWorker = createService({ pgBoss, emailService }) as unknown as ReminderHandler;
      const payload = { ticketId: anchor.id, reservationId: f.order.id };
      await Promise.all([
        worker.handleReminderEmailJob(payload, recordedJobIds[0]),
        otherWorker.handleReminderEmailJob(payload, recordedJobIds[0]),
        otherWorker.handleReminderEmailJob(payload, supersededJobId),
      ]);

      expect(emailService.sendQrTicketReminderEmail).toHaveBeenCalledTimes(1);
      const emailInput = emailService.sendQrTicketReminderEmail.mock.calls[0]?.[1];
      if (!emailInput) throw new Error('reminder email was not sent');
      expect(emailInput.seatLabels).toEqual([
        '1층 · VIP A열 1번',
        '1층 · VIP A열 2번',
        '1층 · VIP A열 3번',
      ]);
      expect(emailInput).not.toHaveProperty('tickets');
      expect(credentials.every(ticket => ticket.emailScheduledAt?.getTime() === ticket.issuedAt.getTime())).toBe(true);
      const afterSend = await db.select().from(schema.tickets).where(eq(schema.tickets.reservationId, f.order.id));
      expect(afterSend.every((ticket) => ticket.emailSentAt instanceof Date)).toBe(true);
    });

    it('releases the send claim after a failed delivery so the retry delivers once', async () => {
      const f = await fixture(2);
      const emailService = {
        sendQrTicketReminderEmail: vi.fn()
          .mockResolvedValueOnce({ success: false, error: 'resend 503' })
          .mockResolvedValue({ success: true }),
      };
      const [first] = await createService().ensureIssuedTicketsForReservation(issueInput(f));
      const worker = createService({ emailService }) as unknown as ReminderHandler;
      const ticketId = first?.id;
      if (!ticketId) throw new Error('fixture issued no QR credential');
      const payload = { ticketId, reservationId: f.order.id };

      await expect(worker.handleReminderEmailJob(payload)).rejects.toThrow('resend 503');
      const afterFailure = await db.select().from(schema.tickets).where(eq(schema.tickets.reservationId, f.order.id));
      expect(afterFailure.every((ticket) => ticket.emailSentAt === null)).toBe(true);

      await db.update(schema.qrReminderDeliveries).set({ nextAttemptAt: new Date(0) })
        .where(eq(schema.qrReminderDeliveries.reservationId, f.order.id));

      await worker.handleReminderEmailJob(payload);
      await worker.handleReminderEmailJob(payload);
      expect(emailService.sendQrTicketReminderEmail).toHaveBeenCalledTimes(2);
      const afterRetry = await db.select().from(schema.tickets).where(eq(schema.tickets.reservationId, f.order.id));
      expect(afterRetry.every((ticket) => ticket.emailSentAt instanceof Date)).toBe(true);
    });

    it('recovers a process killed after claiming, without recording an unsent reminder as delivered', async () => {
      const f = await fixture(2);
      const [first] = await createService().ensureIssuedTicketsForReservation(issueInput(f));
      const abandoned = await new QrReminderDeliveryStore(db).claim(f.order.id);
      expect(abandoned).toBeDefined();
      const before = await db.select().from(schema.tickets).where(eq(schema.tickets.reservationId, f.order.id));
      expect(before.every((ticket) => ticket.emailSentAt === null)).toBe(true);
      // No release/finally runs on a killed process. Another worker takes over
      // only when the persisted lease expires, and uses the actual database.
      const emailService = { sendQrTicketReminderEmail: vi.fn().mockResolvedValue({ success: true, id: 'recovered-email' }) };
      const worker = createService({ emailService }) as unknown as ReminderHandler;
      const payload = { ticketId: first!.id, reservationId: f.order.id };
      await worker.handleReminderEmailJob(payload);
      expect(emailService.sendQrTicketReminderEmail).not.toHaveBeenCalled();
      await db.update(schema.qrReminderDeliveries).set({ leaseExpiresAt: new Date(Date.now() - QR_REMINDER_LEASE_MS) })
        .where(eq(schema.qrReminderDeliveries.reservationId, f.order.id));
      await worker.handleReminderEmailJob(payload);
      await worker.handleReminderEmailJob(payload);
      expect(emailService.sendQrTicketReminderEmail).toHaveBeenCalledOnce();
      const [delivery] = await db.select().from(schema.qrReminderDeliveries).where(eq(schema.qrReminderDeliveries.reservationId, f.order.id));
      expect(delivery).toMatchObject({ sentAt: expect.any(Date), providerMessageId: 'recovered-email', claimToken: null });
    });

    it('fences a late worker so it cannot complete or release its successor claim', async () => {
      const f = await fixture(1);
      const store = new QrReminderDeliveryStore(db);
      const old = await store.claim(f.order.id);
      await db.update(schema.qrReminderDeliveries).set({ leaseExpiresAt: new Date(0) })
        .where(eq(schema.qrReminderDeliveries.reservationId, f.order.id));
      const current = await store.claim(f.order.id);
      expect(current!.claimToken).not.toBe(old!.claimToken);
      await store.release(old!);
      expect(await store.complete(old!, [], 'old-provider-id')).toBe(false);
      expect(await store.complete(current!, [], 'current-provider-id')).toBe(true);
    });

    it('reconciles provider acceptance followed by a failed database commit without a second logical email', async () => {
      const f = await fixture(1);
      const [first] = await createService().ensureIssuedTicketsForReservation(issueInput(f));
      const accepted = new Map<string, string>();
      const emailService = { sendQrTicketReminderEmail: vi.fn(async (to: string, input: unknown, options: { idempotencyKey: string }) => {
        const key = `${options.idempotencyKey}:${JSON.stringify({ to, input })}`;
        if (!accepted.has(key)) accepted.set(key, randomUUID());
        return { success: true, id: accepted.get(key) };
      }) };
      const worker = createService({ emailService }) as unknown as ReminderHandler;
      const failCommit = vi.spyOn(QrReminderDeliveryStore.prototype, 'complete').mockRejectedValueOnce(new Error('commit response lost'));
      try {
        await expect(worker.handleReminderEmailJob({ ticketId: first!.id, reservationId: f.order.id })).rejects.toThrow('commit response lost');
      } finally { failCommit.mockRestore(); }
      const pending = await db.select().from(schema.tickets).where(eq(schema.tickets.reservationId, f.order.id));
      expect(pending.every((row) => row.emailSentAt === null)).toBe(true);
      await db.update(schema.qrReminderDeliveries).set({ nextAttemptAt: new Date(0) }).where(eq(schema.qrReminderDeliveries.reservationId, f.order.id));
      await worker.handleReminderEmailJob({ ticketId: first!.id, reservationId: f.order.id });
      expect(emailService.sendQrTicketReminderEmail).toHaveBeenCalledTimes(2);
      expect(accepted.size).toBe(1);
      const [done] = await db.select().from(schema.qrReminderDeliveries).where(eq(schema.qrReminderDeliveries.reservationId, f.order.id));
      expect(done?.sentAt).toBeInstanceOf(Date);
      expect(done?.providerMessageId).toBe([...accepted.values()][0]);
    });

    it('keeps a lost reminder visible for review when the provider retry window has expired', async () => {
      const f = await fixture(1);
      const [first] = await createService().ensureIssuedTicketsForReservation(issueInput(f));
      await db.insert(schema.qrReminderDeliveries).values({ reservationId: f.order.id,
        firstAttemptAt: new Date(Date.now() - 24 * 60 * 60 * 1000), nextAttemptAt: new Date(0) });
      const emailService = { sendQrTicketReminderEmail: vi.fn() };
      const worker = createService({ emailService }) as unknown as ReminderHandler;
      await worker.handleReminderEmailJob({ ticketId: first!.id, reservationId: f.order.id });
      const [state] = await db.select().from(schema.qrReminderDeliveries).where(eq(schema.qrReminderDeliveries.reservationId, f.order.id));
      expect(state?.attentionAt).toBeInstanceOf(Date);
      expect(state?.sentAt).toBeNull();
      expect(emailService.sendQrTicketReminderEmail).not.toHaveBeenCalled();
    });

    it('starts the retry window at the first provider request, after a previously unverified buyer verifies', async () => {
      const f = await fixture(1);
      const [first] = await createService().ensureIssuedTicketsForReservation(issueInput(f));
      await db.update(schema.users).set({ isEmailVerified: false }).where(eq(schema.users.id, f.buyer.id));
      const emailService = { sendQrTicketReminderEmail: vi.fn().mockResolvedValue({ success: true, id: 'first-real-attempt' }) };
      const worker = createService({ emailService }) as unknown as ReminderHandler;
      const payload = { ticketId: first!.id, reservationId: f.order.id };
      await worker.handleReminderEmailJob(payload);
      const [waiting] = await db.select().from(schema.qrReminderDeliveries).where(eq(schema.qrReminderDeliveries.reservationId, f.order.id));
      expect(waiting?.firstAttemptAt).toBeNull();
      expect(emailService.sendQrTicketReminderEmail).not.toHaveBeenCalled();
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date(Date.now() + 24 * 60 * 60 * 1000));
        await db.update(schema.users).set({ isEmailVerified: true }).where(eq(schema.users.id, f.buyer.id));
        await worker.handleReminderEmailJob(payload);
        const [done] = await db.select().from(schema.qrReminderDeliveries).where(eq(schema.qrReminderDeliveries.reservationId, f.order.id));
        expect(done?.attentionAt).toBeNull();
        expect(done?.sentAt).toBeInstanceOf(Date);
        expect(emailService.sendQrTicketReminderEmail).toHaveBeenCalledOnce();
      } finally { vi.useRealTimers(); }
    });

    it('does not resend changed content when the first provider acceptance was not committed', async () => {
      const f = await fixture(1);
      const [first] = await createService().ensureIssuedTicketsForReservation(issueInput(f));
      const emailService = { sendQrTicketReminderEmail: vi.fn().mockResolvedValue({ success: true, id: 'accepted-before-crash' }) };
      const worker = createService({ emailService }) as unknown as ReminderHandler;
      const payload = { ticketId: first!.id, reservationId: f.order.id };
      const failCommit = vi.spyOn(QrReminderDeliveryStore.prototype, 'complete').mockRejectedValueOnce(new Error('commit response lost'));
      try { await expect(worker.handleReminderEmailJob(payload)).rejects.toThrow('commit response lost'); }
      finally { failCommit.mockRestore(); }
      await db.update(schema.performances).set({ title: 'Changed after provider acceptance' }).where(eq(schema.performances.id, f.event.id));
      await db.update(schema.qrReminderDeliveries).set({ nextAttemptAt: new Date(0) }).where(eq(schema.qrReminderDeliveries.reservationId, f.order.id));
      await worker.handleReminderEmailJob(payload);
      expect(emailService.sendQrTicketReminderEmail).toHaveBeenCalledOnce();
      const [state] = await db.select().from(schema.qrReminderDeliveries).where(eq(schema.qrReminderDeliveries.reservationId, f.order.id));
      expect(state).toMatchObject({ sentAt: null, attentionAt: expect.any(Date), attentionReason: 'payload_changed' });
    });

    it('suppresses historical sent-or-claimed rows without inventing a new provider receipt', async () => {
      const f = await fixture(1);
      const [first] = await createService().ensureIssuedTicketsForReservation(issueInput(f));
      await db.update(schema.tickets).set({ emailSentAt: new Date('2026-10-01T00:00:00Z') }).where(eq(schema.tickets.id, first!.id));
      const emailService = { sendQrTicketReminderEmail: vi.fn() };
      const worker = createService({ emailService }) as unknown as ReminderHandler;
      await worker.handleReminderEmailJob({ ticketId: first!.id, reservationId: f.order.id });
      const [state] = await db.select().from(schema.qrReminderDeliveries).where(eq(schema.qrReminderDeliveries.reservationId, f.order.id));
      expect(state).toMatchObject({ suppressedAt: expect.any(Date), sentAt: null, providerMessageId: null, firstAttemptAt: null });
      expect(emailService.sendQrTicketReminderEmail).not.toHaveBeenCalled();
    });

    it('recovers a lost queue job through the sweep and excludes cancelled seats', async () => {
      const f = await fixture(2);
      await createService().ensureIssuedTicketsForReservation(issueInput(f));
      await db.update(schema.tickets).set({ emailScheduledAt: new Date(0) }).where(eq(schema.tickets.reservationId, f.order.id));
      await db.update(schema.ticketItems).set({ status: 'cancelled' }).where(eq(schema.ticketItems.id, f.items[0]!.id));
      const emailService = { sendQrTicketReminderEmail: vi.fn().mockResolvedValue({ success: true, id: 'sweep-email' }) };
      const worker = createService({ emailService });
      await worker.recoverDueReminderEmails();
      await worker.recoverDueReminderEmails();
      const sends = emailService.sendQrTicketReminderEmail.mock.calls.filter(([to]) => to === f.buyer.email);
      expect(sends).toHaveLength(1);
      const input = sends[0]?.[1] as { seatLabels: string[] };
      expect(input.seatLabels).toEqual(['1층 · VIP A열 2번']);
      const credentials = await db.select().from(schema.tickets).where(eq(schema.tickets.reservationId, f.order.id));
      expect(credentials.find((row) => row.ticketItemId === f.items[0]!.id)?.emailSentAt).toBeNull();
      expect(credentials.find((row) => row.ticketItemId === f.items[1]!.id)?.emailSentAt).toBeInstanceOf(Date);
    });

    it('emails every active seat on a manual send and marks all of them sent', async () => {
      const f = await fixture(4);
      const emailService = { sendQrTicketReminderEmail: vi.fn().mockResolvedValue({ success: true }) };
      await createService().ensureIssuedTicketsForReservation(issueInput(f));
      const result = await createService({ emailService }).sendOwnedTicketsForReservationEmail(f.order.id, f.buyer.id);

      expect(result.ticketEmailDelivery.status).toBe('sent');
      const emailInput = emailService.sendQrTicketReminderEmail.mock.calls[0]?.[1] as {
        seatLabels: string[];
      };
      expect(emailInput.seatLabels).toHaveLength(4);
      const credentials = await db.select().from(schema.tickets).where(eq(schema.tickets.reservationId, f.order.id));
      expect(credentials.every((ticket) => ticket.emailSentAt instanceof Date)).toBe(true);
    });
  });

  describe('QR secret keyring (audit #109)', () => {
    it('reports an issued version missing from the keyring and answers buyer reads with 500 instead of 401', async () => {
      const f = await fixture(1);
      await createService().ensureIssuedTicketsForReservation(issueInput(f));
      const rotatedWithoutPrevious = createService({ configService: config({
        QR_TICKET_SECRET: 'rotated-signing-secret-at-least-32-characters',
        QR_TICKET_SECRET_VERSION: 'qr-it-v2',
        QR_TICKET_SECRET_KEYRING_JSON: JSON.stringify({ 'qr-it-v2': 'rotated-signing-secret-at-least-32-characters' }),
      }) });

      await expect(rotatedWithoutPrevious.reportSecretKeyringCoverage()).resolves.toEqual([SECRET_VERSION]);
      await expect(rotatedWithoutPrevious.getOwnedTicketsForReservation(f.order.id, f.buyer.id))
        .rejects.toBeInstanceOf(InternalServerErrorException);

      const rotatedCorrectly = createService({ configService: config({
        QR_TICKET_SECRET: 'rotated-signing-secret-at-least-32-characters',
        QR_TICKET_SECRET_VERSION: 'qr-it-v2',
        QR_TICKET_SECRET_KEYRING_JSON: JSON.stringify({ [SECRET_VERSION]: SECRET }),
      }) });
      await expect(rotatedCorrectly.reportSecretKeyringCoverage()).resolves.toEqual([]);
      const [ticket] = await rotatedCorrectly.getOwnedTicketsForReservation(f.order.id, f.buyer.id);
      await expect(rotatedCorrectly.verifyTicketToken(ticket!.token)).resolves.toMatchObject({ secretVersion: SECRET_VERSION });
    });

    it('answers a forged token naming an Object prototype key as tampered instead of hanging the scan', async () => {
      const f = await fixture(1);
      const qr = createService({ configService: config({ QR_TICKET_SECRET_KEYRING_JSON: JSON.stringify({ [SECRET_VERSION]: SECRET }) }) });
      const [credential] = await qr.ensureIssuedTicketsForReservation(issueInput(f));
      const genuine = new JwtService().decode<Record<string, unknown>>(credential!.token);
      const field = new FieldCheckInService(db, qr, new AdminAuditService(db));

      for (const secretVersion of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
        const forged = await new JwtService().signAsync({ ...genuine, secretVersion },
          { secret: 'attacker-chosen-secret', algorithm: 'HS256', noTimestamp: true });
        const outcome = await Promise.race([
          field.verify({ token: forged, showtimeId: f.show.id }, { scannerUserId: actorId }).then((result) => result.outcome),
          new Promise((resolve) => setTimeout(() => resolve('pending'), 2000)),
        ]);
        expect(outcome).toBe('tampered');
      }
    });
  });

  describe('field scan of a cancelled seat (audit #115)', () => {
    it('tells staff a pending cancellation is unconfirmed instead of reporting a completed refund', async () => {
      const f = await fixture(1);
      const qr = createService();
      const [credential] = await qr.ensureIssuedTicketsForReservation(issueInput(f));
      const field = new FieldCheckInService(db, qr, new AdminAuditService(db));
      const context = { scannerUserId: actorId };
      const preparedAt = new Date(Date.UTC(2026, 6, 10, 9, 10, 0));
      const prepare = await prepareCancellation(f, f.items[0]!.id, preparedAt);
      await prepare.query('COMMIT');
      prepare.release();

      const pending = await field.verify({ token: credential!.token, showtimeId: f.show.id }, context);
      expect(pending).toMatchObject({ outcome: 'refunded_cancelled', processable: false,
        resultLabel: '취소 처리 중 · 입장 불가', ticket: { cancellationPending: true } });
      expect(pending.rejectionReason).toContain('취소 처리 중인 티켓입니다');
      expect(pending.rejectionReason).toContain('현장 책임자');
      const deviceAttemptId = randomUUID();
      const consumeInput = { token: credential!.token, showtimeId: f.show.id, deviceAttemptId, confirmed: true as const };
      const consumed = await field.consume(consumeInput, context);
      expect(consumed).toMatchObject({ resultLabel: '취소 처리 중 · 입장 불가', ticket: { cancellationPending: true } });
      expect(consumed.rejectionReason).toContain('취소 처리 중인 티켓입니다');
      // A retried request replays its stored receipt with the same headline.
      await expect(field.consume(consumeInput, context)).resolves.toMatchObject({
        scanEventId: consumed.scanEventId, resultLabel: '취소 처리 중 · 입장 불가' });
      const [scanEvent] = await db.select().from(schema.ticketScanEvents).where(eq(schema.ticketScanEvents.reservationId, f.order.id));
      expect(scanEvent).toMatchObject({ result: 'refunded_cancelled' });
      expect(scanEvent!.rejectionReason).toContain('취소 처리 중인 티켓입니다');

      await db.update(schema.ticketItems).set({ status: 'cancelled' }).where(eq(schema.ticketItems.id, f.items[0]!.id));
      const completed = await field.verify({ token: credential!.token, showtimeId: f.show.id }, context);
      expect(completed).toMatchObject({ outcome: 'refunded_cancelled', rejectionReason: '취소 또는 환불된 티켓입니다',
        ticket: { cancellationPending: false } });
      expect(completed).not.toHaveProperty('resultLabel');
    });
  });
});

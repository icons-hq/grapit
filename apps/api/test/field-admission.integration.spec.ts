import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { INestApplication } from '@nestjs/common';
import type { Request, Response, NextFunction } from 'express';
import request from 'supertest';
import { Pool } from 'pg';
import type { StartedTestContainer } from 'testcontainers';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import * as schema from '../src/database/schema/index.js';
import type { DrizzleDB } from '../src/database/drizzle.provider.js';
import { startPostgresContainer } from './helpers/postgres-container.js';
import { createPostgresPoolCleanup } from './helpers/postgres-pool-cleanup.js';
import { syncIncludedBenefitEntitlementsForTicketItems } from '../src/database/included-benefit-entitlements.js';
import { RolesGuard } from '../src/common/guards/roles.guard.js';
import { AdminCapabilitiesGuard } from '../src/common/guards/admin-capabilities.guard.js';
import { AdminAuditService } from '../src/modules/admin/admin-audit.service.js';
import { QrTicketService } from '../src/modules/ticket/qr-ticket.service.js';
import { FieldCheckInService } from '../src/modules/field-operations/field-check-in.service.js';
import { FieldCheckInController } from '../src/modules/field-operations/field-check-in.controller.js';
import { BenefitRedemptionCorrectionService } from '../src/modules/field-operations/benefit-redemption-correction.service.js';
import { RefundService } from '../src/modules/refund/refund.service.js';
import { PaymentCancellationFinalizerService } from '../src/modules/cancellation/payment-cancellation-finalizer.service.js';
import { BenefitRedemptionService } from '../src/modules/field-operations/benefit-redemption.service.js';
import { BenefitRedemptionController } from '../src/modules/field-operations/benefit-redemption.controller.js';
import { BuyerBenefitRedemptionController } from '../src/modules/field-operations/buyer-benefit-redemption.controller.js';
import { OfflineSyncService } from '../src/modules/field-operations/offline-sync.service.js';
import { OfflineSyncController } from '../src/modules/field-operations/offline-sync.controller.js';
import { AdminBenefitsService } from '../src/modules/admin/admin-benefits.service.js';
import { FieldMonitorService } from '../src/modules/field-operations/field-monitor.service.js';
import { FieldMonitorController } from '../src/modules/field-operations/field-monitor.controller.js';

// Disposable database only. Real signatures, HTTP pipes, capability guards and ledgers.
describe('Seat-level field admission — HTTP and PostgreSQL', () => {
  let container: StartedTestContainer;
  let pool: Pool;
  let closePool: (() => Promise<void>) | undefined;
  let app: INestApplication;
  let db: DrizzleDB;
  let qr: QrTicketService;
  let actorId: string;

  beforeAll(async () => {
    const postgres = await startPostgresContainer({ database: 'field_test' });
    container = postgres.container;
    pool = new Pool({ host: postgres.host, port: postgres.port, user: 'postgres', password: 'test', database: 'field_test', max: 8 });
    closePool = createPostgresPoolCleanup(pool);
    db = drizzle(pool, { schema });
    await migrate(db, { migrationsFolder: 'src/database/migrations' });
    actorId = randomUUID();
    await db.insert(schema.users).values({ id: actorId, email: `${actorId}@example.test`, name: 'Scanner', role: 'admin', phone: '+821000000000', gender: 'unspecified', birthDate: '1990-01-01' });
    qr = new QrTicketService(db, new ConfigService({ QR_TICKET_SECRET: 'field-test-signing-secret-at-least-32-characters',
      QR_TICKET_SECRET_VERSION: 'field-test-v1', FRONTEND_URL: 'https://example.test' }), new JwtService(), {} as never, { isAvailable: false } as never);
    const audit = new AdminAuditService(db);
    const field = new FieldCheckInService(db, qr, audit);
    Reflect.defineMetadata('design:paramtypes', [FieldCheckInService], FieldCheckInController);
    Reflect.defineMetadata('design:paramtypes', [BenefitRedemptionService], BenefitRedemptionController);
    Reflect.defineMetadata('design:paramtypes', [BenefitRedemptionService], BuyerBenefitRedemptionController);
    Reflect.defineMetadata('design:paramtypes', [OfflineSyncService], OfflineSyncController);
    Reflect.defineMetadata('design:paramtypes', [FieldMonitorService], FieldMonitorController);
    const module = await Test.createTestingModule({
      controllers: [FieldCheckInController, BenefitRedemptionController, BuyerBenefitRedemptionController, OfflineSyncController, FieldMonitorController],
      providers: [
        { provide: FieldCheckInService, useValue: field },
        { provide: BenefitRedemptionService, useValue: new BenefitRedemptionService(db, qr) },
        { provide: OfflineSyncService, useValue: new OfflineSyncService(db, field, audit) },
        { provide: FieldMonitorService, useValue: new FieldMonitorService(db) },
      ],
    }).overrideGuard(RolesGuard).useValue(new RolesGuard(new Reflector()))
      .overrideGuard(AdminCapabilitiesGuard).useValue(new AdminCapabilitiesGuard(new Reflector())).compile();
    app = module.createNestApplication();
    app.use((req: Request, _res: Response, next: NextFunction) => {
      Object.assign(req, { user: { id: req.get('x-test-user-id') ?? actorId, role: req.get('x-test-role') ?? 'admin', adminCapabilityBundle: req.get('x-test-bundle') ?? 'scanner',
        ...(req.get('x-test-capabilities') ? { adminCapabilities: req.get('x-test-capabilities')!.split(',') } : {}),
      } }); next();
    });
    await app.listen(0, '127.0.0.1');
  }, 120000);
  afterAll(async () => { await app?.close(); await closePool?.(); await container?.stop(); });

  async function fixture(showtimeAt = new Date()) {
    const id = randomUUID();
    const [buyer] = await db.insert(schema.users).values({ email: `${id}@example.test`, name: 'Two guests', phone: '+821000000000', gender: 'unspecified', birthDate: '1990-01-01' }).returning();
    const [event] = await db.insert(schema.performances).values({ title: 'Field rehearsal', genre: 'artist_celebrity', ageRating: 'All ages',
      status: 'selling', publishState: 'published', startDate: new Date('2099-01-01'), endDate: new Date('2099-01-02') }).returning();
    const [show] = await db.insert(schema.showtimes).values({ performanceId: event!.id, dateTime: showtimeAt }).returning();
    const [order] = await db.insert(schema.reservations).values({ userId: buyer!.id, showtimeId: show!.id, reservationNumber: id.slice(0, 28),
      tossOrderId: id, status: 'CONFIRMED', totalAmount: 104000, cancelDeadline: new Date('2098-12-31') }).returning();
    const [payment] = await db.insert(schema.payments).values({ reservationId: order!.id, paymentKey: id, tossOrderId: id,
      method: 'CARD', amount: 104000, status: 'DONE' }).returning();
    const items = await db.insert(schema.ticketItems).values([1, 2].map((n) => ({ reservationId: order!.id, paymentId: payment!.id, showtimeId: show!.id,
      seatId: `1F:A-${n}`, seatKey: `1F:A-${n}`, floorKey: '1F', floorLabel: '1층', row: 'A', number: String(n), tierName: 'VIP', price: 50000, serviceFee: 2000 }))).returning();
    const [configuration] = await db.insert(schema.ticketBenefitConfigurations).values({ showtimeId: show!.id, version: 1 }).returning();
    await db.insert(schema.ticketBenefits).values({ configurationId: configuration!.id, identity: 'poster', kind: 'included', eligibleTierNames: ['VIP'],
      displayCopy: Object.fromEntries(['ko', 'en', 'th', 'zh-CN'].map((locale) => [locale, { name: 'Poster', description: 'Included poster' }])) });
    await db.transaction((tx) => syncIncludedBenefitEntitlementsForTicketItems(tx, show!.id, items, new Date()));
    const issued = await qr.ensureIssuedTicketsForReservation({ reservationId: order!.id, paymentId: payment!.id });
    const credentials = items.map((item) => issued.find((credential) => credential.ticketItemId === item.id)!);
    return { buyer: buyer!, event: event!, show: show!, order: order!, payment: payment!, items, credentials };
  }
  function consume(f: Awaited<ReturnType<typeof fixture>>, index = 0, attempt = randomUUID()) {
    return request(app.getHttpServer()).post('/field/check-in/consume').send({ token: f.credentials[index]!.token,
      showtimeId: f.show.id, deviceAttemptId: attempt, confirmed: true });
  }
  async function states(f: Awaited<ReturnType<typeof fixture>>) {
    return db.select().from(schema.ticketItems).where(eq(schema.ticketItems.reservationId, f.order.id)).orderBy(schema.ticketItems.number);
  }

  it('verifies without consuming, then admits only the scanned seat and keeps both buyer QR credentials', async () => {
    const f = await fixture();
    const verified = await request(app.getHttpServer()).post('/field/check-in/verify').send({ token: f.credentials[0]!.token, showtimeId: f.show.id });
    expect(verified.status).toBe(201); expect(verified.body.processable).toBe(true);
    expect((await states(f)).map((x) => x.admissionState)).toEqual(['not_entered', 'not_entered']);
    expect((await consume(f)).body.outcome).toBe('entered');
    expect((await states(f)).map((x) => x.admissionState)).toEqual(['entered', 'not_entered']);
    const monitor = await new FieldMonitorService(db).getSummary({ eventId: f.event.id, showtimeId: f.show.id });
    expect(monitor).toMatchObject({ enteredCount: 1, notEnteredCount: 1 });
    expect(await qr.getOwnedTicketsForReservation(f.order.id, f.buyer.id)).toHaveLength(2);
    expect((await consume(f, 1)).body.outcome).toBe('entered');
  });

  it('allows field staff to read redacted monitor logs without granting general audit access', async () => {
    const f = await fixture();
    await consume(f);
    const query = { eventId: f.event.id, showtimeId: f.show.id };
    const response = await request(app.getHttpServer()).get('/field/monitor/logs')
      .set('x-test-capabilities', 'field.scan.verify').query(query);
    expect(response.status).toBe(200);
    expect(response.body).toHaveLength(1);
    expect(response.body[0]).toMatchObject({ reservationNumber: f.order.reservationNumber,
      scannerName: 'Scanner', seatLabel: '1층 · VIP · A-1', source: 'online' });
    expect(JSON.stringify(response.body)).not.toContain(f.credentials[0]!.token);
    expect(JSON.stringify(response.body)).not.toContain(f.buyer.email);
    expect((await request(app.getHttpServer()).get('/field/monitor/logs').set('x-test-bundle', 'finance').query(query)).status).toBe(403);
  });

  it('filters field logs by the displayed KST calendar day', async () => {
    const f = await fixture();
    await db.insert(schema.ticketScanEvents).values([
      '2026-09-01T14:59:59Z', '2026-09-01T15:00:00Z', '2026-09-02T14:59:59Z', '2026-09-02T15:00:00Z',
    ].map((at) => ({ ticketId: f.credentials[0]!.id, ticketItemId: f.items[0]!.id, reservationId: f.order.id,
      showtimeId: f.show.id, scannerUserId: actorId, result: 'success' as const, scannedAt: new Date(at) })));
    const response = await request(app.getHttpServer()).get('/field/monitor/logs')
      .query({ eventId: f.event.id, showtimeId: f.show.id, dateFrom: '2026-09-02', dateTo: '2026-09-02' });
    expect(response.status).toBe(200);
    expect(response.body.map((entry: { scannedAt: string }) => entry.scannedAt)).toEqual(['2026-09-02T14:59:59.000Z', '2026-09-01T15:00:00.000Z']);
  });

  it('admits concurrent different seats independently and consumes one seat once under concurrent duplicate requests', async () => {
    const f = await fixture();
    const results = await Promise.all([consume(f), consume(f), consume(f, 1)]);
    expect(results.every((x) => x.status === 201)).toBe(true);
    expect(results.filter((x) => x.body.outcome === 'entered')).toHaveLength(2);
    expect(results.filter((x) => ['already_used', 'duplicate'].includes(x.body.outcome))).toHaveLength(1);
    const rows = await db.select().from(schema.ticketScanEvents).where(eq(schema.ticketScanEvents.showtimeId, f.show.id));
    expect(rows.filter((x) => x.result === 'success')).toHaveLength(2);
  });

  it('returns the original success for a repeated device attempt, including offline recovery after a lost response', async () => {
    const f = await fixture(); const deviceAttemptId = randomUUID();
    const first = await consume(f, 0, deviceAttemptId); const retry = await consume(f, 0, deviceAttemptId);
    expect(first.status).toBe(201); expect(retry.status).toBe(201);
    expect(retry.body).toMatchObject({ outcome: 'entered', scanEventId: first.body.scanEventId });
    const sync = await request(app.getHttpServer()).post('/field/check-in/offline-sync').send({ attempts: [{ deviceAttemptId,
      scannerUserId: actorId, showtimeId: f.show.id, attemptedAt: new Date().toISOString(), token: f.credentials[0]!.token,
      redactedTokenRef: 'redacted-test-token', syncState: 'pending' }] });
    expect(sync.status).toBe(201); expect(sync.body.results[0]).toMatchObject({ syncState: 'synced', outcome: 'entered', scanEventId: first.body.scanEventId });
  });

  it.each(['cancelled', 'cancellation_pending', 'expired'] as const)('identifies a signed %s ticket without treating it as a forged QR', async (status) => {
    const f = await fixture(); await db.update(schema.ticketItems).set({ status }).where(eq(schema.ticketItems.id, f.items[0]!.id));
    const result = await request(app.getHttpServer()).post('/field/check-in/verify').send({ token: f.credentials[0]!.token, showtimeId: f.show.id });
    expect(result.body).toMatchObject({ processable: false, outcome: status === 'expired' ? 'expired' : 'refunded_cancelled' });
    expect((await consume(f)).body.outcome).toBe(status === 'expired' ? 'expired' : 'refunded_cancelled');
    expect((await states(f)).every((x) => x.admissionState === 'not_entered')).toBe(true);
  });

  it('rejects another showtime without changing any ticket or benefit and exposes the previous entry time for duplicates', async () => {
    const f = await fixture();
    const wrong = await request(app.getHttpServer()).post('/field/check-in/consume').send({ token: f.credentials[0]!.token,
      showtimeId: randomUUID(), deviceAttemptId: randomUUID(), confirmed: true });
    expect(wrong.body.outcome).toBe('wrong_showtime');
    expect((await states(f)).every((x) => x.admissionState === 'not_entered')).toBe(true);
    const entered = await consume(f);
    const duplicate = await request(app.getHttpServer()).post('/field/check-in/verify').send({ token: f.credentials[0]!.token, showtimeId: f.show.id });
    expect(duplicate.body.priorScan?.scannedAt).toBeTruthy(); expect(entered.body.consumedAt).toBeTruthy();
  });

  it('requires separate benefit permission and redeems only one entitlement without consuming entry', async () => {
    const f = await fixture();
    const [entitlement] = await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, f.items[0]!.id));
    const input = { token: f.credentials[0]!.token, showtimeId: f.show.id, benefitEntitlementId: entitlement!.id, deviceAttemptId: randomUUID(), confirmed: true };
    const denied = await request(app.getHttpServer()).post('/field/benefits/redeem').set('x-test-capabilities', 'field.scan.verify,field.scan.consume').send(input);
    expect(denied.status).toBe(403);
    const responses = await Promise.all([1, 2].map(() => request(app.getHttpServer()).post('/field/benefits/redeem').send({ ...input, deviceAttemptId: randomUUID() })));
    expect(responses.map((x) => x.body.outcome).sort()).toEqual(['duplicate', 'redeemed']);
    expect((await states(f)).every((x) => x.admissionState === 'not_entered')).toBe(true);
  });

  function buyerRedeem(f: Awaited<ReturnType<typeof fixture>>, entitlementId: string, attemptId = randomUUID(), overrides = {}) {
    return request(app.getHttpServer()).post('/tickets/benefits/redeem')
      .set('x-test-role', 'user').set('x-test-user-id', f.buyer.id)
      .send({ token: f.credentials[0]!.token, showtimeId: f.show.id, benefitEntitlementId: entitlementId,
        deviceAttemptId: attemptId, confirmed: true, ...overrides });
  }

  it('blocks early buyer attempts without freezing benefit configuration and still allows staff redemption', async () => {
    const f = await fixture(new Date('2099-02-13T06:00:00Z'));
    const [benefit] = await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, f.items[0]!.id));
    const attempt = randomUUID();
    const blocked = await buyerRedeem(f, benefit!.id, attempt);
    expect(blocked.body).toMatchObject({ outcome: 'not_eligible', rejectionReason: 'BENEFIT_NOT_OPEN', benefitEntitlement: { state: 'active' } });
    const retry = await buyerRedeem(f, benefit!.id, attempt);
    expect(retry.body).toMatchObject({ outcome: 'not_eligible', rejectionReason: 'BENEFIT_NOT_OPEN' });
    const records = await db.select().from(schema.ticketBenefitRedemptionRecords)
      .where(eq(schema.ticketBenefitRedemptionRecords.showtimeId, f.show.id));
    expect(records).toHaveLength(0);
    const scanner = await request(app.getHttpServer()).post('/field/benefits/redeem').send({ token: f.credentials[0]!.token,
      showtimeId: f.show.id, benefitEntitlementId: benefit!.id, deviceAttemptId: randomUUID(), confirmed: true });
    expect(scanner.body.outcome).toBe('redeemed');
  });

  async function earlyBuyerReceipt() {
    const f = await fixture();
    const [benefit] = await db.select().from(schema.ticketBenefitEntitlements)
      .where(eq(schema.ticketBenefitEntitlements.ticketItemId, f.items[0]!.id));
    const attempt = randomUUID();
    const redemption = await buyerRedeem(f, benefit!.id, attempt);
    expect(redemption.body.outcome).toBe('redeemed');
    // The legacy release accepted these real buyer receipts before show day. Advancing
    // the fixture show lets us keep the entire original HTTP receipt, QR and actor intact.
    await db.update(schema.showtimes).set({ dateTime: new Date(Date.now() + 3 * 86_400_000) }).where(eq(schema.showtimes.id, f.show.id));
    const earlier = new Date(Date.now() - 86_400_000);
    await db.update(schema.ticketBenefitEntitlements).set({ redeemedAt: earlier })
      .where(eq(schema.ticketBenefitEntitlements.id, benefit!.id));
    await db.update(schema.ticketBenefitRedemptionRecords).set({ createdAt: earlier, updatedAt: earlier })
      .where(eq(schema.ticketBenefitRedemptionRecords.id, redemption.body.redemptionEventId));
    const entry = { redemptionEventId: String(redemption.body.redemptionEventId), entitlementId: benefit!.id,
      ticketItemId: f.items[0]!.id, ownerUserId: f.buyer.id };
    const input = { actorUserId: actorId, reason: 'Confirmed that no benefit was handed over', showtimeId: f.show.id, entries: [entry] };
    const corrections = new BenefitRedemptionCorrectionService(db);
    const entitlement = async () => (await db.select().from(schema.ticketBenefitEntitlements)
      .where(eq(schema.ticketBenefitEntitlements.id, benefit!.id)))[0]!;
    const receipt = async () => (await db.select().from(schema.ticketBenefitRedemptionRecords)
      .where(eq(schema.ticketBenefitRedemptionRecords.id, entry.redemptionEventId)))[0]!;
    const correctionLedger = () => db.select().from(schema.ticketBenefitRedemptionCorrections)
      .where(eq(schema.ticketBenefitRedemptionCorrections.redemptionRecordId, entry.redemptionEventId));
    return { f, input, entry, corrections, attempt, entitlement, receipt, correctionLedger };
  }

  it('corrects an unfulfilled buyer handover once, preserves the receipt, and allows one new show-day handover', async () => {
    const { f, corrections, input, entry, attempt, entitlement, receipt, correctionLedger } = await earlyBuyerReceipt();
    const original = await receipt();
    const admin = new AdminBenefitsService(db, new AdminAuditService(db));
    const before = await admin.getOperationState(f.show.id);
    expect(before.redeemedCount).toBe(1);
    expect(await corrections.preview(input)).toMatchObject({ eligible: 1, alreadyCorrected: 0 });
    expect(await correctionLedger()).toHaveLength(0);
    expect((await entitlement()).state).toBe('redeemed');
    const results = await Promise.all([corrections.correct(input), corrections.correct(input)]);
    expect(results.map(result => result.corrected).sort()).toEqual([0, 1]);
    expect(results.map(result => result.alreadyCorrected).sort()).toEqual([0, 1]);
    expect(await correctionLedger()).toMatchObject([{ redemptionRecordId: entry.redemptionEventId, operatorUserId: actorId, reason: input.reason }]);
    expect(await receipt()).toEqual(original);
    expect(await admin.getOperationState(f.show.id)).toMatchObject({ redeemedCount: 0, resultLockedAt: before.resultLockedAt,
      history: [{ id: entry.redemptionEventId, result: 'corrected' }] });
    expect(await entitlement()).toMatchObject({ state: 'active', redeemedAt: null, redeemedByUserId: null });
    expect((await states(f))[0]).toMatchObject({ status: 'active', admissionState: 'not_entered' });
    expect((await buyerRedeem(f, entry.entitlementId, attempt)).body).toMatchObject({
      outcome: 'not_eligible', rejectionReason: 'BENEFIT_REDEMPTION_CORRECTED' });
    expect((await buyerRedeem(f, entry.entitlementId)).body).toMatchObject({
      outcome: 'not_eligible', rejectionReason: 'BENEFIT_NOT_OPEN' });

    await db.update(schema.showtimes).set({ dateTime: new Date() }).where(eq(schema.showtimes.id, f.show.id));
    const actual = await Promise.all([buyerRedeem(f, entry.entitlementId), buyerRedeem(f, entry.entitlementId)]);
    expect(actual.map(response => response.body.outcome).sort()).toEqual(['duplicate', 'redeemed']);
    expect(actual.find(response => response.body.outcome === 'redeemed')!.body.redemptionEventId).not.toBe(entry.redemptionEventId);
    expect((await buyerRedeem(f, entry.entitlementId, attempt)).body).toMatchObject({
      outcome: 'not_eligible', rejectionReason: 'BENEFIT_REDEMPTION_CORRECTED' });
    // An operator retry cannot undo the later, genuine handover.
    expect(await corrections.correct(input)).toMatchObject({ corrected: 0, alreadyCorrected: 1 });
    expect((await entitlement()).state).toBe('redeemed');
    expect((await admin.getOperationState(f.show.id)).redeemedCount).toBe(1);
  });

  it('allows a normal buyer cancellation only after the erroneous handover is corrected', async () => {
    const { f, corrections, input } = await earlyBuyerReceipt();
    await db.insert(schema.reservationSeats).values(f.items.map(item => ({ reservationId: f.order.id,
      seatId: item.seatKey, tierName: item.tierName, price: item.price, row: item.row, number: item.number })));
    const total = f.order.totalAmount;
    await db.insert(schema.seatInventories).values(f.items.map(item => ({ showtimeId: f.show.id,
      seatKey: item.seatKey, seatId: item.seatId, floorKey: item.floorKey, status: 'sold' as const })));
    const cancel = vi.fn(async (paymentKey: string, cancelReason: string, options?: { cancelAmount?: number }) => {
      const amount = options?.cancelAmount ?? total;
      return { paymentKey, currency: 'KRW', status: amount === total ? 'CANCELED' : 'PARTIAL_CANCELED',
        totalAmount: total, balanceAmount: total - amount,
        cancels: [{ cancelReason, cancelAmount: amount, cancelStatus: 'DONE', transactionKey: randomUUID() }] };
    });
    const provider = { cancelPayment: cancel, queryPayment: vi.fn().mockResolvedValue({
      status: 'DONE', totalAmount: total, balanceAmount: total, isPartialCancelable: true }) };
    const refunds = new RefundService(db, provider as never, new PaymentCancellationFinalizerService(db, { isAvailable: false } as never));
    const cancelBooking = () => refunds.requestRefund(f.order.id, f.buyer.id, 'Buyer cancellation');
    await expect(cancelBooking()).rejects.toThrow('특전을 수령한 티켓');
    expect(cancel).not.toHaveBeenCalled();
    await corrections.correct(input);
    const result = await cancelBooking();
    expect(result.refundTimeline?.currentState).toBe('COMPLETED');
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('validates the complete correction batch and actor before restoring any ticket', async () => {
    const { f, input, entry, corrections, entitlement, correctionLedger } = await earlyBuyerReceipt();
    const [narrow] = await db.insert(schema.users).values({ email: `${randomUUID()}@example.test`, name: 'Field staff',
      phone: '+821000000000', gender: 'unspecified', birthDate: '1990-01-01', role: 'admin', adminCapabilityBundle: 'scanner' }).returning();
    for (const actorUserId of [narrow!.id, f.buyer.id]) {
      await expect(corrections.correct({ ...input, actorUserId })).rejects.toThrow();
    }
    const missing = { ...entry, redemptionEventId: randomUUID(), entitlementId: randomUUID(), ticketItemId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' };
    await expect(corrections.correct({ ...input, entries: [entry, missing] })).rejects.toThrow();
    for (const mismatch of [{ ticketItemId: f.items[1]!.id }, { entitlementId: randomUUID() }, { ownerUserId: actorId }]) {
      await expect(corrections.correct({ ...input, entries: [{ ...entry, ...mismatch }] })).rejects.toThrow();
    }
    await db.update(schema.reservations).set({ userId: narrow!.id }).where(eq(schema.reservations.id, f.order.id));
    await expect(corrections.correct(input)).rejects.toThrow();
    await expect(corrections.correct({ ...input, entries: [{ ...entry, ownerUserId: narrow!.id }] })).rejects.toThrow();
    expect(await correctionLedger()).toHaveLength(0);
    expect((await entitlement()).state).toBe('redeemed');
  });

  it.each(['scanner', 'paid', 'entered', 'cancelled_ticket', 'cancelled_payment', 'same_day'] as const)(
    'declines correction for a %s handover and keeps its successful receipt', async scenario => {
      const { f, input, entry, corrections, correctionLedger, entitlement, receipt } = await earlyBuyerReceipt();
      switch (scenario) {
        case 'scanner':
          await db.update(schema.ticketBenefitRedemptionRecords).set({ redemptionChannel: 'scanner_qr' })
            .where(eq(schema.ticketBenefitRedemptionRecords.id, entry.redemptionEventId)); break;
        case 'paid':
          await db.update(schema.ticketBenefitEntitlements).set({ benefitKind: 'paid', source: 'purchase' })
            .where(eq(schema.ticketBenefitEntitlements.id, entry.entitlementId)); break;
        case 'entered':
          await db.update(schema.ticketItems).set({ admissionState: 'entered' }).where(eq(schema.ticketItems.id, entry.ticketItemId)); break;
        case 'cancelled_ticket':
          await db.update(schema.ticketItems).set({ status: 'cancelled' }).where(eq(schema.ticketItems.id, entry.ticketItemId)); break;
        case 'cancelled_payment':
          await db.update(schema.payments).set({ status: 'CANCELED' }).where(eq(schema.payments.id, f.payment.id)); break;
        case 'same_day':
          await db.update(schema.showtimes).set({ dateTime: new Date() }).where(eq(schema.showtimes.id, f.show.id)); break;
      }
      await expect(corrections.correct(input)).rejects.toThrow();
      expect(await correctionLedger()).toHaveLength(0);
      expect((await entitlement()).state).toBe('redeemed');
      expect((await receipt()).result).toBe('redeemed');
    });

  it('redeems included and individual purchased units on the owner device after entry with explicit actor audit', async () => {
    const f = await fixture();
    const [included] = await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, f.items[0]!.id));
    const paid = await db.insert(schema.ticketBenefitEntitlements).values([1, 2].map(() => ({
      showtimeId: f.show.id, ticketItemId: f.items[0]!.id, benefitIdentity: 'paid-hi-touch', benefitKind: 'paid' as const,
      displayCopySnapshot: included!.displayCopySnapshot, source: 'purchase' as const, state: 'active' as const,
    }))).returning();
    await consume(f);
    const first = await buyerRedeem(f, paid[0]!.id);
    expect(first.status).toBe(201); expect(first.body.outcome).toBe('redeemed');
    let rights = await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, f.items[0]!.id));
    expect(rights.find((r) => r.id === paid[0]!.id)?.state).toBe('redeemed');
    expect(rights.find((r) => r.id === paid[1]!.id)?.state).toBe('active');
    expect(rights.find((r) => r.id === included!.id)?.state).toBe('active');
    const attempt = randomUUID();
    const second = await buyerRedeem(f, included!.id, attempt);
    const retry = await buyerRedeem(f, included!.id, attempt);
    expect(second.body.outcome).toBe('redeemed');
    expect(retry.body.redemptionEventId).toBe(second.body.redemptionEventId);
    const records = await db.select().from(schema.ticketBenefitRedemptionRecords).where(eq(schema.ticketBenefitRedemptionRecords.showtimeId, f.show.id));
    expect(records).toHaveLength(2);
    expect(records.every((record) => record.redemptionChannel === 'buyer_device' && record.scannerUserId === f.buyer.id)).toBe(true);
    expect(JSON.stringify(records)).not.toContain(f.credentials[0]!.token);
    expect((await states(f)).map((item) => item.admissionState)).toEqual(['entered', 'not_entered']);
    rights = await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, f.items[1]!.id));
    expect(rights.every((right) => right.state === 'active')).toBe(true);
    const verified = await request(app.getHttpServer()).post('/field/check-in/verify').send({ token: f.credentials[0]!.token, showtimeId: f.show.id });
    expect(verified.body.ticket.benefitEntitlements).toHaveLength(3);
  });

  it('serializes simultaneous owner-device taps and scanner redemption of one coupon', async () => {
    const f = await fixture();
    const [benefit] = await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, f.items[0]!.id));
    const replies = await Promise.all([
      buyerRedeem(f, benefit!.id), buyerRedeem(f, benefit!.id),
      request(app.getHttpServer()).post('/field/benefits/redeem').send({ token: f.credentials[0]!.token, showtimeId: f.show.id,
        benefitEntitlementId: benefit!.id, deviceAttemptId: randomUUID(), confirmed: true }),
    ]);
    expect(replies.map((reply) => reply.body.outcome).sort()).toEqual(['duplicate', 'duplicate', 'redeemed']);
    const records = await db.select().from(schema.ticketBenefitRedemptionRecords).where(eq(schema.ticketBenefitRedemptionRecords.benefitEntitlementId, benefit!.id));
    expect(records.filter((record) => record.result === 'redeemed')).toHaveLength(1);
    expect((await states(f)).every((item) => item.admissionState === 'not_entered')).toBe(true);
  });

  it('rejects another owner even with their valid token, keeps scanner role restrictions, and requires confirmation', async () => {
    const f = await fixture(); const other = await fixture();
    const [benefit] = await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, f.items[0]!.id));
    const forbidden = await request(app.getHttpServer()).post('/tickets/benefits/redeem')
      .set('x-test-role', 'user').set('x-test-user-id', other.buyer.id)
      .send({ token: f.credentials[0]!.token, showtimeId: f.show.id, benefitEntitlementId: benefit!.id, deviceAttemptId: randomUUID(), confirmed: true });
    expect(forbidden.status).toBe(404);
    expect((await buyerRedeem(f, benefit!.id, randomUUID(), { confirmed: false })).status).toBe(400);
    const scanner = await request(app.getHttpServer()).post('/field/benefits/redeem')
      .set('x-test-role', 'user').set('x-test-user-id', f.buyer.id)
      .send({ token: f.credentials[0]!.token, showtimeId: f.show.id, benefitEntitlementId: benefit!.id, deviceAttemptId: randomUUID(), confirmed: true });
    expect(scanner.status).toBe(403);
    expect(await db.select().from(schema.ticketBenefitRedemptionRecords).where(eq(schema.ticketBenefitRedemptionRecords.showtimeId, f.show.id))).toHaveLength(0);
  });

  it.each(['cancelled', 'cancellation_pending', 'expired'] as const)('rejects owner-device use of %s tickets', async (status) => {
    const f = await fixture();
    const [benefit] = await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, f.items[0]!.id));
    await db.update(schema.ticketItems).set({ status }).where(eq(schema.ticketItems.id, f.items[0]!.id));
    const reply = await buyerRedeem(f, benefit!.id);
    expect(reply.body.outcome).toBe('inactive');
    expect((await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.id, benefit!.id)))[0]!.state).toBe('active');
  });

  it('binds replay to the owner device channel and checks ownership before returning an old receipt', async () => {
    const f = await fixture(); const other = await fixture();
    const [benefit] = await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, f.items[0]!.id));
    const attempt = randomUUID();
    const first = await buyerRedeem(f, benefit!.id, attempt);
    expect(first.body.outcome).toBe('redeemed');
    const scannerReplay = await request(app.getHttpServer()).post('/field/benefits/redeem')
      .set('x-test-user-id', f.buyer.id)
      .send({ token: f.credentials[0]!.token, showtimeId: f.show.id, benefitEntitlementId: benefit!.id, deviceAttemptId: attempt, confirmed: true });
    expect(scannerReplay.status).toBe(409);
    await db.update(schema.reservations).set({ userId: other.buyer.id }).where(eq(schema.reservations.id, f.order.id));
    expect((await buyerRedeem(f, benefit!.id, attempt)).status).toBe(404);
  });
  async function waitForLock(fragment: string) {
    for (let i = 0; i < 150; i += 1) {
      const result = await pool.query("select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like $1", [`%${fragment}%`]);
      if (result.rows[0].n > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Expected field transaction to wait on a PostgreSQL row lock');
  }

  it('rechecks cancellation after waiting for its transaction and never consumes stale verified rights', async () => {
    const f = await fixture(); const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN'); await blocker.query('SELECT id FROM reservations WHERE id=$1 FOR UPDATE', [f.order.id]);
      const pending = consume(f).then((response) => response);
      await waitForLock('INNER JOIN payments p');
      await blocker.query("UPDATE ticket_items SET status='cancellation_pending' WHERE id=$1", [f.items[0]!.id]);
      await blocker.query("UPDATE tickets SET status='revoked', revoked_at=now() WHERE ticket_item_id=$1", [f.items[0]!.id]);
      await blocker.query('COMMIT');
      expect((await pending).body.outcome).toBe('refunded_cancelled');
      expect((await states(f)).every((x) => x.admissionState === 'not_entered')).toBe(true);
    } finally { await blocker.query('ROLLBACK'); blocker.release(); }
  });

  it('preserves historical bulk admission and reports its time without synthesizing new success events', async () => {
    const f = await fixture(); const historicalAt = new Date('2026-07-04T10:00:00Z');
    await db.update(schema.ticketItems).set({ admissionState: 'entered', enteredAt: historicalAt }).where(eq(schema.ticketItems.reservationId, f.order.id));
    await db.update(schema.tickets).set({ usedAt: historicalAt }).where(eq(schema.tickets.reservationId, f.order.id));
    const response = await request(app.getHttpServer()).post('/field/check-in/verify').send({ token: f.credentials[1]!.token, showtimeId: f.show.id });
    expect(response.body).toMatchObject({ outcome: 'already_used', priorScan: { scannedAt: historicalAt.toISOString() } });
    expect((await consume(f, 1)).body.outcome).toBe('already_used');
    expect((await states(f)).map((x) => x.enteredAt)).toEqual([historicalAt, historicalAt]);
    expect((await db.select().from(schema.ticketScanEvents).where(eq(schema.ticketScanEvents.reservationId, f.order.id))).every((x) => x.result !== 'success')).toBe(true);
  });

  it('refuses reusing an admission attempt for another ticket', async () => {
    const f = await fixture(); const attempt = randomUUID();
    expect((await consume(f, 0, attempt)).body.outcome).toBe('entered');
    expect((await consume(f, 1, attempt)).status).toBe(409);
    expect((await states(f))[1]!.admissionState).toBe('not_entered');
  });

  it('keeps offline duplicates and cancellation conflicts separate from successful replay', async () => {
    const f = await fixture(); await consume(f);
    await db.update(schema.ticketItems).set({ status: 'cancellation_pending' }).where(eq(schema.ticketItems.id, f.items[1]!.id));
    const response = await request(app.getHttpServer()).post('/field/check-in/offline-sync').send({ attempts: f.credentials.map((credential) => ({
      deviceAttemptId: randomUUID(), scannerUserId: actorId, showtimeId: f.show.id, attemptedAt: new Date().toISOString(),
      token: credential.token, redactedTokenRef: 'redacted-test-token', syncState: 'pending',
    })) });
    expect(response.body.results.map((x: { syncState: string; outcome: string }) => [x.syncState, x.outcome]))
      .toEqual([['rejected', 'already_used'], ['rejected', 'refunded_cancelled']]);
    expect((await states(f))[1]!.admissionState).toBe('not_entered');
  });

  it.each(['wrong_showtime', 'not_eligible', 'inactive', 'tampered'] as const)('rejects %s benefit redemption and stores no raw QR', async (outcome) => {
    const f = await fixture();
    const [entitlement] = await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, f.items[0]!.id));
    if (outcome === 'inactive') await db.update(schema.ticketBenefitEntitlements).set({ state: 'inactive' }).where(eq(schema.ticketBenefitEntitlements.id, entitlement!.id));
    const input = {
      token: outcome === 'tampered' ? 'forged-qr' : f.credentials[outcome === 'not_eligible' ? 1 : 0]!.token,
      showtimeId: outcome === 'wrong_showtime' ? randomUUID() : f.show.id, benefitEntitlementId: entitlement!.id,
      deviceAttemptId: randomUUID(), confirmed: true,
    };
    const response = await request(app.getHttpServer()).post('/field/benefits/redeem').send(input);
    expect(response.status).toBe(201); expect(response.body.outcome).toBe(outcome);
    const replay = await request(app.getHttpServer()).post('/field/benefits/redeem').send(input);
    expect(replay.status).toBe(201); expect(replay.body.outcome).toBe(outcome);
    const records = await db.select().from(schema.ticketBenefitRedemptionRecords).where(eq(schema.ticketBenefitRedemptionRecords.showtimeId, f.show.id));
    expect(records).toHaveLength(1); expect(records[0]!.result).toBe(outcome);
    expect(JSON.stringify(records)).not.toContain(f.credentials[0]!.token); expect(records[0]!.redactedTokenRef).not.toContain('forged-qr');
  });

  it('redeems after entry, replays the same receipt, and locks configuration without removing used rights', async () => {
    const f = await fixture(); await consume(f);
    const [entitlement] = await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, f.items[0]!.id));
    const input = { token: f.credentials[0]!.token, showtimeId: f.show.id, benefitEntitlementId: entitlement!.id, deviceAttemptId: randomUUID(), confirmed: true };
    const first = await request(app.getHttpServer()).post('/field/benefits/redeem').send(input);
    const retry = await request(app.getHttpServer()).post('/field/benefits/redeem').send(input);
    expect(first.body.outcome).toBe('redeemed'); expect(retry.body).toMatchObject({ outcome: 'redeemed', redemptionEventId: first.body.redemptionEventId });
    const admin = new AdminBenefitsService(db, new AdminAuditService(db));
    const config = await admin.getConfiguration(f.show.id);
    await expect(admin.saveConfiguration(f.show.id, actorId, { benefits: config!.benefits, reason: 'Must remain locked' })).rejects.toThrow();
    const verified = await request(app.getHttpServer()).post('/field/check-in/verify').send({ token: f.credentials[0]!.token, showtimeId: f.show.id });
    expect(verified.body.ticket.benefitEntitlements[0].state).toBe('redeemed');
    expect((await states(f))[1]!.admissionState).toBe('not_entered');
  });

  it('serializes configuration changes behind an in-flight first redemption', async () => {
    const f = await fixture(); const blocker = await pool.connect(); const admin = new AdminBenefitsService(db, new AdminAuditService(db));
    const config = await admin.getConfiguration(f.show.id);
    const [entitlement] = await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, f.items[0]!.id));
    try {
      await blocker.query('BEGIN'); await blocker.query('SELECT id FROM reservations WHERE id=$1 FOR UPDATE', [f.order.id]);
      const redeem = request(app.getHttpServer()).post('/field/benefits/redeem').send({ token: f.credentials[0]!.token,
        showtimeId: f.show.id, benefitEntitlementId: entitlement!.id, deviceAttemptId: randomUUID(), confirmed: true }).then((r) => r);
      await waitForLock('INNER JOIN payments p');
      const change = admin.saveConfiguration(f.show.id, actorId, { benefits: config!.benefits, reason: 'Concurrent edit' }).then(() => 'saved', () => 'locked');
      await waitForLock('FROM showtimes');
      await blocker.query('COMMIT');
      expect((await redeem).body.outcome).toBe('redeemed'); expect(await change).toBe('locked');
    } finally { await blocker.query('ROLLBACK'); blocker.release(); }
  });

  it('lists showtime labels only with field verification permission', async () => {
    const f = await fixture();
    const response = await request(app.getHttpServer()).get('/field/check-in/showtimes');
    expect(response.status).toBe(200); expect(response.body).toContainEqual(expect.objectContaining({ id: f.show.id, title: f.event.title }));
    expect((await request(app.getHttpServer()).get('/field/check-in/showtimes').set('x-test-bundle', 'finance')).status).toBe(403);
  });

  it('binds a rejected entry receipt to the requested showtime as well as the actual ticket', async () => {
    const f = await fixture(); const input = { token: f.credentials[0]!.token, showtimeId: randomUUID() as string, deviceAttemptId: randomUUID(), confirmed: true };
    const send = (body: typeof input) => request(app.getHttpServer()).post('/field/check-in/consume').send(body);
    const first = await send(input); expect(first.body.outcome).toBe('wrong_showtime');
    const replay = await send(input); expect(replay.status).toBe(201);
    expect(replay.body).toMatchObject({ outcome: 'wrong_showtime', scanEventId: first.body.scanEventId });
    expect((await send({ ...input, showtimeId: f.show.id })).status).toBe(409);
  });

  it('binds a rejected benefit receipt to its requested showtime', async () => {
    const f = await fixture();
    const [entitlement] = await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, f.items[0]!.id));
    const input = { token: f.credentials[0]!.token, showtimeId: randomUUID() as string, benefitEntitlementId: entitlement!.id, deviceAttemptId: randomUUID(), confirmed: true };
    const send = (body: typeof input) => request(app.getHttpServer()).post('/field/benefits/redeem').send(body);
    expect((await send(input)).body.outcome).toBe('wrong_showtime');
    expect((await send(input)).body.outcome).toBe('wrong_showtime');
    expect((await send({ ...input, showtimeId: f.show.id })).status).toBe(409);
  });

  it('rejects a real signed QR with a changed signature without server errors or permanent offline pending', async () => {
    const f = await fixture(); const parts = f.credentials[0]!.token.split('.');
    parts[2] = (parts[2]!.startsWith('a') ? 'b' : 'a') + parts[2]!.slice(1); const altered = parts.join('.');
    const verified = await request(app.getHttpServer()).post('/field/check-in/verify').send({ token: altered, showtimeId: f.show.id });
    expect(verified.status).toBe(201); expect(verified.body.outcome).toBe('tampered');
    const synced = await request(app.getHttpServer()).post('/field/check-in/offline-sync').send({ attempts: [{ token: altered,
      showtimeId: f.show.id, scannerUserId: actorId, deviceAttemptId: randomUUID(), attemptedAt: new Date().toISOString(),
      redactedTokenRef: 'test-redacted-token', syncState: 'pending' }] });
    expect(synced.body.results[0]).toMatchObject({ syncState: 'rejected', outcome: 'tampered' });
  });

  it('classifies a signed expired JWT as expired and does not consume its ticket', async () => {
    const f = await fixture(); const jwt = new JwtService();
    const payload = jwt.decode(f.credentials[0]!.token) as Record<string, unknown>;
    const expired = await jwt.signAsync({ ...payload, exp: Math.floor(Date.now() / 1000) - 10 }, {
      secret: 'field-test-signing-secret-at-least-32-characters', algorithm: 'HS256', noTimestamp: true,
    });
    const verified = await request(app.getHttpServer()).post('/field/check-in/verify').send({ token: expired, showtimeId: f.show.id });
    expect(verified.status).toBe(201); expect(verified.body.outcome).toBe('expired');
    expect((await states(f)).every((x) => x.admissionState === 'not_entered')).toBe(true);
  });

  it('allows concurrent admission and first benefit redemption without a showtime foreign-key deadlock', async () => {
    const f = await fixture(); const blocker = await pool.connect();
    const [entitlement] = await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, f.items[0]!.id));
    try {
      await blocker.query('BEGIN'); await blocker.query('SELECT id FROM tickets WHERE id=$1 FOR UPDATE', [f.credentials[0]!.id]);
      const admission = consume(f).then((response) => response);
      await waitForLock('SELECT id FROM tickets');
      const redemption = request(app.getHttpServer()).post('/field/benefits/redeem').send({ token: f.credentials[0]!.token,
        showtimeId: f.show.id, benefitEntitlementId: entitlement!.id, deviceAttemptId: randomUUID(), confirmed: true }).then((response) => response);
      await waitForLock('INNER JOIN payments p');
      await blocker.query('COMMIT');
      const results = await Promise.all([admission, redemption]);
      expect(results.map((result) => result.status)).toEqual([201, 201]);
      expect(results.map((result) => result.body.outcome)).toEqual(['entered', 'redeemed']);
    } finally { await blocker.query('ROLLBACK'); blocker.release(); }
  });

  function verify(token: string, showtimeId: string, deviceAttemptId?: string) {
    return request(app.getHttpServer()).post('/field/check-in/verify')
      .send({ token, showtimeId, ...(deviceAttemptId ? { deviceAttemptId } : {}) });
  }
  function monitorSummary(f: Awaited<ReturnType<typeof fixture>>) {
    return new FieldMonitorService(db).getSummary({ eventId: f.event.id, showtimeId: f.show.id });
  }
  function monitorLogs(f: Awaited<ReturnType<typeof fixture>>) {
    return request(app.getHttpServer()).get('/field/monitor/logs').query({ eventId: f.event.id, showtimeId: f.show.id });
  }

  it('requires entry permission as well as sync permission to confirm offline admissions (audit #111)', async () => {
    const f = await fixture();
    const attempt = { deviceAttemptId: randomUUID(), scannerUserId: actorId, showtimeId: f.show.id, attemptedAt: new Date().toISOString(),
      token: f.credentials[0]!.token, redactedTokenRef: 'redacted-test-token', syncState: 'pending' };
    const denied = await request(app.getHttpServer()).post('/field/check-in/offline-sync')
      .set('x-test-capabilities', 'field.scan.verify,field.scan.sync').send({ attempts: [attempt] });
    expect(denied.status).toBe(403);
    expect((await states(f)).every((x) => x.admissionState === 'not_entered')).toBe(true);
    const allowed = await request(app.getHttpServer()).post('/field/check-in/offline-sync')
      .set('x-test-capabilities', 'field.scan.sync,field.scan.consume').send({ attempts: [attempt] });
    expect(allowed.status).toBe(201);
    expect(allowed.body.results[0]).toMatchObject({ syncState: 'synced', outcome: 'entered' });
  });

  it('records verify-stage rejections once per scan attempt and counts cancelled bookings at the gate (audit #113, #114)', async () => {
    const f = await fixture();
    await db.update(schema.reservations).set({ status: 'CANCELLED' }).where(eq(schema.reservations.id, f.order.id));
    await db.update(schema.ticketItems).set({ status: 'cancelled' }).where(eq(schema.ticketItems.reservationId, f.order.id));
    const attempt = randomUUID();
    for (const response of [await verify(f.credentials[0]!.token, f.show.id, attempt), await verify(f.credentials[0]!.token, f.show.id, attempt)]) {
      expect(response.status).toBe(201); expect(response.body.outcome).toBe('refunded_cancelled');
    }
    const rows = await db.select().from(schema.ticketScanEvents).where(eq(schema.ticketScanEvents.reservationId, f.order.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ result: 'refunded_cancelled', requestedShowtimeId: f.show.id, showtimeId: f.show.id,
      deviceAttemptId: `verify:${attempt}`, source: 'online', syncState: 'not_required' });
    expect(rows[0]!.metadata).toMatchObject({ stage: 'verify' });
    expect(JSON.stringify(rows)).not.toContain(f.credentials[0]!.token);
    const summary = await monitorSummary(f);
    expect(summary.rejectedScanCount).toBe(1);
    expect(summary.latestAbnormalAlerts).toContainEqual(expect.objectContaining({ type: 'refunded_cancelled_attempt', count: 1 }));
    expect((await monitorLogs(f)).body).toContainEqual(expect.objectContaining({ outcome: 'refunded_cancelled', reservationNumber: f.order.reservationNumber }));
  });

  it('does not count the re-check right after entry as a duplicate but records a later scan of the used seat (audit #113)', async () => {
    const f = await fixture(); const attempt = randomUUID();
    expect((await verify(f.credentials[0]!.token, f.show.id, attempt)).body.processable).toBe(true);
    expect((await consume(f, 0, attempt)).body.outcome).toBe('entered');
    expect((await verify(f.credentials[0]!.token, f.show.id, attempt)).body.outcome).toBe('already_used');
    expect((await monitorSummary(f)).duplicateScanCount).toBe(0);
    const later = randomUUID();
    expect((await verify(f.credentials[0]!.token, f.show.id, later)).body.outcome).toBe('already_used');
    expect((await verify(f.credentials[0]!.token, f.show.id, later)).body.outcome).toBe('already_used');
    expect(await monitorSummary(f)).toMatchObject({ enteredCount: 1, duplicateScanCount: 1 });
    // A verify record is never replayed as an admission receipt.
    expect((await consume(f, 0, `verify:${later}`)).status).toBe(409);
  });

  it('records an unverifiable QR at the gate showtime without inventing a ticket (audit #113)', async () => {
    const f = await fixture(); const attempt = randomUUID();
    expect((await verify('forged-qr-content', f.show.id, attempt)).body.outcome).toBe('tampered');
    expect((await verify('forged-qr-content', f.show.id, attempt)).body.outcome).toBe('tampered');
    const rows = await db.select().from(schema.ticketScanEvents).where(eq(schema.ticketScanEvents.deviceAttemptId, `verify:${attempt}`));
    expect(rows).toEqual([expect.objectContaining({ result: 'tampered', ticketId: null, ticketItemId: null, reservationId: null,
      showtimeId: null, requestedShowtimeId: f.show.id })]);
    const summary = await monitorSummary(f);
    expect(summary.rejectedScanCount).toBe(1);
    expect(summary.latestAbnormalAlerts).toContainEqual(expect.objectContaining({ type: 'rejected_tampered_scan', count: 1 }));
    const logs = await monitorLogs(f);
    expect(logs.status).toBe(200);
    expect(logs.body).toEqual([expect.objectContaining({ outcome: 'tampered', reservationNumber: null, seatLabel: null,
      eventId: f.event.id, showtimeId: f.show.id })]);
    expect(JSON.stringify(logs.body)).not.toContain('forged-qr-content');
    // Only an unverifiable QR may lack ticket identity.
    await expect(db.insert(schema.ticketScanEvents).values({ requestedShowtimeId: f.show.id, scannerUserId: actorId,
      result: 'refunded_cancelled' })).rejects.toThrow();
  });

  it('attributes a wrong-showtime scan to the gate that saw it instead of the ticket showtime (audit #114)', async () => {
    const gate = await fixture(); const other = await fixture();
    const wrong = await request(app.getHttpServer()).post('/field/check-in/consume').send({ token: other.credentials[0]!.token,
      showtimeId: gate.show.id, deviceAttemptId: randomUUID(), confirmed: true });
    expect(wrong.body.outcome).toBe('wrong_showtime');
    expect(await monitorSummary(gate)).toMatchObject({ rejectedScanCount: 1 });
    expect((await monitorSummary(gate)).latestAbnormalAlerts).toContainEqual(expect.objectContaining({ type: 'rejected_tampered_scan', count: 1 }));
    expect(await monitorSummary(other)).toMatchObject({ rejectedScanCount: 0, latestAbnormalAlerts: [] });
    expect((await monitorLogs(gate)).body).toEqual([expect.objectContaining({ outcome: 'wrong_showtime',
      reservationNumber: other.order.reservationNumber, showtimeId: gate.show.id, eventId: gate.event.id })]);
    expect((await monitorLogs(other)).body).toEqual([]);
  });

  it('backfills the gate showtime of existing scan events from their metadata (audit #114)', async () => {
    const gate = await fixture(); const other = await fixture();
    const legacy = (metadata: Record<string, unknown> | null) => ({ ticketId: other.credentials[0]!.id, ticketItemId: other.items[0]!.id,
      reservationId: other.order.id, showtimeId: other.show.id, scannerUserId: actorId, result: 'wrong_showtime' as const, metadata });
    const [withMetadata, withoutMetadata, invalidMetadata] = await db.insert(schema.ticketScanEvents).values([
      legacy({ requestedShowtimeId: gate.show.id }), legacy(null), legacy({ requestedShowtimeId: 'not-a-uuid' }),
    ]).returning();
    const migrationsDir = 'src/database/migrations';
    const journal = JSON.parse(readFileSync(`${migrationsDir}/meta/_journal.json`, 'utf8')) as { entries: Array<{ tag: string }> };
    const tag = journal.entries.find((entry) => entry.tag.endsWith('_field_scan_event_attribution'))!.tag;
    const backfill = readFileSync(`${migrationsDir}/${tag}.sql`, 'utf8').split('--> statement-breakpoint')
      .map((statement) => statement.trim()).find((statement) => statement.startsWith('UPDATE'))!;
    await pool.query(backfill);
    const rows = await db.select().from(schema.ticketScanEvents).where(eq(schema.ticketScanEvents.reservationId, other.order.id));
    const byId = new Map(rows.map((row) => [row.id, row.requestedShowtimeId]));
    expect(byId.get(withMetadata!.id)).toBe(gate.show.id);
    expect(byId.get(withoutMetadata!.id)).toBe(other.show.id);
    expect(byId.get(invalidMetadata!.id)).toBe(other.show.id);
  });

  it('filters monitor logs by outcome with the results the duplicate KPI counts (audit #113, #114)', async () => {
    const f = await fixture();
    expect((await consume(f)).body.outcome).toBe('entered');
    // A later rescan of the used seat is recorded as already_used.
    expect((await verify(f.credentials[0]!.token, f.show.id, randomUUID())).body.outcome).toBe('already_used');
    expect((await verify('forged-qr-content', f.show.id, randomUUID())).body.outcome).toBe('tampered');
    const logs = (outcome: string) => request(app.getHttpServer()).get('/field/monitor/logs')
      .query({ eventId: f.event.id, showtimeId: f.show.id, outcome });

    const duplicates = await logs('duplicate');
    expect(duplicates.status).toBe(200);
    expect(duplicates.body).toEqual([expect.objectContaining({ outcome: 'already_used', reservationNumber: f.order.reservationNumber })]);
    expect((await monitorSummary(f)).duplicateScanCount).toBe(1);
    expect((await logs('tampered')).body).toEqual([expect.objectContaining({ outcome: 'tampered', reservationNumber: null })]);
    expect((await logs('entered')).body).toEqual([expect.objectContaining({ outcome: 'entered' })]);
    expect((await logs('wrong_showtime')).body).toEqual([]);
  });

  it('serializes an unverifiable consume behind a valid consume of the same attempt instead of failing with 500 (audit #113)', async () => {
    const f = await fixture(); const attempt = randomUUID(); const blocker = await pool.connect();
    let forgedSettled = false;
    try {
      await blocker.query('BEGIN'); await blocker.query('SELECT id FROM reservations WHERE id=$1 FOR UPDATE', [f.order.id]);
      // The valid consume holds the attempt lock and has found no receipt yet.
      const valid = consume(f, 0, attempt).then((response) => response);
      await waitForLock('INNER JOIN payments p');
      const forged = request(app.getHttpServer()).post('/field/check-in/consume')
        .send({ token: 'forged-qr-content', showtimeId: f.show.id, deviceAttemptId: attempt, confirmed: true })
        .then((response) => { forgedSettled = true; return response; });
      for (let i = 0; i < 150 && !forgedSettled; i += 1) {
        const waiting = await pool.query("select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like '%pg_advisory_xact_lock%'");
        if (waiting.rows[0].n > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await blocker.query('COMMIT');
      const [validResponse, forgedResponse] = await Promise.all([valid, forged]);
      expect([validResponse.status, forgedResponse.status]).toEqual([201, 201]);
      expect(validResponse.body.outcome).toBe('entered');
      expect(forgedResponse.body.outcome).toBe('tampered');
      const receipts = await db.select().from(schema.ticketScanEvents).where(eq(schema.ticketScanEvents.deviceAttemptId, attempt));
      expect(receipts).toEqual([expect.objectContaining({ result: 'success', ticketItemId: f.items[0]!.id })]);
    } finally { await blocker.query('ROLLBACK'); blocker.release(); }
  });

  it('gives up a benefit redemption with a retryable 409 while a payment holds the showtime, then redeems the same request (D6)', async () => {
    const f = await fixture(); const blocker = await pool.connect();
    const [entitlement] = await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.ticketItemId, f.items[0]!.id));
    const input = { token: f.credentials[0]!.token, showtimeId: f.show.id, benefitEntitlementId: entitlement!.id, deviceAttemptId: randomUUID(), confirmed: true };
    try {
      // Payment confirmation share-locks the showtime row while it issues tickets.
      await blocker.query('BEGIN'); await blocker.query('SELECT id FROM showtimes WHERE id=$1 FOR SHARE', [f.show.id]);
      const started = Date.now();
      const blocked = await request(app.getHttpServer()).post('/field/benefits/redeem').send(input);
      expect(Date.now() - started).toBeLessThan(6000);
      expect(blocked.status).toBe(409);
      expect(blocked.body.message).toBe('같은 회차 결제 처리와 겹쳐 특전 지급을 확인하지 못했습니다. 실물을 지급하지 말고 같은 요청으로 다시 확인해주세요.');
      const records = await db.select().from(schema.ticketBenefitRedemptionRecords)
        .where(eq(schema.ticketBenefitRedemptionRecords.deviceAttemptId, input.deviceAttemptId));
      expect(records).toHaveLength(0);
      const [unchanged] = await db.select().from(schema.ticketBenefitEntitlements).where(eq(schema.ticketBenefitEntitlements.id, entitlement!.id));
      expect(unchanged!.state).toBe('active');
    } finally { await blocker.query('ROLLBACK'); blocker.release(); }

    const retried = await request(app.getHttpServer()).post('/field/benefits/redeem').send(input);
    expect(retried.status).toBe(201);
    expect(retried.body.outcome).toBe('redeemed');
  });

  it('lists today\'s showtimes first even when more than 200 later showtimes exist (audit #112)', async () => {
    const [event] = await db.insert(schema.performances).values({ title: 'Long run', genre: 'artist_celebrity', ageRating: 'All ages',
      status: 'selling', publishState: 'published', startDate: new Date('2026-01-01'), endDate: new Date('2098-12-31') }).returning();
    try {
      const now = Date.now();
      const [past] = await db.insert(schema.showtimes).values({ performanceId: event!.id, dateTime: new Date(now - 3 * 86_400_000) }).returning();
      const [today] = await db.insert(schema.showtimes).values({ performanceId: event!.id, dateTime: new Date(now + 3_600_000) }).returning();
      const later = await db.insert(schema.showtimes).values(Array.from({ length: 205 }, (_, index) => ({
        performanceId: event!.id, dateTime: new Date(Date.UTC(2098, 0, 1) + index * 86_400_000) }))).returning();
      const response = await request(app.getHttpServer()).get('/field/check-in/showtimes');
      expect(response.status).toBe(200);
      const ids = (response.body as Array<{ id: string }>).map((showtime) => showtime.id);
      expect(ids).toHaveLength(200);
      expect(ids).toContain(today!.id);
      expect(ids).not.toContain(past!.id);
      expect(ids.indexOf(today!.id)).toBeLessThan(ids.indexOf(later[0]!.id));
      const times = (response.body as Array<{ dateTime: string }>).map((showtime) => new Date(showtime.dateTime).getTime());
      expect(times).toEqual([...times].sort((a, b) => a - b));
    } finally {
      await db.delete(schema.performances).where(eq(schema.performances.id, event!.id));
    }
  });

});

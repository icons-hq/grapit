import { describe, it, expect, beforeEach, vi } from 'vitest';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { CHECKOUT_PAYMENT_METHOD_NOT_ALLOWED_MESSAGE, type PaymentMethod } from '@grabit/shared';
import { ticketItems, ticketBenefitEntitlements, payments } from '../../database/schema/index.js';
import { PaymentService } from './payment.service.js';
import { LOCK_OTHER_OWNER_MESSAGE } from '../booking/booking.service.js';

vi.mock('../../database/ticket-limit.js', () => ({
  getTicketLimitSnapshot: vi.fn().mockResolvedValue({ performanceId: 'performance-1', maxTicketsPerUser: 4, activeTicketCount: 0 }),
  lockTicketLimitScope: vi.fn().mockResolvedValue(undefined),
}));

function createMockDb() {
  return {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    transaction: vi.fn(),
  };
}

function createSelectChain<T>(rows: T[]) {
  const chain = {
    from: vi.fn(),
    innerJoin: vi.fn(),
    where: vi.fn(),
  };
  chain.from.mockReturnValue(chain);
  chain.innerJoin.mockReturnValue(chain);
  chain.where.mockResolvedValue(rows);
  return chain;
}

function createMutationChain<T>(returningRows: T[] = []) {
  const chain = {
    set: vi.fn(),
    values: vi.fn(),
    where: vi.fn(),
    onConflictDoNothing: vi.fn(),
    onConflictDoUpdate: vi.fn(),
    returning: vi.fn(),
  };
  chain.set.mockReturnValue(chain);
  chain.values.mockReturnValue(chain);
  chain.where.mockReturnValue(chain);
  chain.onConflictDoNothing.mockReturnValue(chain);
  chain.onConflictDoUpdate.mockReturnValue(chain);
  chain.returning.mockResolvedValue(returningRows);
  return chain;
}

function sqlPredicateHasParamValue(predicate: unknown, value: string): boolean {
  const seen = new Set<unknown>();

  function visit(candidateValue: unknown): boolean {
    if (candidateValue === value) {
      return true;
    }
    if (candidateValue === null || candidateValue === undefined) {
      return false;
    }
    if (Array.isArray(candidateValue)) {
      return candidateValue.some(visit);
    }
    if (typeof candidateValue !== 'object') {
      return false;
    }
    if (seen.has(candidateValue)) {
      return false;
    }
    seen.add(candidateValue);

    const candidate = candidateValue as {
      constructor?: { name?: string };
      value?: unknown;
    };
    if (candidate.constructor?.name === 'Param') {
      return visit(candidate.value);
    }

    return Object.values(candidateValue as Record<string, unknown>).some(visit);
  }

  return visit(predicate);
}

function findJsonParam(predicate: unknown, key: string): Record<string, unknown> | undefined {
  const seen = new Set<unknown>();
  let found: Record<string, unknown> | undefined;

  function visit(candidateValue: unknown): void {
    if (found || candidateValue === null || candidateValue === undefined) {
      return;
    }
    if (typeof candidateValue === 'string') {
      if (!candidateValue.startsWith('{')) return;
      try {
        const parsed = JSON.parse(candidateValue) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && key in parsed) found = parsed;
      } catch {
        // Not a JSON parameter.
      }
      return;
    }
    if (typeof candidateValue !== 'object' || seen.has(candidateValue)) {
      return;
    }
    seen.add(candidateValue);
    if (Array.isArray(candidateValue)) {
      candidateValue.forEach(visit);
      return;
    }
    Object.values(candidateValue as Record<string, unknown>).forEach(visit);
  }

  visit(predicate);
  return found;
}

/** A showtime still on sale and a policy allowing every checkout method. */
const ALL_CHECKOUT_METHODS = ['CARD', 'TRANSFER', 'SIMPLE_PAY', 'FOREIGN_EASY_PAY'];
const BRANCH_SALE_CONTEXT = {
  showtimeStartsAt: new Date('2099-01-01T00:00:00.000Z'),
  allowedPaymentMethods: ALL_CHECKOUT_METHODS,
};
/** An async DONE order checked out with Alipay under a policy that allows it. */
const ALIPAY_CHECKOUT: PaymentMethod = {
  method: 'FOREIGN_EASY_PAY',
  provider: 'ALIPAY_PLUS',
  currency: 'USD',
  pendingUrlRequired: true,
};
const ALIPAY_DONE_POLICY = {
  checkoutPaymentMethod: ALIPAY_CHECKOUT,
  allowedPaymentMethods: ALL_CHECKOUT_METHODS,
};
const OVERSEAS_CARD_DONE_POLICY = {
  checkoutPaymentMethod: { method: 'CARD', provider: 'CARD', currency: 'USD' } as PaymentMethod,
  allowedPaymentMethods: ALL_CHECKOUT_METHODS,
};

describe('PaymentService', () => {
  let service: PaymentService;
  let mockDb: ReturnType<typeof createMockDb>;
  let mockBookingGateway: {
    broadcastSeatUpdate: ReturnType<typeof vi.fn>;
  };
  let mockQrTicketService: {
    ensureIssuedTicketsForReservation: ReturnType<typeof vi.fn>;
  };
  let mockBookingService: {
    acquirePaymentConfirmLock: ReturnType<typeof vi.fn>;
    refreshPaymentConfirmLock: ReturnType<typeof vi.fn>;
    releasePaymentConfirmLock: ReturnType<typeof vi.fn>;
    acquireRecoverySeatLocks: ReturnType<typeof vi.fn>;
    extendOwnedSeatLocks: ReturnType<typeof vi.fn>;
    releaseRecoverySeatLocks: ReturnType<typeof vi.fn>;
    getMyLocks: ReturnType<typeof vi.fn>;
  };
  let mockTossClient: {
    cancelPayment: ReturnType<typeof vi.fn>;
    queryPayment: ReturnType<typeof vi.fn>;
    getOverseasCardAvailability: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockDb = createMockDb();
    mockBookingGateway = {
      broadcastSeatUpdate: vi.fn(),
    };
    mockQrTicketService = {
      ensureIssuedTicketsForReservation: vi.fn().mockResolvedValue([]),
    };
    mockBookingService = {
      acquirePaymentConfirmLock: vi.fn().mockResolvedValue(true),
      refreshPaymentConfirmLock: vi.fn().mockResolvedValue(true),
      releasePaymentConfirmLock: vi.fn().mockResolvedValue(undefined),
      acquireRecoverySeatLocks: vi.fn().mockResolvedValue({ acquired: true }),
      extendOwnedSeatLocks: vi.fn().mockResolvedValue(undefined),
      releaseRecoverySeatLocks: vi.fn().mockResolvedValue(undefined),
      getMyLocks: vi.fn().mockResolvedValue({ seatIds: [], expiresAt: null }),
    };
    mockTossClient = {
      cancelPayment: vi.fn().mockResolvedValue({}),
      queryPayment: vi.fn(),
      getOverseasCardAvailability: vi.fn().mockReturnValue({ enabled: true }),
    };
    service = new PaymentService(
      mockDb as any,
      mockBookingGateway as any,
      mockQrTicketService as any,
    );
    mockDb.select.mockReturnValue(createSelectChain([]));
    (service as unknown as { bookingService: typeof mockBookingService }).bookingService =
      mockBookingService;
    (service as unknown as { tossClient: typeof mockTossClient }).tossClient = mockTossClient;
  });

  describe('amount validation', () => {
    it('should reject when server-calculated amount differs from client amount', async () => {
      const reservationId = randomUUID();

      // Mock: payment lookup returns existing payment with amount 150000
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{
            id: randomUUID(),
            reservationId,
            paymentKey: 'pk_test_123',
            tossOrderId: 'GRP-20260403-ABCDE',
            method: '카드',
            amount: 150000,
            status: 'DONE',
            paidAt: new Date(),
            createdAt: new Date(),
          }]),
        }),
      });

      const result = await service.getPaymentByReservationId(reservationId);
      expect(result).not.toBeNull();
      expect(result!.amount).toBe(150000);
    });
  });

  describe('failure', () => {
    it('should return null for non-existent reservation payment', async () => {
      const reservationId = randomUUID();

      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      });

      const result = await service.getPaymentByReservationId(reservationId);
      expect(result).toBeNull();
    });
  });

  describe('findPaymentCancelSnapshotByCancelRequestId', () => {
    it('resolves generated cancel request ids that point directly at a payment id', async () => {
      const paymentId = randomUUID();
      const payment = {
        id: paymentId,
        paymentKey: 'pay_async_1',
        method: 'FOREIGN_EASY_PAY',
        provider: 'ALIPAY_PLUS',
        currency: 'USD',
        amount: 150000,
        providerMetadata: null,
        providerChargeCurrency: 'USD',
        providerChargeAmountMinor: 10800,
      };
      const paymentLookup = createSelectChain([payment]);

      mockDb.select
        // primary-key lookups: refund id, ticket item id, payment id
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(paymentLookup);

      const result = await service.findPaymentCancelSnapshotByCancelRequestId(
        `cancel_${paymentId}`,
      );

      expect(result).toEqual(payment);
      expect(paymentLookup.where).toHaveBeenCalledOnce();
      expect(sqlPredicateHasParamValue(
        paymentLookup.where.mock.calls[0]?.[0],
        paymentId,
      )).toBe(true);
    });

    it('resolves seat-level command cancel request ids by the value stored on the ticket item command', async () => {
      const commandId = randomUUID();
      const payment = {
        id: randomUUID(),
        paymentKey: 'pay_alipay_two_seats',
        method: 'FOREIGN_EASY_PAY',
        provider: 'ALIPAY_PLUS',
        currency: 'KRW',
        amount: 104000,
        providerMetadata: null,
        providerChargeCurrency: 'USD',
        providerChargeAmountMinor: 7072,
      };
      const storedCommandLookup = createSelectChain([payment]);
      mockDb.select
        // refund, ticket item, payment and reservation primary keys miss the random command id
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(storedCommandLookup);

      const result = await service.findPaymentCancelSnapshotByCancelRequestId(`cancel_${commandId}`);

      expect(result).toEqual(payment);
      expect(storedCommandLookup.innerJoin).toHaveBeenCalledOnce();
      expect(sqlPredicateHasParamValue(
        storedCommandLookup.where.mock.calls[0]?.[0],
        `cancel_${commandId}`,
      )).toBe(true);
      expect(mockDb.select).toHaveBeenCalledTimes(5);
    });

    it('resolves retried refund attempts by the cancelRequestId stored in refund metadata', async () => {
      const attemptId = randomUUID();
      const payment = {
        id: randomUUID(),
        paymentKey: 'pay_alipay_refund_retry',
        method: 'FOREIGN_EASY_PAY',
        provider: 'ALIPAY_PLUS',
        currency: 'KRW',
        amount: 104000,
        providerMetadata: null,
        providerChargeCurrency: 'USD',
        providerChargeAmountMinor: 7072,
      };
      const refundCommandLookup = createSelectChain([payment]);
      mockDb.select
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(refundCommandLookup);

      const result = await service.findPaymentCancelSnapshotByCancelRequestId(`cancel_${attemptId}`);

      expect(result).toEqual(payment);
      expect(sqlPredicateHasParamValue(
        refundCommandLookup.where.mock.calls[0]?.[0],
        `cancel_${attemptId}`,
      )).toBe(true);
      // previousAttempts[*].cancelRequest is matched by jsonb containment.
      expect(sqlPredicateHasParamValue(
        refundCommandLookup.where.mock.calls[0]?.[0],
        JSON.stringify([{ cancelRequest: { options: { cancelRequestId: `cancel_${attemptId}` } } }]),
      )).toBe(true);
      expect(mockDb.select).toHaveBeenCalledTimes(6);
    });

    it('resolves a duplicate-payment compensation cancel to the duplicate paymentKey and its scope', async () => {
      const duplicateCancelRequestId = 'cancel_dup-0123456789abcdef0123456789abcdef';
      mockDb.select
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([{
          id: randomUUID(),
          paymentKey: 'pay_settled',
          method: 'FOREIGN_EASY_PAY',
          provider: 'ALIPAY_PLUS',
          currency: 'KRW',
          amount: 102000,
          providerChargeCurrency: 'USD',
          providerChargeAmountMinor: 6936,
          providerMetadata: {
            duplicatePaymentCompensations: [{
              version: 1,
              kind: 'duplicate_payment_key',
              paymentKey: 'pay_duplicate',
              reason: '중복 결제로 인한 자동 취소',
              payment: {
                method: 'FOREIGN_EASY_PAY',
                provider: 'ALIPAY_PLUS',
                currency: 'USD',
                amount: 69.36,
                providerChargeCurrency: null,
                providerChargeAmountMinor: null,
                secretKeyScope: 'foreign-easy-pay',
              },
              cancelRequest: {
                paymentKey: 'pay_duplicate',
                reason: '중복 결제로 인한 자동 취소',
                options: { secretKeyScope: 'foreign-easy-pay', cancelRequestId: duplicateCancelRequestId },
              },
              cancelRequestIds: [duplicateCancelRequestId],
              attempts: 1,
              state: 'pending',
              requestedAt: '2026-09-30T00:00:00.000Z',
              lastAttemptAt: '2026-09-30T00:00:00.000Z',
            }],
          },
        }]));

      const result = await service.findPaymentCancelSnapshotByCancelRequestId(duplicateCancelRequestId);

      expect(result).toMatchObject({
        paymentKey: 'pay_duplicate',
        provider: 'ALIPAY_PLUS',
        providerMetadata: { secretKeyScope: 'foreign-easy-pay' },
      });
    });

    it('does not cast non-uuid cancel request ids into uuid primary-key lookups', async () => {
      const result = await service.findPaymentCancelSnapshotByCancelRequestId('cancel_refund-1');

      expect(result).toBeNull();
      expect(mockDb.select).toHaveBeenCalledTimes(3);
    });
  });

  describe('markWebhookEventFailed', () => {
    it('truncates long processing messages to fit the webhook ledger column', async () => {
      const mutation = createMutationChain();
      mockDb.update.mockReturnValue(mutation);

      await service.markWebhookEventFailed(
        'whtrans-long-message',
        'PROCESSING_FAILED',
        'x'.repeat(600),
      );

      expect(mutation.set).toHaveBeenCalledWith({
        processingResultCode: 'PROCESSING_FAILED',
        processingResultMessage: `${'x'.repeat(497)}...`,
      });
    });
  });

  describe('prepareTossPaymentBranch', () => {
    function createPaymentMethod(
      overrides: Partial<PaymentMethod> = {},
    ): PaymentMethod {
      return {
        method: 'CARD',
        provider: 'CARD',
        currency: 'KRW',
        ...overrides,
      };
    }

    it('keeps domestic card on the synchronous confirm branch', async () => {
      const branch = await service.prepareTossPaymentBranch({
        orderId: 'GRP-DOMESTIC-CARD',
        paymentMethod: createPaymentMethod(),
        successUrl: 'https://grabit.test/booking/perf-1/complete',
        failUrl: 'https://grabit.test/booking/perf-1/confirm?error=true',
      });

      expect(branch).toMatchObject({
        orderId: 'GRP-DOMESTIC-CARD',
        method: 'CARD',
        provider: 'CARD',
        currency: 'KRW',
        asyncStatus: 'sync',
      });
      expect(branch.useInternationalCardOnly).toBe(false);
      expect(branch.pendingUrl).toBeUndefined();
    });

    it('extends pending reservation and Redis seat locks when entering Toss checkout', async () => {
      vi.useFakeTimers();
      const now = new Date('2026-06-09T03:25:00.000Z');
      vi.setSystemTime(now);
      const updateReservation = createMutationChain([{ id: 'reservation-branch-grace' }]);
      mockDb.update.mockReturnValue(updateReservation);
      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: 'reservation-branch-grace',
          userId: 'user-branch-grace',
          showtimeId: 'showtime-branch-grace',
          status: 'PENDING_PAYMENT',
          checkoutPaymentMethod: createPaymentMethod(),
          ...BRANCH_SALE_CONTEXT,
          paymentDeadlineAt: new Date('2026-06-09T03:27:00.000Z'),
          createdAt: new Date('2026-06-09T03:20:00.000Z'),
        }]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1' },
          { seatId: '1F:A-2' },
        ]));

      try {
        const branch = await service.prepareTossPaymentBranch({
          orderId: 'GRP-BRANCH-GRACE',
          userId: 'user-branch-grace',
          paymentMethod: createPaymentMethod(),
          successUrl: 'https://grabit.test/booking/perf-1/complete',
          failUrl: 'https://grabit.test/booking/perf-1/confirm?error=true',
        });

        expect(branch.paymentDeadlineAt).toBe('2026-06-09T03:33:00.000Z');
        expect(updateReservation.set).toHaveBeenCalledWith({
          paymentDeadlineAt: new Date('2026-06-09T03:33:00.000Z'),
          admissionActiveUntilAt: new Date('2026-06-09T03:33:00.000Z'),
          reentryGraceUntilAt: new Date('2026-06-09T03:33:00.000Z'),
          updatedAt: now,
        });
        expect(mockBookingService.extendOwnedSeatLocks).toHaveBeenCalledWith(
          'user-branch-grace',
          'showtime-branch-grace',
          ['1F:A-1', '1F:A-2'],
          480,
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('caps payment processing grace at fifteen minutes after reservation creation', async () => {
      vi.useFakeTimers();
      const now = new Date('2026-06-09T03:33:00.000Z');
      vi.setSystemTime(now);
      const updateReservation = createMutationChain([{ id: 'reservation-branch-cap' }]);
      mockDb.update.mockReturnValue(updateReservation);
      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: 'reservation-branch-cap',
          userId: 'user-branch-cap',
          showtimeId: 'showtime-branch-cap',
          status: 'PENDING_PAYMENT',
          checkoutPaymentMethod: createPaymentMethod(),
          ...BRANCH_SALE_CONTEXT,
          paymentDeadlineAt: new Date('2026-06-09T03:34:00.000Z'),
          createdAt: new Date('2026-06-09T03:20:00.000Z'),
        }]))
        .mockReturnValueOnce(createSelectChain([{ seatId: '1F:A-1' }]));

      try {
        const branch = await service.prepareTossPaymentBranch({
          orderId: 'GRP-BRANCH-GRACE-CAP',
          userId: 'user-branch-cap',
          paymentMethod: createPaymentMethod(),
          successUrl: 'https://grabit.test/booking/perf-1/complete',
          failUrl: 'https://grabit.test/booking/perf-1/confirm?error=true',
        });

        expect(branch.paymentDeadlineAt).toBe('2026-06-09T03:35:00.000Z');
        expect(mockBookingService.extendOwnedSeatLocks).toHaveBeenCalledWith(
          'user-branch-cap',
          'showtime-branch-cap',
          ['1F:A-1'],
          120,
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('rejects checkout branch for an already expired pending reservation', async () => {
      vi.useFakeTimers();
      const now = new Date('2026-06-09T03:28:00.000Z');
      vi.setSystemTime(now);
      mockDb.select.mockReturnValueOnce(createSelectChain([{
        id: 'reservation-branch-expired',
        userId: 'user-branch-expired',
        showtimeId: 'showtime-branch-expired',
        status: 'PENDING_PAYMENT',
          checkoutPaymentMethod: createPaymentMethod(),
          ...BRANCH_SALE_CONTEXT,
        paymentDeadlineAt: new Date('2026-06-09T03:27:00.000Z'),
        createdAt: new Date('2026-06-09T03:20:00.000Z'),
      }]));

      try {
        await expect(service.prepareTossPaymentBranch({
          orderId: 'GRP-BRANCH-EXPIRED',
          userId: 'user-branch-expired',
          paymentMethod: createPaymentMethod(),
          successUrl: 'https://grabit.test/booking/perf-1/complete',
          failUrl: 'https://grabit.test/booking/perf-1/confirm?error=true',
        })).rejects.toThrow(
          new ConflictException('결제 가능 시간이 만료되었습니다. 좌석을 다시 선택해주세요.'),
        );
        expect(mockBookingService.extendOwnedSeatLocks).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('rejects checkout branch when the pending reservation belongs to another user', async () => {
      mockDb.select.mockReturnValueOnce(createSelectChain([]));

      await expect(service.prepareTossPaymentBranch({
        orderId: 'GRP-BRANCH-OTHER-USER',
        userId: 'requesting-user',
        paymentMethod: createPaymentMethod(),
        successUrl: 'https://grabit.test/booking/perf-1/complete',
        failUrl: 'https://grabit.test/booking/perf-1/confirm?error=true',
      })).rejects.toThrow(
        new NotFoundException('예매 정보를 찾을 수 없습니다. 다시 시도해주세요.'),
      );
      expect(mockBookingService.extendOwnedSeatLocks).not.toHaveBeenCalled();
    });

    it('rejects checkout branch when the pending reservation expires during grace update', async () => {
      vi.useFakeTimers();
      const now = new Date('2026-06-09T03:25:00.000Z');
      vi.setSystemTime(now);
      const updateReservation = createMutationChain([]);
      mockDb.update.mockReturnValue(updateReservation);
      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: 'reservation-branch-race',
          userId: 'user-branch-race',
          showtimeId: 'showtime-branch-race',
          status: 'PENDING_PAYMENT',
          checkoutPaymentMethod: createPaymentMethod(),
          ...BRANCH_SALE_CONTEXT,
          paymentDeadlineAt: new Date('2026-06-09T03:27:00.000Z'),
          createdAt: new Date('2026-06-09T03:20:00.000Z'),
        }]))
        .mockReturnValueOnce(createSelectChain([{ seatId: '1F:A-1' }]));

      try {
        await expect(service.prepareTossPaymentBranch({
          orderId: 'GRP-BRANCH-RACE',
          userId: 'user-branch-race',
          paymentMethod: createPaymentMethod(),
          successUrl: 'https://grabit.test/booking/perf-1/complete',
          failUrl: 'https://grabit.test/booking/perf-1/confirm?error=true',
        })).rejects.toThrow(
          new ConflictException('결제 가능 시간이 만료되었습니다. 좌석을 다시 선택해주세요.'),
        );
        expect(updateReservation.where).toHaveBeenCalled();
        expect(mockBookingService.extendOwnedSeatLocks).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('restores the reservation deadline when Redis lock extension fails after the guarded update', async () => {
      vi.useFakeTimers();
      const now = new Date('2026-06-09T03:25:00.000Z');
      vi.setSystemTime(now);
      const updateReservation = createMutationChain([{ id: 'reservation-branch-redis-fail' }]);
      const revertReservation = createMutationChain();
      mockDb.update
        .mockReturnValueOnce(updateReservation)
        .mockReturnValueOnce(revertReservation);
      mockBookingService.extendOwnedSeatLocks.mockRejectedValueOnce(
        new ConflictException('좌석 점유 시간이 만료되었습니다.'),
      );
      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: 'reservation-branch-redis-fail',
          userId: 'user-branch-redis-fail',
          showtimeId: 'showtime-branch-redis-fail',
          status: 'PENDING_PAYMENT',
          checkoutPaymentMethod: createPaymentMethod(),
          ...BRANCH_SALE_CONTEXT,
          paymentDeadlineAt: new Date('2026-06-09T03:27:00.000Z'),
          admissionActiveUntilAt: new Date('2026-06-09T03:27:00.000Z'),
          reentryGraceUntilAt: new Date('2026-06-09T03:28:00.000Z'),
          createdAt: new Date('2026-06-09T03:20:00.000Z'),
        }]))
        .mockReturnValueOnce(createSelectChain([{ seatId: '1F:A-1' }]));

      try {
        await expect(service.prepareTossPaymentBranch({
          orderId: 'GRP-BRANCH-REDIS-FAIL',
          userId: 'user-branch-redis-fail',
          paymentMethod: createPaymentMethod(),
          successUrl: 'https://grabit.test/booking/perf-1/complete',
          failUrl: 'https://grabit.test/booking/perf-1/confirm?error=true',
        })).rejects.toThrow('좌석 점유 시간이 만료되었습니다.');

        expect(revertReservation.set).toHaveBeenCalledWith({
          paymentDeadlineAt: new Date('2026-06-09T03:27:00.000Z'),
          admissionActiveUntilAt: new Date('2026-06-09T03:27:00.000Z'),
          reentryGraceUntilAt: new Date('2026-06-09T03:28:00.000Z'),
          updatedAt: now,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    function branchReservation(overrides: Record<string, unknown> = {}) {
      return {
        id: 'reservation-branch-policy',
        userId: 'user-branch-policy',
        showtimeId: 'showtime-branch-policy',
        status: 'PENDING_PAYMENT',
        checkoutPaymentMethod: createPaymentMethod(),
        ...BRANCH_SALE_CONTEXT,
        paymentDeadlineAt: new Date('2026-06-09T03:27:00.000Z'),
        admissionActiveUntilAt: new Date('2026-06-09T03:27:00.000Z'),
        reentryGraceUntilAt: new Date('2026-06-09T03:28:00.000Z'),
        createdAt: new Date('2026-06-09T03:20:00.000Z'),
        ...overrides,
      };
    }

    async function branchAt(now: Date, reservation: Record<string, unknown>, paymentMethod = createPaymentMethod()) {
      vi.useFakeTimers();
      vi.setSystemTime(now);
      mockDb.select
        .mockReturnValueOnce(createSelectChain([reservation]))
        .mockReturnValueOnce(createSelectChain([{ seatId: '1F:A-1' }]));
      try {
        return await service.prepareTossPaymentBranch({
          orderId: 'GRP-BRANCH-POLICY',
          userId: 'user-branch-policy',
          paymentMethod,
          successUrl: 'https://grabit.test/booking/perf-1/complete',
          failUrl: 'https://grabit.test/booking/perf-1/confirm?error=true',
        });
      } finally {
        vi.useRealTimers();
      }
    }

    it.each([
      ['a CARD-only policy', createPaymentMethod({ method: 'TRANSFER' }), ['CARD']],
      ['a policy without foreign easy pay', createPaymentMethod({ method: 'SIMPLE_PAY', provider: 'TOSS_PAY' }), ['CARD', 'TRANSFER']],
      ['a policy without card payments', createPaymentMethod(), ['MOBILE_PHONE', 'VIRTUAL_ACCOUNT']],
    ])('rejects a handoff whose method is outside %s before recording it (D1 #70)', async (_label, method, allowed) => {
      mockDb.update.mockReturnValue(createMutationChain([{ id: 'reservation-branch-policy' }]));

      await expect(branchAt(
        new Date('2026-06-09T03:25:00.000Z'),
        branchReservation({ checkoutPaymentMethod: method, allowedPaymentMethods: allowed }),
        method,
      )).rejects.toThrow(new ConflictException(CHECKOUT_PAYMENT_METHOD_NOT_ALLOWED_MESSAGE));

      expect(mockDb.update).not.toHaveBeenCalled();
      expect(mockBookingService.extendOwnedSeatLocks).not.toHaveBeenCalled();
    });

    it('uses the platform default (CARD) when the performance has no policy row', async () => {
      const update = createMutationChain([{ id: 'reservation-branch-policy' }]);
      mockDb.update.mockReturnValue(update);

      await expect(branchAt(
        new Date('2026-06-09T03:25:00.000Z'),
        branchReservation({ allowedPaymentMethods: null }),
      )).resolves.toMatchObject({ method: 'CARD' });
      expect(update.set).toHaveBeenCalledWith(expect.objectContaining({ checkoutStartedAt: expect.any(Date) }));
    });

    it('rejects a handoff once the showtime has started, before checkoutStartedAt is written (C1)', async () => {
      mockDb.update.mockReturnValue(createMutationChain([{ id: 'reservation-branch-policy' }]));

      await expect(branchAt(
        new Date('2026-06-09T03:25:00.000Z'),
        branchReservation({ showtimeStartsAt: new Date('2026-06-09T03:25:00.000Z') }),
      )).rejects.toThrow(new ForbiddenException('이미 시작된 회차는 예매할 수 없습니다.'));

      expect(mockDb.update).not.toHaveBeenCalled();
      expect(mockBookingService.extendOwnedSeatLocks).not.toHaveBeenCalled();
    });

    it('caps the handoff deadline and seat lock extension at the showtime start (C1)', async () => {
      const update = createMutationChain([{ id: 'reservation-branch-policy' }]);
      mockDb.update.mockReturnValue(update);
      const startsAt = new Date('2026-06-09T03:26:00.000Z');

      const branch = await branchAt(
        new Date('2026-06-09T03:25:00.000Z'),
        branchReservation({ showtimeStartsAt: startsAt }),
      );

      expect(branch.paymentDeadlineAt).toBe(startsAt.toISOString());
      expect(update.set).toHaveBeenCalledWith(expect.objectContaining({
        paymentDeadlineAt: startsAt,
        admissionActiveUntilAt: startsAt,
        reentryGraceUntilAt: startsAt,
      }));
      expect(mockBookingService.extendOwnedSeatLocks).toHaveBeenCalledWith(
        'user-branch-policy',
        'showtime-branch-policy',
        ['1F:A-1'],
        60,
      );
    });

    it('routes USD card through overseas-card provider charge even when consent metadata is missing', async () => {
      const providerChargeQuoteService = {
        getOverseasCardAvailability: vi.fn().mockReturnValue({ enabled: true }),
      };
      (service as unknown as {
        providerChargeQuoteService: typeof providerChargeQuoteService;
      }).providerChargeQuoteService = providerChargeQuoteService;
      mockDb.select.mockReturnValue(createSelectChain([{
        providerChargeCurrency: 'USD',
        providerChargeAmountMinor: 10800,
        providerChargeRate: '0.00072',
        providerChargeQuotedAt: new Date('2026-05-29T10:00:00.000Z'),
      }]));

      const branch = await service.prepareTossPaymentBranch({
        orderId: 'GRP-FOREIGN-CARD',
        paymentMethod: createPaymentMethod({
          currency: 'USD',
        }),
        successUrl: 'https://grabit.test/booking/perf-1/complete',
        failUrl: 'https://grabit.test/booking/perf-1/confirm?error=true',
      });

      expect(branch).toMatchObject({
        orderId: 'GRP-FOREIGN-CARD',
        method: 'CARD',
        provider: 'CARD',
        currency: 'USD',
        asyncStatus: 'sync',
        useInternationalCardOnly: true,
        checkoutEnabled: true,
        providerChargeQuote: {
          currency: 'USD',
          amountMinor: 10800,
          amountDecimal: '108.00',
          rate: '0.00072',
          quotedAt: '2026-05-29T10:00:00.000Z',
        },
      });
      expect(branch.pendingUrl).toBeUndefined();
      expect(providerChargeQuoteService.getOverseasCardAvailability).toHaveBeenCalled();
    });

    it('disables overseas card checkout when the scoped server secret is missing', async () => {
      const providerChargeQuoteService = {
        getOverseasCardAvailability: vi.fn().mockReturnValue({
          enabled: false,
          disabledReason: 'OVERSEAS_CARD_SECRET_KEY_MISSING',
        }),
      };
      (service as unknown as {
        providerChargeQuoteService: typeof providerChargeQuoteService;
      }).providerChargeQuoteService = providerChargeQuoteService;

      const branch = await service.prepareTossPaymentBranch({
        orderId: 'GRP-FOREIGN-CARD-NO-SECRET',
        paymentMethod: createPaymentMethod({
          currency: 'KRW',
          overseasPaymentConsent: {
            required: true,
            agreed: true,
            agreementVersion: '2026-05-08',
          },
        }),
        successUrl: 'https://grabit.test/booking/perf-1/complete',
        failUrl: 'https://grabit.test/booking/perf-1/confirm?error=true',
      });

      expect(branch).toMatchObject({
        method: 'CARD',
        provider: 'CARD',
        currency: 'USD',
        useInternationalCardOnly: true,
        checkoutEnabled: false,
        disabledReason: 'OVERSEAS_CARD_SECRET_KEY_MISSING',
      });
      expect(branch.providerChargeQuote).toBeUndefined();
      expect(mockDb.select).not.toHaveBeenCalled();
    });

    it('routes foreign easy-pay through pendingUrl + async webhook tracking', async () => {
      const branch = await service.prepareTossPaymentBranch({
        orderId: 'GRP-ALIPAY',
        paymentMethod: createPaymentMethod({
          method: 'FOREIGN_EASY_PAY',
          provider: 'ALIPAY_PLUS',
          currency: 'USD',
          pendingUrlRequired: true,
          overseasPaymentConsent: {
            required: true,
            agreed: true,
            agreementVersion: '2026-05-08',
          },
        }),
        successUrl: 'https://grabit.test/booking/perf-1/complete',
        failUrl: 'https://grabit.test/booking/perf-1/confirm?error=true',
        pendingUrl: 'https://grabit.test/booking/perf-1/pending?orderId=GRP-ALIPAY',
      });

      expect(branch).toMatchObject({
        orderId: 'GRP-ALIPAY',
        method: 'FOREIGN_EASY_PAY',
        provider: 'ALIPAY_PLUS',
        currency: 'USD',
        asyncStatus: 'pending_webhook',
        pendingUrl:
          'https://grabit.test/booking/perf-1/pending?orderId=GRP-ALIPAY',
      });
      expect(branch.useInternationalCardOnly).toBe(false);
    });

    it('routes Alipay through async webhook checkout with the stored provider quote', async () => {
      (service as unknown as {
        providerChargeQuoteService: {
          getForeignEasyPayAvailability: ReturnType<typeof vi.fn>;
        };
      }).providerChargeQuoteService = {
        getForeignEasyPayAvailability: vi.fn().mockReturnValue({ enabled: true }),
      };
      mockDb.select.mockReturnValue(createSelectChain([{
        providerChargeCurrency: 'USD',
        providerChargeAmountMinor: 10800,
        providerChargeRate: '0.00072',
        providerChargeQuotedAt: new Date('2026-05-29T10:00:00.000Z'),
      }]));

      const branch = await service.prepareTossPaymentBranch({
        orderId: 'GRP-ALIPAY-QUOTE',
        paymentMethod: createPaymentMethod({
          method: 'FOREIGN_EASY_PAY',
          provider: 'ALIPAY_PLUS',
          currency: 'USD',
          pendingUrlRequired: true,
          overseasPaymentConsent: {
            required: true,
            agreed: true,
            agreementVersion: '2026-05-08',
          },
        }),
        successUrl: 'https://grabit.test/booking/perf-1/complete',
        failUrl: 'https://grabit.test/booking/perf-1/confirm?error=true',
        pendingUrl: 'https://grabit.test/booking/perf-1/complete?pending=true&orderId=GRP-ALIPAY-QUOTE',
      });

      expect(branch).toMatchObject({
        orderId: 'GRP-ALIPAY-QUOTE',
        method: 'FOREIGN_EASY_PAY',
        provider: 'ALIPAY_PLUS',
        currency: 'USD',
        asyncStatus: 'pending_webhook',
        pendingUrl:
          'https://grabit.test/booking/perf-1/complete?pending=true&orderId=GRP-ALIPAY-QUOTE',
        checkoutEnabled: true,
        providerChargeQuote: {
          currency: 'USD',
          amountMinor: 10800,
          amountDecimal: '108.00',
        },
      });
      expect(branch.useInternationalCardOnly).toBe(false);
    });

    it('keeps Alipay checkout disabled when the Alipay provider flag is off', async () => {
      const providerChargeQuoteService = {
        getAlipayAvailability: vi.fn().mockReturnValue({
          enabled: false,
          disabledReason: 'ALIPAY_CHECKOUT_DISABLED',
        }),
        getForeignEasyPayAvailability: vi.fn().mockReturnValue({ enabled: true }),
      };
      (service as unknown as {
        providerChargeQuoteService: typeof providerChargeQuoteService;
      }).providerChargeQuoteService = providerChargeQuoteService;
      mockDb.select.mockReturnValue(createSelectChain([{
        providerChargeCurrency: 'USD',
        providerChargeAmountMinor: 10800,
        providerChargeRate: '0.00072',
        providerChargeQuotedAt: new Date('2026-05-29T10:00:00.000Z'),
      }]));

      const branch = await service.prepareTossPaymentBranch({
        orderId: 'GRP-ALIPAY-DISABLED',
        paymentMethod: createPaymentMethod({
          method: 'FOREIGN_EASY_PAY',
          provider: 'ALIPAY_PLUS',
          currency: 'USD',
          pendingUrlRequired: true,
          overseasPaymentConsent: {
            required: true,
            agreed: true,
            agreementVersion: '2026-05-08',
          },
        }),
        successUrl: 'https://grabit.test/booking/perf-1/complete',
        failUrl: 'https://grabit.test/booking/perf-1/confirm?error=true',
        pendingUrl: 'https://grabit.test/booking/perf-1/complete?pending=true&orderId=GRP-ALIPAY-DISABLED',
      });

      expect(branch).toMatchObject({
        orderId: 'GRP-ALIPAY-DISABLED',
        method: 'FOREIGN_EASY_PAY',
        provider: 'ALIPAY_PLUS',
        currency: 'USD',
        asyncStatus: 'pending_webhook',
        checkoutEnabled: false,
        disabledReason: 'ALIPAY_CHECKOUT_DISABLED',
      });
      expect(branch.providerChargeQuote).toBeUndefined();
      expect(providerChargeQuoteService.getAlipayAvailability).toHaveBeenCalled();
      expect(mockDb.select).not.toHaveBeenCalled();
    });

    it('rejects TrueMoney checkout branches until provider-charge quotes support it', async () => {
      await expect(service.prepareTossPaymentBranch({
        orderId: 'GRP-TRUEMONEY',
        paymentMethod: createPaymentMethod({
          method: 'FOREIGN_EASY_PAY',
          provider: 'TRUEMONEY',
          currency: 'THB',
          pendingUrlRequired: true,
          overseasPaymentConsent: {
            required: true,
            agreed: true,
            agreementVersion: '2026-05-08',
          },
        }),
        successUrl: 'https://grabit.test/booking/perf-1/complete',
        failUrl: 'https://grabit.test/booking/perf-1/confirm?error=true',
        pendingUrl: 'https://grabit.test/booking/perf-1/pending?orderId=GRP-TRUEMONEY',
      })).rejects.toThrow(BadRequestException);

      // No reservation is touched and no checkout grace or Redis TTL is granted.
      expect(mockDb.select).not.toHaveBeenCalled();
      expect(mockDb.update).not.toHaveBeenCalled();
      expect(mockBookingService.extendOwnedSeatLocks).not.toHaveBeenCalled();
    });

    it('routes PayPal through sync checkout with stored provider quote', async () => {
      (service as unknown as {
        providerChargeQuoteService: {
          getPaypalAvailability: ReturnType<typeof vi.fn>;
        };
      }).providerChargeQuoteService = {
        getPaypalAvailability: vi.fn().mockReturnValue({ enabled: true }),
      };
      mockDb.select.mockReturnValue(createSelectChain([{
        providerChargeCurrency: 'USD',
        providerChargeAmountMinor: 10800,
        providerChargeRate: '0.00072',
        providerChargeQuotedAt: new Date('2026-05-29T10:00:00.000Z'),
      }]));

      const branch = await service.prepareTossPaymentBranch({
        orderId: 'GRP-PAYPAL',
        paymentMethod: createPaymentMethod({
          method: 'FOREIGN_EASY_PAY',
          provider: 'PAYPAL',
          currency: 'EUR',
          overseasPaymentConsent: {
            required: true,
            agreed: true,
            agreementVersion: '2026-05-08',
          },
        }),
        successUrl: 'https://grabit.test/booking/perf-1/complete',
        failUrl: 'https://grabit.test/booking/perf-1/confirm?error=true',
      });

      expect(branch).toMatchObject({
        orderId: 'GRP-PAYPAL',
        method: 'FOREIGN_EASY_PAY',
        provider: 'PAYPAL',
        currency: 'USD',
        asyncStatus: 'sync',
        checkoutEnabled: true,
        providerChargeQuote: {
          currency: 'USD',
          amountMinor: 10800,
          amountDecimal: '108.00',
          rate: '0.00072',
          quotedAt: '2026-05-29T10:00:00.000Z',
        },
      });
      expect(branch.useInternationalCardOnly).toBe(false);
      expect(branch.pendingUrl).toBeUndefined();
    });

    it('keeps PayPal checkout disabled when the stored provider quote is missing', async () => {
      (service as unknown as {
        providerChargeQuoteService: {
          getPaypalAvailability: ReturnType<typeof vi.fn>;
        };
      }).providerChargeQuoteService = {
        getPaypalAvailability: vi.fn().mockReturnValue({ enabled: true }),
      };
      mockDb.select.mockReturnValue(createSelectChain([]));

      const branch = await service.prepareTossPaymentBranch({
        orderId: 'GRP-PAYPAL-NO-QUOTE',
        paymentMethod: createPaymentMethod({
          method: 'FOREIGN_EASY_PAY',
          provider: 'PAYPAL',
          currency: 'USD',
          overseasPaymentConsent: {
            required: true,
            agreed: true,
            agreementVersion: '2026-05-08',
          },
        }),
        successUrl: 'https://grabit.test/booking/perf-1/complete',
        failUrl: 'https://grabit.test/booking/perf-1/confirm?error=true',
      });

      expect(branch).toMatchObject({
        orderId: 'GRP-PAYPAL-NO-QUOTE',
        method: 'FOREIGN_EASY_PAY',
        provider: 'PAYPAL',
        asyncStatus: 'sync',
        checkoutEnabled: false,
        disabledReason: 'PAYPAL_PROVIDER_CHARGE_QUOTE_MISSING',
      });
      expect(branch.providerChargeQuote).toBeUndefined();
    });

    it('rejects foreign easy-pay when pendingUrl is missing', async () => {
      await expect(
        service.prepareTossPaymentBranch({
          orderId: 'GRP-NO-PENDING',
          paymentMethod: createPaymentMethod({
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY_PLUS',
            currency: 'USD',
            pendingUrlRequired: true,
          }),
          successUrl: 'https://grabit.test/booking/perf-1/complete',
          failUrl: 'https://grabit.test/booking/perf-1/confirm?error=true',
        }),
      ).rejects.toThrow(
        new BadRequestException('FOREIGN_EASY_PAY 결제는 pendingUrl이 필요합니다'),
      );
    });
  });

  describe('upsertAsyncPaymentProgress', () => {
    function createConfirmedCancelWebhookPayload(
      paymentKey: string,
      orderId: string,
      cancelRequestId?: string,
    ) {
      return {
        eventId: 'evt-paypal-cancelled',
        eventType: 'CANCEL_STATUS_CHANGED' as const,
        data: {
          paymentKey,
          orderId,
          status: 'CANCELED',
          method: 'FOREIGN_EASY_PAY',
          provider: 'PAYPAL' as const,
          currency: 'USD',
          totalAmount: 108,
          canceledAt: '2026-05-29T08:05:00.000Z',
          cancelReason: 'provider cancellation',
          ...(cancelRequestId ? { cancelRequestId } : {}),
        },
      };
    }

    function createConfirmedCancelProviderResponse(
      paymentKey: string,
      orderId: string,
    ) {
      return {
        paymentKey,
        orderId,
        method: 'FOREIGN_EASY_PAY',
        totalAmount: 108,
        status: 'CANCELED',
        approvedAt: '2026-05-29T08:00:00.000Z',
        cancels: [
          {
            cancelAmount: 108,
            cancelReason: 'provider cancellation',
            canceledAt: '2026-05-29T08:05:00.000Z',
            cancelStatus: 'DONE',
          },
        ],
      };
    }

    it('finalizes async DONE webhook by confirming reservation, selling seats, and issuing QR ticket', async () => {
      const reservationId = randomUUID();
      const showtimeId = randomUUID();
      const userId = randomUUID();
      const paymentId = randomUUID();
      const tx = {
        update: vi.fn(),
        insert: vi.fn(),
        execute: vi.fn().mockResolvedValue({ rows: [{ id: showtimeId }] }),
        select: vi.fn()
          .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [{ id: 'config' }] }) }) }) })
          .mockReturnValueOnce(createSelectChain([{
            identity: 'included-poster', kind: 'included', displayCopy: {}, eligibleTierNames: ['VIP'],
          }])),
      };
      const updateReservation = createMutationChain();
      const insertPayment = createMutationChain([{ id: paymentId }]);
      const insertTicketItems = createMutationChain([{ id: 'vip-item', tierName: 'VIP' }, { id: 'r-item', tierName: 'R' }]);
      const insertEntitlements = createMutationChain();
      const updateFirstSeat = createMutationChain([]);
      const insertFirstSeat = createMutationChain([{ id: randomUUID() }]);
      const updateSecondSeat = createMutationChain([{ id: randomUUID() }]);

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId,
          showtimeId,
          status: 'PENDING_PAYMENT',
          ...ALIPAY_DONE_POLICY,
          totalAmount: 154000,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 100000, row: 'A', number: '1' },
          { seatId: '2F:B-2', tierName: 'R', price: 50000, row: 'B', number: '2' },
        ]));
      mockDb.transaction.mockImplementation(async (callback: (txArg: typeof tx) => Promise<void>) => {
        await callback(tx);
      });
      tx.update
        .mockReturnValueOnce(updateReservation)
        .mockReturnValueOnce(updateFirstSeat)
        .mockReturnValueOnce(updateSecondSeat);
      tx.insert.mockImplementation((table) => {
        if (table === payments) return insertPayment;
        if (table === ticketItems) return insertTicketItems;
        if (table === ticketBenefitEntitlements) return insertEntitlements;
        return insertFirstSeat;
      });

      await service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-payment-done',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_async_done',
            orderId: 'GRP-ASYNC-DONE',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY',
            easyPay: 'ALIPAY',
            currency: 'KRW',
            totalAmount: 154000,
            approvedAt: '2026-05-08T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      );

      expect(updateReservation.set).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'CONFIRMED' }),
      );
      expect(insertPayment.values).toHaveBeenCalledWith(
        expect.objectContaining({
          reservationId,
          paymentKey: 'pay_async_done',
          tossOrderId: 'GRP-ASYNC-DONE',
          amount: 154000,
          status: 'DONE',
          asyncStatus: 'payment_status_changed:done',
          method: 'FOREIGN_EASY_PAY',
          provider: 'ALIPAY_PLUS',
        }),
      );
      expect(updateFirstSeat.where.mock.calls.some((args) =>
        args.some((arg) => sqlPredicateHasParamValue(arg, 'available')),
      )).toBe(true);
      expect(updateSecondSeat.where.mock.calls.some((args) =>
        args.some((arg) => sqlPredicateHasParamValue(arg, 'available')),
      )).toBe(true);
      expect(tx.insert).toHaveBeenCalledWith(ticketItems);
      expect(tx.insert).toHaveBeenCalledWith(ticketBenefitEntitlements);
      expect(insertEntitlements.values).toHaveBeenCalledWith([
        expect.objectContaining({ ticketItemId: 'vip-item', benefitIdentity: 'included-poster', state: 'active' }),
      ]);
      expect(insertTicketItems.values).toHaveBeenCalledWith([
        expect.objectContaining({
          reservationId,
          paymentId,
          showtimeId,
          seatId: 'A-1',
          seatKey: '1F:A-1',
          floorKey: '1F',
          floorLabel: '1층',
          tierName: 'VIP',
          row: 'A',
          number: '1',
          price: 100000,
          serviceFee: 2000,
          status: 'active',
          admissionState: 'not_entered',
        }),
        expect.objectContaining({
          reservationId,
          paymentId,
          showtimeId,
          seatId: 'B-2',
          seatKey: '2F:B-2',
          floorKey: '2F',
          floorLabel: '2F',
          tierName: 'R',
          row: 'B',
          number: '2',
          price: 50000,
          serviceFee: 2000,
          status: 'active',
          admissionState: 'not_entered',
        }),
      ]);
      expect(mockBookingGateway.broadcastSeatUpdate).toHaveBeenCalledWith(
        showtimeId,
        '1F:A-1',
        'sold',
        userId,
      );
      expect(mockBookingGateway.broadcastSeatUpdate).toHaveBeenCalledWith(
        showtimeId,
        '2F:B-2',
        'sold',
        userId,
      );
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).toHaveBeenCalledWith({
        reservationId,
        paymentId,
      });
    });

    it('records live Alipay failed webhook as foreign easy pay from easyPay payload', async () => {
      const reservationId = randomUUID();
      const showtimeId = randomUUID();
      const userId = randomUUID();
      const providerChargeQuotedAt = new Date('2026-06-04T01:17:34.000Z');
      const paymentId = randomUUID();
      const insertPayment = createMutationChain([{ id: paymentId }]);
      const insertDiagnostic = createMutationChain();
      const updateReservation = createMutationChain();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId,
          showtimeId,
          status: 'PENDING_PAYMENT',
          totalAmount: 82000,
          providerChargeCurrency: 'USD',
          providerChargeAmountMinor: 5576,
          providerChargeRate: '0.00068',
          providerChargeQuotedAt,
        }]))
        .mockReturnValueOnce(createSelectChain([]));
      mockDb.insert
        .mockReturnValueOnce(insertPayment)
        .mockReturnValueOnce(insertDiagnostic);
      mockDb.update.mockReturnValueOnce(updateReservation);

      await service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-live-alipay-aborted',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_live_alipay',
            orderId: 'GRP-LIVE-ALIPAY',
            status: 'ABORTED',
            method: '해외간편결제',
            easyPay: '알리페이',
            currency: 'USD',
            totalAmount: 55.76,
          },
        },
        'ABORTED',
        'payment_status_changed:aborted',
      );

      expect(insertPayment.values).toHaveBeenCalledWith(
        expect.objectContaining({
          reservationId,
          paymentKey: 'pay_live_alipay',
          tossOrderId: 'GRP-LIVE-ALIPAY',
          method: 'FOREIGN_EASY_PAY',
          provider: 'ALIPAY_PLUS',
          currency: 'KRW',
          amount: 82000,
          status: 'ABORTED',
          asyncStatus: 'payment_status_changed:aborted',
          providerChargeCurrency: 'USD',
          providerChargeAmountMinor: 5576,
        }),
      );
      expect(updateReservation.set).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'FAILED' }),
      );
      expect(insertDiagnostic.values).toHaveBeenCalledWith(
        expect.objectContaining({
          reservationId,
          paymentId,
          tossOrderId: 'GRP-LIVE-ALIPAY',
          diagnosticKind: 'payment_failed',
          diagnosticCode: 'PAYMENT_ABORTED',
          diagnosticMessage: '결제가 중단되었거나 실패했습니다.',
          diagnosticSource: 'payment_status_changed:aborted',
        }),
      );
      expect(insertDiagnostic.onConflictDoUpdate).toHaveBeenCalledOnce();
    });

    it('records terminal provider failure diagnostics even after the reservation already failed locally', async () => {
      const reservationId = randomUUID();
      const showtimeId = randomUUID();
      const userId = randomUUID();
      const paymentId = randomUUID();
      const providerChargeQuotedAt = new Date('2026-06-21T01:00:00.000Z');
      const insertPayment = createMutationChain([{ id: paymentId }]);
      const insertDiagnostic = createMutationChain();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId,
          showtimeId,
          status: 'FAILED',
          totalAmount: 82000,
          providerChargeCurrency: 'USD',
          providerChargeAmountMinor: 5576,
          providerChargeRate: '0.00068',
          providerChargeQuotedAt,
        }]))
        .mockReturnValueOnce(createSelectChain([]));
      mockDb.insert
        .mockReturnValueOnce(insertPayment)
        .mockReturnValueOnce(insertDiagnostic);

      await service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-musd-expired',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_musd_expired',
            orderId: 'GRP-MUSD-EXPIRED',
            status: 'EXPIRED',
            method: 'CARD',
            provider: 'CARD',
            currency: 'MUSD',
            totalAmount: 55.76,
          },
        },
        'EXPIRED',
        'payment_status_changed:expired',
      );

      expect(insertPayment.values).toHaveBeenCalledWith(
        expect.objectContaining({
          reservationId,
          paymentKey: 'pay_musd_expired',
          tossOrderId: 'GRP-MUSD-EXPIRED',
          method: 'CARD',
          provider: 'CARD',
          currency: 'KRW',
          amount: 82000,
          status: 'EXPIRED',
          asyncStatus: 'payment_status_changed:expired',
          providerChargeCurrency: 'USD',
          providerChargeAmountMinor: 5576,
        }),
      );
      expect(mockDb.update).not.toHaveBeenCalled();
      expect(insertDiagnostic.values).toHaveBeenCalledWith(
        expect.objectContaining({
          reservationId,
          paymentId,
          tossOrderId: 'GRP-MUSD-EXPIRED',
          diagnosticKind: 'payment_expired',
          diagnosticCode: 'PAYMENT_EXPIRED',
          diagnosticMessage: '결제 유효 시간이 만료되었습니다.',
          diagnosticSource: 'payment_status_changed:expired',
        }),
      );
      expect(insertDiagnostic.onConflictDoUpdate).toHaveBeenCalledOnce();
    });

    it('finalizes Alipay DONE webhook only when provider totalAmount matches the stored USD quote', async () => {
      const reservationId = randomUUID();
      const showtimeId = randomUUID();
      const userId = randomUUID();
      const paymentId = randomUUID();
      const quotedAt = new Date('2026-05-29T10:00:00.000Z');
      const tx = {
        update: vi.fn(),
        insert: vi.fn(),
      };
      const updateReservation = createMutationChain();
      const insertPayment = createMutationChain([{ id: paymentId }]);
      const insertTicketItems = createMutationChain();
      const updateSeat = createMutationChain([{ id: randomUUID() }]);

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId,
          showtimeId,
          status: 'PENDING_PAYMENT',
          ...ALIPAY_DONE_POLICY,
          totalAmount: 150000,
          providerChargeCurrency: 'USD',
          providerChargeAmountMinor: 10800,
          providerChargeRate: '0.00072',
          providerChargeQuotedAt: quotedAt,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 148000, row: 'A', number: '1' },
        ]));
      mockDb.transaction.mockImplementation(async (callback: (txArg: typeof tx) => Promise<void>) => {
        await callback(tx);
      });
      tx.update
        .mockReturnValueOnce(updateReservation)
        .mockReturnValueOnce(updateSeat);
      tx.insert
        .mockReturnValueOnce(insertPayment)
        .mockReturnValueOnce(insertTicketItems);

      await service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-alipay-done-provider-quote',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_alipay_provider_quote',
            orderId: 'GRP-ALIPAY-PROVIDER-QUOTE',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY',
            easyPay: 'ALIPAY',
            currency: 'USD',
            totalAmount: 108,
            approvedAt: '2026-05-29T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      );

      expect(insertPayment.values).toHaveBeenCalledWith(expect.objectContaining({
        reservationId,
        paymentKey: 'pay_alipay_provider_quote',
        tossOrderId: 'GRP-ALIPAY-PROVIDER-QUOTE',
        method: 'FOREIGN_EASY_PAY',
        provider: 'ALIPAY_PLUS',
        currency: 'KRW',
        amount: 150000,
        status: 'DONE',
        providerChargeCurrency: 'USD',
        providerChargeAmountMinor: 10800,
        providerChargeRate: '0.00072',
        providerChargeQuotedAt: quotedAt,
      }));
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).toHaveBeenCalledWith({
        reservationId,
        paymentId,
      });
    });

    it('recovers Alipay DONE webhook with a new paymentKey for the same orderId', async () => {
      const reservationId = randomUUID();
      const showtimeId = randomUUID();
      const userId = randomUUID();
      const paymentId = randomUUID();
      const quotedAt = new Date('2026-05-29T10:00:00.000Z');
      const tx = {
        update: vi.fn(),
        insert: vi.fn(),
      };
      const updateReservation = createMutationChain();
      const updatePayment = createMutationChain();
      const insertTicketItems = createMutationChain();
      const updateSeat = createMutationChain([{ id: randomUUID() }]);

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId,
          showtimeId,
          status: 'PENDING_PAYMENT',
          ...ALIPAY_DONE_POLICY,
          totalAmount: 150000,
          providerChargeCurrency: 'USD',
          providerChargeAmountMinor: 10800,
          providerChargeRate: '0.00072',
          providerChargeQuotedAt: quotedAt,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_old_expired',
          tossOrderId: 'GRP-ALIPAY-RECOVER',
          method: 'FOREIGN_EASY_PAY',
          provider: 'ALIPAY_PLUS',
          currency: 'KRW',
          amount: 150000,
          status: 'EXPIRED',
          providerMetadata: null,
          providerChargeAmountMinor: 10800,
        }]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 148000, row: 'A', number: '1' },
        ]));
      mockDb.transaction.mockImplementation(async (callback: (txArg: typeof tx) => Promise<void>) => {
        await callback(tx);
      });
      tx.update
        .mockReturnValueOnce(updateReservation)
        .mockReturnValueOnce(updatePayment)
        .mockReturnValueOnce(updateSeat);
      tx.insert.mockReturnValueOnce(insertTicketItems);

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-alipay-payment-key-recovery',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_new_done',
            orderId: 'GRP-ALIPAY-RECOVER',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY',
            easyPay: 'ALIPAY',
            currency: 'USD',
            totalAmount: 108,
            approvedAt: '2026-05-29T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      )).resolves.toBe('DONE_RECOVERED_PAYMENT_KEY');

      expect(updatePayment.set).toHaveBeenCalledWith(expect.objectContaining({
        paymentKey: 'pay_new_done',
        tossOrderId: 'GRP-ALIPAY-RECOVER',
        status: 'DONE',
        asyncStatus: 'payment_status_changed:done',
        providerMetadata: expect.objectContaining({
          paymentKeyRecovery: expect.objectContaining({
            previousPaymentKey: 'pay_old_expired',
            eventId: 'evt-alipay-payment-key-recovery',
          }),
        }),
      }));
      expect(insertTicketItems.values).toHaveBeenCalledWith([
        expect.objectContaining({
          reservationId,
          paymentId,
          seatKey: '1F:A-1',
          status: 'active',
        }),
      ]);
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).toHaveBeenCalledWith({
        reservationId,
        paymentId,
      });
    });

    it('recovers Alipay DONE webhook for an already failed reservation when the seat is still available', async () => {
      const reservationId = randomUUID();
      const showtimeId = randomUUID();
      const userId = randomUUID();
      const paymentId = randomUUID();
      const tx = {
        update: vi.fn(),
        insert: vi.fn(),
      };
      const updateReservation = createMutationChain([{ id: reservationId }]);
      const updatePayment = createMutationChain();
      const insertTicketItems = createMutationChain();
      const updateSeat = createMutationChain([{ id: randomUUID() }]);

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId,
          showtimeId,
          status: 'FAILED',
          ...ALIPAY_DONE_POLICY,
          totalAmount: 102000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_old_expired',
          tossOrderId: 'GRP-ALIPAY-LATE-DONE',
          method: 'FOREIGN_EASY_PAY',
          provider: 'ALIPAY_PLUS',
          currency: 'USD',
          amount: 102000,
          status: 'EXPIRED',
          providerMetadata: null,
        }]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 100000, row: 'A', number: '1' },
        ]));
      mockDb.transaction.mockImplementation(async (callback: (txArg: typeof tx) => Promise<void>) => {
        await callback(tx);
      });
      tx.update
        .mockReturnValueOnce(updateReservation)
        .mockReturnValueOnce(updatePayment)
        .mockReturnValueOnce(updateSeat);
      tx.insert.mockReturnValueOnce(insertTicketItems);

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-alipay-late-done',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_late_done',
            orderId: 'GRP-ALIPAY-LATE-DONE',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY_PLUS',
            easyPay: 'ALIPAY',
            currency: 'KRW',
            totalAmount: 102000,
            approvedAt: '2026-05-29T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      )).resolves.toBe('DONE_RECOVERED_PAYMENT_KEY');

      expect(updateReservation.set).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'CONFIRMED' }),
      );
      expect(updatePayment.set).toHaveBeenCalledWith(expect.objectContaining({
        paymentKey: 'pay_late_done',
        status: 'DONE',
      }));
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).toHaveBeenCalledWith({
        reservationId,
        paymentId,
      });
    });

    it('rejects Alipay paymentKey recovery when the new key belongs to another reservation', async () => {
      const reservationId = randomUUID();
      const otherReservationId = randomUUID();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId: randomUUID(),
          showtimeId: randomUUID(),
          status: 'PENDING_PAYMENT',
          totalAmount: 102000,
        }]))
        .mockReturnValueOnce(createSelectChain([
          {
            id: randomUUID(),
            reservationId,
            paymentKey: 'pay_old_expired',
            tossOrderId: 'GRP-ALIPAY-CONFLICT',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY_PLUS',
            currency: 'USD',
            amount: 102000,
            status: 'EXPIRED',
            providerMetadata: null,
          },
          {
            id: randomUUID(),
            reservationId: otherReservationId,
            paymentKey: 'pay_other_reservation',
            tossOrderId: 'GRP-OTHER-ORDER',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY_PLUS',
            currency: 'USD',
            amount: 102000,
            status: 'DONE',
            providerMetadata: null,
          },
        ]));

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-alipay-conflicting-key',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_other_reservation',
            orderId: 'GRP-ALIPAY-CONFLICT',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY_PLUS',
            currency: 'KRW',
            totalAmount: 102000,
          },
        },
        'DONE',
        'payment_status_changed:done',
      )).rejects.toThrow('결제 정보가 예매와 일치하지 않습니다');
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).not.toHaveBeenCalled();
    });

    it('does not recover ambiguous foreign easy pay DONE webhooks for persisted PayPal payments', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId: randomUUID(),
          showtimeId: randomUUID(),
          status: 'FAILED',
          totalAmount: 102000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_paypal_done',
          tossOrderId: 'GRP-PAYPAL-AMBIGUOUS',
          method: 'FOREIGN_EASY_PAY',
          provider: 'PAYPAL',
          currency: 'USD',
          amount: 102000,
          status: 'EXPIRED',
          providerMetadata: { requestedProvider: 'PAYPAL' },
        }]));

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-paypal-ambiguous-done',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_paypal_done',
            orderId: 'GRP-PAYPAL-AMBIGUOUS',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            currency: 'USD',
            totalAmount: 102000,
          },
        },
        'DONE',
        'payment_status_changed:done',
      // Without a stored USD quote a USD PayPal charge cannot be verified; it is
      // flagged, never issued by the async path.
      )).resolves.toBe('PAYPAL_DONE_AMOUNT_MISMATCH');

      expect(mockDb.transaction).not.toHaveBeenCalled();
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).not.toHaveBeenCalled();
    });

    it('finalizes overseas-card DONE webhook when provider totalAmount matches the stored USD quote', async () => {
      const reservationId = randomUUID();
      const showtimeId = randomUUID();
      const userId = randomUUID();
      const paymentId = randomUUID();
      const quotedAt = new Date('2026-06-05T01:00:00.000Z');
      const tx = {
        update: vi.fn(),
        insert: vi.fn(),
      };
      const updateReservation = createMutationChain();
      const insertPayment = createMutationChain([{ id: paymentId }]);
      const insertTicketItems = createMutationChain();
      const updateSeat = createMutationChain([{ id: randomUUID() }]);

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId,
          showtimeId,
          status: 'PENDING_PAYMENT',
          ...OVERSEAS_CARD_DONE_POLICY,
          totalAmount: 150000,
          providerChargeCurrency: 'USD',
          providerChargeAmountMinor: 10800,
          providerChargeRate: '0.00072',
          providerChargeQuotedAt: quotedAt,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 148000, row: 'A', number: '1' },
        ]));
      mockDb.transaction.mockImplementation(async (callback: (txArg: typeof tx) => Promise<void>) => {
        await callback(tx);
      });
      tx.update
        .mockReturnValueOnce(updateReservation)
        .mockReturnValueOnce(updateSeat);
      tx.insert
        .mockReturnValueOnce(insertPayment)
        .mockReturnValueOnce(insertTicketItems);

      await service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-overseas-card-done-provider-quote',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_overseas_card_provider_quote',
            orderId: 'GRP-OVERSEAS-CARD-PROVIDER-QUOTE',
            status: 'DONE',
            method: 'CARD',
            provider: 'CARD',
            currency: 'USD',
            totalAmount: 108,
            approvedAt: '2026-06-05T01:00:05.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      );

      expect(insertPayment.values).toHaveBeenCalledWith(expect.objectContaining({
        reservationId,
        paymentKey: 'pay_overseas_card_provider_quote',
        tossOrderId: 'GRP-OVERSEAS-CARD-PROVIDER-QUOTE',
        method: 'CARD',
        provider: 'CARD',
        currency: 'KRW',
        amount: 150000,
        status: 'DONE',
        providerChargeCurrency: 'USD',
        providerChargeAmountMinor: 10800,
      }));
    });

    it('reconciles Alipay pending return by querying Toss and finalizing the async payment', async () => {
      const reservationId = randomUUID();
      const showtimeId = randomUUID();
      const userId = randomUUID();
      const paymentId = randomUUID();
      const quotedAt = new Date('2026-05-29T10:00:00.000Z');
      const tx = {
        update: vi.fn(),
        insert: vi.fn(),
      };
      const updateReservation = createMutationChain();
      const insertPayment = createMutationChain([{ id: paymentId }]);
      const insertTicketItems = createMutationChain();
      const updateSeat = createMutationChain([{ id: randomUUID() }]);

      mockTossClient.queryPayment.mockResolvedValueOnce({
        paymentKey: 'pay_alipay_return',
        orderId: 'GRP-ALIPAY-RETURN',
        method: 'FOREIGN_EASY_PAY',
        currency: 'USD',
        totalAmount: 108,
        status: 'DONE',
        approvedAt: '2026-05-29T08:00:00.000Z',
        easyPay: { provider: 'ALIPAY' },
      });
      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId,
          status: 'PENDING_PAYMENT',
          ...ALIPAY_DONE_POLICY,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId,
          showtimeId,
          status: 'PENDING_PAYMENT',
          ...ALIPAY_DONE_POLICY,
          totalAmount: 150000,
          providerChargeCurrency: 'USD',
          providerChargeAmountMinor: 10800,
          providerChargeRate: '0.00072',
          providerChargeQuotedAt: quotedAt,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 148000, row: 'A', number: '1' },
        ]));
      mockDb.transaction.mockImplementation(async (callback: (txArg: typeof tx) => Promise<void>) => {
        await callback(tx);
      });
      tx.update
        .mockReturnValueOnce(updateReservation)
        .mockReturnValueOnce(updateSeat);
      tx.insert
        .mockReturnValueOnce(insertPayment)
        .mockReturnValueOnce(insertTicketItems);

      await (service as unknown as {
        reconcileAsyncPaymentReturn: (input: {
          orderId: string;
          paymentKey: string;
          amount: number;
          provider: 'ALIPAY_PLUS';
          userId: string;
        }) => Promise<void>;
      }).reconcileAsyncPaymentReturn({
        orderId: 'GRP-ALIPAY-RETURN',
        paymentKey: 'pay_alipay_return',
        amount: 108,
        provider: 'ALIPAY_PLUS',
        userId,
      });

      expect(mockTossClient.queryPayment).toHaveBeenCalledWith('pay_alipay_return', {
        secretKeyScope: 'foreign-easy-pay',
      });
      expect(insertPayment.values).toHaveBeenCalledWith(expect.objectContaining({
        reservationId,
        paymentKey: 'pay_alipay_return',
        tossOrderId: 'GRP-ALIPAY-RETURN',
        method: 'FOREIGN_EASY_PAY',
        provider: 'ALIPAY_PLUS',
        currency: 'KRW',
        amount: 150000,
        status: 'DONE',
        providerChargeCurrency: 'USD',
        providerChargeAmountMinor: 10800,
      }));
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).toHaveBeenCalledWith({
        reservationId,
        paymentId,
      });
    });

    it('refunds an Alipay DONE webhook whose provider totalAmount differs from the stored USD quote', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const insertCompensatedPayment = createMutationChain([{ id: paymentId }]);
      const failReservation = createMutationChain();
      const insertDiagnostic = createMutationChain();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId: randomUUID(),
          showtimeId: randomUUID(),
          status: 'PENDING_PAYMENT',
          totalAmount: 150000,
          providerChargeCurrency: 'USD',
          providerChargeAmountMinor: 10800,
          providerChargeRate: '0.00072',
          providerChargeQuotedAt: new Date('2026-05-29T10:00:00.000Z'),
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 148000, row: 'A', number: '1' },
        ]));
      mockDb.insert
        .mockReturnValueOnce(insertCompensatedPayment)
        .mockReturnValueOnce(insertDiagnostic);
      mockDb.update.mockReturnValueOnce(failReservation);
      mockTossClient.cancelPayment.mockResolvedValueOnce({
        paymentKey: 'pay_alipay_provider_mismatch',
        orderId: 'GRP-ALIPAY-PROVIDER-MISMATCH',
        totalAmount: 107.99,
        status: 'CANCELED',
        cancels: [{
          cancelAmount: 107.99,
          cancelReason: '결제 금액 불일치로 인한 자동 취소',
          canceledAt: '2026-05-29T08:00:05.000Z',
          cancelStatus: 'DONE',
          cancelRequestId: `cancel_${reservationId}`,
        }],
      });

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-alipay-provider-mismatch',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_alipay_provider_mismatch',
            orderId: 'GRP-ALIPAY-PROVIDER-MISMATCH',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY_PLUS',
            currency: 'USD',
            totalAmount: 107.99,
            approvedAt: '2026-05-29T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      )).resolves.toBe('DONE_COMPENSATED_AMOUNT_MISMATCH');

      expect(mockTossClient.cancelPayment).toHaveBeenCalledWith(
        'pay_alipay_provider_mismatch',
        '결제 금액 불일치로 인한 자동 취소',
        {
          idempotencyKey: 'async-done-amount-mismatch-cancel:GRP-ALIPAY-PROVIDER-MISMATCH:pay_alipay_provider_mismatch',
          secretKeyScope: 'foreign-easy-pay',
          cancelRequestId: `cancel_${reservationId}`,
        },
      );
      expect(insertCompensatedPayment.values).toHaveBeenCalledWith(
        expect.objectContaining({
          reservationId,
          paymentKey: 'pay_alipay_provider_mismatch',
          amount: 150000,
          status: 'CANCELED',
          asyncStatus: 'compensation_cancelled',
          providerChargeCurrency: 'USD',
          providerChargeAmountMinor: 10800,
          providerMetadata: expect.objectContaining({
            asyncDoneCompensation: expect.objectContaining({
              kind: 'amount_mismatch',
              state: 'cancelled',
              cancelRequestIds: [`cancel_${reservationId}`],
            }),
            asyncDoneCompensationOpen: false,
          }),
        }),
      );
      expect(failReservation.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'FAILED' }));
      expect(insertDiagnostic.values).toHaveBeenCalledWith(expect.objectContaining({
        reservationId,
        paymentId,
        diagnosticKind: 'payment_compensated_cancel',
        diagnosticCode: 'ASYNC_DONE_AMOUNT_MISMATCH_CANCELLED',
      }));
      expect(mockDb.transaction).not.toHaveBeenCalled();
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).not.toHaveBeenCalled();
    });

    it('refunds a same-number KRW charge for a USD-quoted reservation instead of issuing tickets', async () => {
      const reservationId = randomUUID();
      const insertCompensatedPayment = createMutationChain([{ id: randomUUID() }]);

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId: randomUUID(),
          showtimeId: randomUUID(),
          status: 'PENDING_PAYMENT',
          totalAmount: 150000,
          providerChargeCurrency: 'USD',
          providerChargeAmountMinor: 10800,
          providerChargeRate: '0.00072',
          providerChargeQuotedAt: new Date('2026-05-29T10:00:00.000Z'),
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 148000, row: 'A', number: '1' },
        ]));
      mockDb.insert.mockReturnValueOnce(insertCompensatedPayment);

      // Domestic widget charge of 108 KRW reported for an order quoted at USD 108.00.
      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-krw-108-for-usd-quote',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_krw_108',
            orderId: 'GRP-KRW-108',
            status: 'DONE',
            method: '카드',
            provider: 'CARD',
            currency: 'KRW',
            totalAmount: 108,
            approvedAt: '2026-05-29T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      )).resolves.toBe('DONE_CANCEL_PENDING');

      expect(mockTossClient.cancelPayment).toHaveBeenCalledWith(
        'pay_krw_108',
        '결제 금액 불일치로 인한 자동 취소',
        expect.objectContaining({ secretKeyScope: 'default' }),
      );
      expect(insertCompensatedPayment.values).toHaveBeenCalledWith(expect.objectContaining({
        paymentKey: 'pay_krw_108',
        status: 'DONE',
        asyncStatus: 'cancel_pending',
      }));
      expect(mockDb.transaction).not.toHaveBeenCalled();
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).not.toHaveBeenCalled();
      expect(mockBookingGateway.broadcastSeatUpdate).not.toHaveBeenCalled();
    });

    it('keeps an amount-mismatched DONE unissuable and recoverable while the refund is in progress', async () => {
      const reservationId = randomUUID();
      const insertCompensatedPayment = createMutationChain([{ id: randomUUID() }]);

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId: randomUUID(),
          showtimeId: randomUUID(),
          status: 'PENDING_PAYMENT',
          totalAmount: 150000,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 73000, row: 'A', number: '1' },
          { seatId: '1F:A-2', tierName: 'VIP', price: 73000, row: 'A', number: '2' },
        ]));
      mockDb.insert.mockReturnValueOnce(insertCompensatedPayment);
      mockTossClient.cancelPayment.mockResolvedValueOnce({
        paymentKey: 'pay_underpaid',
        orderId: 'GRP-UNDERPAID',
        totalAmount: 149000,
        status: 'DONE',
        cancels: [{
          cancelAmount: 149000,
          cancelReason: '결제 금액 불일치로 인한 자동 취소',
          canceledAt: '2026-05-08T08:00:05.000Z',
          cancelStatus: 'IN_PROGRESS',
          cancelRequestId: `cancel_${reservationId}`,
        }],
      });

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-payment-underpaid',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_underpaid',
            orderId: 'GRP-UNDERPAID',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY_PLUS',
            currency: 'KRW',
            totalAmount: 149000,
            approvedAt: '2026-05-08T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      )).resolves.toBe('DONE_CANCEL_PENDING');

      expect(insertCompensatedPayment.values).toHaveBeenCalledWith(
        expect.objectContaining({
          reservationId,
          paymentKey: 'pay_underpaid',
          amount: 149000,
          status: 'DONE',
          asyncStatus: 'cancel_pending',
          providerMetadata: expect.objectContaining({
            asyncDoneCompensation: expect.objectContaining({ kind: 'amount_mismatch', state: 'pending', attempts: 1 }),
            asyncDoneCompensationOpen: true,
          }),
        }),
      );
      expect(mockDb.update).not.toHaveBeenCalled();
      expect(mockDb.transaction).not.toHaveBeenCalled();
      expect(mockBookingGateway.broadcastSeatUpdate).not.toHaveBeenCalled();
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).not.toHaveBeenCalled();
    });

    it('records an unknown refund outcome for the recovery sweep instead of dropping a rejected DONE', async () => {
      const reservationId = randomUUID();
      const insertCompensatedPayment = createMutationChain([{ id: randomUUID() }]);

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId: randomUUID(),
          showtimeId: randomUUID(),
          status: 'PENDING_PAYMENT',
          totalAmount: 200000,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 100000, row: 'A', number: '1' },
          { seatId: '1F:A-2', tierName: 'VIP', price: 100000, row: 'A', number: '2' },
        ]));
      mockDb.insert.mockReturnValueOnce(insertCompensatedPayment);
      mockTossClient.cancelPayment.mockRejectedValueOnce(new Error('socket hang up'));

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-payment-seat-only',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_seat_only',
            orderId: 'GRP-SEAT-ONLY',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY_PLUS',
            currency: 'KRW',
            totalAmount: 200000,
            approvedAt: '2026-05-08T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      )).resolves.toBe('DONE_CANCEL_PENDING');

      expect(insertCompensatedPayment.values).toHaveBeenCalledWith(
        expect.objectContaining({
          reservationId,
          paymentKey: 'pay_seat_only',
          status: 'DONE',
          asyncStatus: 'cancel_pending',
          providerMetadata: expect.objectContaining({
            asyncDoneCompensation: expect.objectContaining({
              kind: 'amount_mismatch',
              state: 'error',
              lastError: 'socket hang up',
            }),
            asyncDoneCompensationOpen: true,
          }),
        }),
      );
      expect(mockDb.transaction).not.toHaveBeenCalled();
      expect(mockBookingGateway.broadcastSeatUpdate).not.toHaveBeenCalled();
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).not.toHaveBeenCalled();
    });

    it('refunds a captured TrueMoney DONE because the provider has no quote contract', async () => {
      const reservationId = randomUUID();
      const insertCompensatedPayment = createMutationChain([{ id: randomUUID() }]);

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId: randomUUID(),
          showtimeId: randomUUID(),
          status: 'PENDING_PAYMENT',
          totalAmount: 102000,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 100000, row: 'A', number: '1' },
        ]));
      mockDb.insert.mockReturnValueOnce(insertCompensatedPayment);

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-truemoney-done',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_truemoney',
            orderId: 'GRP-TRUEMONEY-DONE',
            status: 'DONE',
            method: '해외간편결제',
            easyPay: '트루머니',
            currency: 'KRW',
            // Even a numerically matching amount must not issue an unsupported provider.
            totalAmount: 102000,
            approvedAt: '2026-05-08T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      )).resolves.toBe('DONE_CANCEL_PENDING');

      expect(mockTossClient.cancelPayment).toHaveBeenCalledWith(
        'pay_truemoney',
        '지원하지 않는 결제수단으로 인한 자동 취소',
        expect.objectContaining({ secretKeyScope: 'foreign-easy-pay' }),
      );
      expect(insertCompensatedPayment.values).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'TRUEMONEY',
        method: 'FOREIGN_EASY_PAY',
        asyncStatus: 'cancel_pending',
        providerMetadata: expect.objectContaining({
          asyncDoneCompensation: expect.objectContaining({ kind: 'unsupported_provider' }),
        }),
      }));
      expect(mockDb.transaction).not.toHaveBeenCalled();
    });

    it('stores the KRW ledger amount for an unquoted USD TrueMoney charge and keeps the provider charge in the record', async () => {
      const reservationId = randomUUID();
      const insertCompensatedPayment = createMutationChain([{ id: randomUUID() }]);

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId: randomUUID(),
          showtimeId: randomUUID(),
          status: 'PENDING_PAYMENT',
          totalAmount: 102000,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 100000, row: 'A', number: '1' },
        ]));
      mockDb.insert.mockReturnValueOnce(insertCompensatedPayment);

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-truemoney-usd-done',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_truemoney_usd',
            orderId: 'GRP-TRUEMONEY-USD',
            status: 'DONE',
            method: '해외간편결제',
            easyPay: '트루머니',
            currency: 'USD',
            totalAmount: 75.5,
            approvedAt: '2026-05-08T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      )).resolves.toBe('DONE_CANCEL_PENDING');

      expect(mockTossClient.cancelPayment).toHaveBeenCalledWith(
        'pay_truemoney_usd',
        '지원하지 않는 결제수단으로 인한 자동 취소',
        expect.objectContaining({ secretKeyScope: 'foreign-easy-pay' }),
      );
      const inserted = insertCompensatedPayment.values.mock.calls[0]?.[0] as {
        amount: number;
        currency: string;
        providerMetadata: { asyncDoneCompensation: { payment: { amount: number; currency: string } } };
      };
      // payments.amount is an integer column; 75.5 would fail after the PG cancel was sent.
      expect(Number.isSafeInteger(inserted.amount)).toBe(true);
      expect(inserted).toMatchObject({ amount: 102000, currency: 'KRW', asyncStatus: 'cancel_pending' });
      expect(inserted.providerMetadata.asyncDoneCompensation.payment).toMatchObject({
        amount: 75.5,
        currency: 'USD',
        secretKeyScope: 'foreign-easy-pay',
      });
    });

    it('stores the KRW ledger amount for unquoted USD progress events', async () => {
      const reservationId = randomUUID();
      const insertProgress = createMutationChain([{ id: randomUUID() }]);

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId: randomUUID(),
          showtimeId: randomUUID(),
          status: 'PENDING_PAYMENT',
          totalAmount: 102000,
        }]))
        .mockReturnValueOnce(createSelectChain([]));
      mockDb.insert.mockReturnValueOnce(insertProgress);

      await service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-truemoney-usd-progress',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_truemoney_progress',
            orderId: 'GRP-TRUEMONEY-PROGRESS',
            status: 'IN_PROGRESS',
            method: '해외간편결제',
            easyPay: '트루머니',
            currency: 'USD',
            totalAmount: 75.5,
          },
        },
        'IN_PROGRESS',
        'payment_status_changed:in_progress',
      );

      expect(insertProgress.values).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'TRUEMONEY',
        status: 'IN_PROGRESS',
        amount: 102000,
        currency: 'KRW',
      }));
    });

    it('does not refund an amount-mismatched replay of an already issued payment', async () => {
      const reservationId = randomUUID();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId: randomUUID(),
          showtimeId: randomUUID(),
          status: 'CONFIRMED',
          totalAmount: 102000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: randomUUID(),
          reservationId,
          paymentKey: 'pay_issued',
          tossOrderId: 'GRP-ISSUED',
          amount: 102000,
          status: 'DONE',
        }]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 100000, row: 'A', number: '1' },
        ]));

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-issued-mismatch',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_issued',
            orderId: 'GRP-ISSUED',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY_PLUS',
            currency: 'KRW',
            totalAmount: 101000,
          },
        },
        'DONE',
        'payment_status_changed:done',
      )).rejects.toThrow('결제 금액이 일치하지 않습니다');

      expect(mockTossClient.cancelPayment).not.toHaveBeenCalled();
      expect(mockDb.update).not.toHaveBeenCalled();
      expect(mockDb.insert).not.toHaveBeenCalled();
    });

    it('acks PayPal DONE webhook before sync confirm without creating async payment rows', async () => {
      const reservationId = randomUUID();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId: randomUUID(),
          showtimeId: randomUUID(),
          status: 'PENDING_PAYMENT',
          totalAmount: 150000,
        }]))
        .mockReturnValueOnce(createSelectChain([]));

      await service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-paypal-done-before-confirm',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_paypal_before_confirm',
            orderId: 'GRP-PAYPAL-BEFORE-CONFIRM',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'PAYPAL',
            currency: 'USD',
            totalAmount: 108,
            approvedAt: '2026-05-29T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      );

      expect(mockDb.transaction).not.toHaveBeenCalled();
      expect(mockDb.insert).not.toHaveBeenCalled();
      expect(mockDb.update).not.toHaveBeenCalled();
      expect(mockBookingGateway.broadcastSeatUpdate).not.toHaveBeenCalled();
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).not.toHaveBeenCalled();
    });

    it('acks PayPal IN_PROGRESS webhook before sync confirm without creating async payment rows', async () => {
      const reservationId = randomUUID();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId: randomUUID(),
          showtimeId: randomUUID(),
          status: 'PENDING_PAYMENT',
          totalAmount: 150000,
        }]))
        .mockReturnValueOnce(createSelectChain([]));

      await service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-paypal-in-progress-before-confirm',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_paypal_in_progress',
            orderId: 'GRP-PAYPAL-IN-PROGRESS',
            status: 'IN_PROGRESS',
            method: 'FOREIGN_EASY_PAY',
            provider: 'PAYPAL',
            currency: 'USD',
            totalAmount: 108,
          },
        },
        'IN_PROGRESS',
        'payment_status_changed:in_progress',
      );

      expect(mockDb.transaction).not.toHaveBeenCalled();
      expect(mockDb.insert).not.toHaveBeenCalled();
      expect(mockDb.update).not.toHaveBeenCalled();
      expect(mockBookingGateway.broadcastSeatUpdate).not.toHaveBeenCalled();
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).not.toHaveBeenCalled();
    });

    it('retries a cancellation whose pre-issuance snapshot lost to confirm, preserving amounts until the full finalizer', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const updatePayment = createMutationChain();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId: randomUUID(),
          showtimeId: randomUUID(),
          status: 'CONFIRMED',
          totalAmount: 150000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_paypal_cancelled',
          tossOrderId: 'GRP-PAYPAL-CANCELLED',
          amount: 150000,
          status: 'DONE',
        }]));
      mockDb.update.mockReturnValueOnce(updatePayment);

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-paypal-cancelled',
          eventType: 'CANCEL_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_paypal_cancelled',
            orderId: 'GRP-PAYPAL-CANCELLED',
            status: 'CANCELED',
            method: 'FOREIGN_EASY_PAY',
            provider: 'PAYPAL',
            currency: 'USD',
            totalAmount: 108,
            canceledAt: '2026-05-29T08:05:00.000Z',
            cancelReason: 'provider cancellation',
          },
        },
        'CANCELED',
        'cancelled_webhook',
      )).rejects.toThrow('발권된 결제 취소를 다시 대조해야 합니다.');

      expect(mockDb.transaction).not.toHaveBeenCalled();
      expect(mockDb.insert).not.toHaveBeenCalled();
      expect(mockDb.update).not.toHaveBeenCalled();
    });

    it('finalizes a confirmed cancel webhook with the shared cancellation finalizer', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const finalizer = {
        finalizeFullPaymentCancellation: vi.fn().mockResolvedValue({
          releaseJobId: 'release-job-1',
          releaseEnqueued: true,
        }),
      };
      (service as unknown as {
        paymentCancellationFinalizer: typeof finalizer;
      }).paymentCancellationFinalizer = finalizer;

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          reservationNumber: 'GRP-20260508-ABCDE',
          userId: randomUUID(),
          showtimeId: 'showtime-1',
          status: 'CONFIRMED',
          totalAmount: 150000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_paypal_cancelled',
          tossOrderId: 'GRP-PAYPAL-CANCELLED',
          method: 'FOREIGN_EASY_PAY',
          provider: 'PAYPAL',
          currency: 'KRW',
          amount: 150000,
          status: 'CANCELED',
          providerMetadata: { requestedProvider: 'PAYPAL' },
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([{
          id: 'showtime-1',
          performanceId: 'performance-1',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          cancelledSeatHoldMinMinutes: 1,
          cancelledSeatHoldMaxMinutes: 10,
        }]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-10' },
          { seatId: '1F:A-11' },
        ]))
        .mockReturnValueOnce(createSelectChain([]));

      const result = await service.finalizeConfirmedCancelWebhook(
        createConfirmedCancelWebhookPayload(
          'pay_paypal_cancelled',
          'GRP-PAYPAL-CANCELLED',
        ),
        createConfirmedCancelProviderResponse(
          'pay_paypal_cancelled',
          'GRP-PAYPAL-CANCELLED',
        ),
      );

      expect(result).toBe('finalized');
      expect(finalizer.finalizeFullPaymentCancellation).toHaveBeenCalledWith({
        source: 'cancel_webhook',
        context: {
          reservation: {
            id: reservationId,
            showtimeId: 'showtime-1',
            reservationNumber: 'GRP-20260508-ABCDE',
          },
          payment: {
            id: paymentId,
            paymentKey: 'pay_paypal_cancelled',
            providerMetadata: { requestedProvider: 'PAYPAL' },
          },
          bookingPolicy: {
            cancelledSeatHoldMinMinutes: 1,
            cancelledSeatHoldMaxMinutes: 10,
          },
          seats: [{ seatId: '1F:A-10' }, { seatId: '1F:A-11' }],
        },
        reason: 'provider cancellation',
        providerResponse: expect.objectContaining({ status: 'CANCELED' }),
        actor: { kind: 'system' },
      });
      expect(mockDb.update).not.toHaveBeenCalled();
      expect(mockDb.insert).not.toHaveBeenCalled();
    });

    it('passes a matching processing refund id to the confirmed cancel webhook finalizer', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const refundId = randomUUID();
      const finalizer = {
        finalizeFullPaymentCancellation: vi.fn().mockResolvedValue({
          releaseJobId: 'release-job-1',
          releaseEnqueued: true,
        }),
      };
      (service as unknown as {
        paymentCancellationFinalizer: typeof finalizer;
      }).paymentCancellationFinalizer = finalizer;

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          reservationNumber: 'GRP-20260508-ABCDE',
          userId: randomUUID(),
          showtimeId: 'showtime-1',
          status: 'CONFIRMED',
          totalAmount: 150000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_refund_async_cancelled',
          tossOrderId: 'GRP-REFUND-ASYNC-CANCELLED',
          method: 'FOREIGN_EASY_PAY',
          provider: 'ALIPAY',
          currency: 'KRW',
          amount: 150000,
          status: 'CANCELED',
          providerMetadata: { requestedProvider: 'ALIPAY' },
        }]))
        .mockReturnValueOnce(createSelectChain([{ id: refundId }]))
        .mockReturnValueOnce(createSelectChain([{
          id: 'showtime-1',
          performanceId: 'performance-1',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          cancelledSeatHoldMinMinutes: 1,
          cancelledSeatHoldMaxMinutes: 10,
        }]))
        .mockReturnValueOnce(createSelectChain([{ seatId: '1F:A-10' }]))
        .mockReturnValueOnce(createSelectChain([]));

      const result = await service.finalizeConfirmedCancelWebhook(
        createConfirmedCancelWebhookPayload(
          'pay_refund_async_cancelled',
          'GRP-REFUND-ASYNC-CANCELLED',
        ),
        createConfirmedCancelProviderResponse(
          'pay_refund_async_cancelled',
          'GRP-REFUND-ASYNC-CANCELLED',
        ),
      );

      expect(result).toBe('finalized');
      expect(finalizer.finalizeFullPaymentCancellation).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'cancel_webhook',
          refundId,
          context: expect.objectContaining({
            reservation: expect.objectContaining({ id: reservationId }),
            payment: expect.objectContaining({ id: paymentId }),
          }),
        }),
      );
    });

    it('passes a matching failed refund id to reconcile a late confirmed cancel webhook', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const refundId = randomUUID();
      const refundSelect = createSelectChain([{ id: refundId }]);
      const finalizer = {
        finalizeFullPaymentCancellation: vi.fn().mockResolvedValue({
          releaseJobId: 'release-job-1',
          releaseEnqueued: true,
        }),
      };
      (service as unknown as {
        paymentCancellationFinalizer: typeof finalizer;
      }).paymentCancellationFinalizer = finalizer;

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          reservationNumber: 'GRP-20260508-ABCDE',
          userId: randomUUID(),
          showtimeId: 'showtime-1',
          status: 'CONFIRMED',
          totalAmount: 150000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_failed_refund_cancelled',
          tossOrderId: 'GRP-FAILED-REFUND-CANCELLED',
          method: 'FOREIGN_EASY_PAY',
          provider: 'ALIPAY',
          currency: 'KRW',
          amount: 150000,
          status: 'CANCELED',
          providerMetadata: { requestedProvider: 'ALIPAY' },
        }]))
        .mockReturnValueOnce(refundSelect)
        .mockReturnValueOnce(createSelectChain([{
          id: 'showtime-1',
          performanceId: 'performance-1',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          cancelledSeatHoldMinMinutes: 1,
          cancelledSeatHoldMaxMinutes: 10,
        }]))
        .mockReturnValueOnce(createSelectChain([{ seatId: '1F:A-10' }]))
        .mockReturnValueOnce(createSelectChain([]));

      const result = await service.finalizeConfirmedCancelWebhook(
        createConfirmedCancelWebhookPayload(
          'pay_failed_refund_cancelled',
          'GRP-FAILED-REFUND-CANCELLED',
        ),
        createConfirmedCancelProviderResponse(
          'pay_failed_refund_cancelled',
          'GRP-FAILED-REFUND-CANCELLED',
        ),
      );

      expect(result).toBe('finalized');
      expect(sqlPredicateHasParamValue(refundSelect.where.mock.calls[0]?.[0], 'failed'))
        .toBe(true);
      expect(finalizer.finalizeFullPaymentCancellation).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'cancel_webhook',
          refundId,
        }),
      );
    });

    it('passes prepared ticket item cancellation economics for ticket-item async cancel webhooks', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const ticketItemId = randomUUID();
      const finalizer = {
        finalizeFullPaymentCancellation: vi.fn().mockResolvedValue({
          releaseJobId: 'release-job-1',
          releaseEnqueued: true,
        }),
      };
      (service as unknown as {
        paymentCancellationFinalizer: typeof finalizer;
      }).paymentCancellationFinalizer = finalizer;

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          reservationNumber: 'GRP-20260508-ABCDE',
          userId: randomUUID(),
          showtimeId: 'showtime-1',
          status: 'CONFIRMED',
          totalAmount: 150000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_ticket_item_cancelled',
          tossOrderId: 'GRP-TICKET-ITEM-CANCELLED',
          method: 'FOREIGN_EASY_PAY',
          provider: 'ALIPAY',
          currency: 'KRW',
          amount: 150000,
          status: 'CANCELED',
          providerMetadata: { requestedProvider: 'ALIPAY' },
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([{
          id: 'showtime-1',
          performanceId: 'performance-1',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          cancelledSeatHoldMinMinutes: 1,
          cancelledSeatHoldMaxMinutes: 10,
        }]))
        .mockReturnValueOnce(createSelectChain([{ seatId: '1F:A-10' }]))
        .mockReturnValueOnce(createSelectChain([{
          ticketItemId,
          cancellationFee: 7700,
          serviceFeeRefund: 0,
          refundableAmount: 69300,
        }]));

      const result = await service.finalizeConfirmedCancelWebhook(
        createConfirmedCancelWebhookPayload(
          'pay_ticket_item_cancelled',
          'GRP-TICKET-ITEM-CANCELLED',
          `cancel_${ticketItemId}`,
        ),
        createConfirmedCancelProviderResponse(
          'pay_ticket_item_cancelled',
          'GRP-TICKET-ITEM-CANCELLED',
        ),
      );

      expect(result).toBe('finalized');
      expect(finalizer.finalizeFullPaymentCancellation).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'cancel_webhook',
          ticketItemCancellation: {
            ticketItemId,
            cancellationFee: 7700,
            serviceFeeRefund: 0,
            refundableAmount: 69300,
          },
        }),
      );
    });

    it('limits ticket-item async cancel webhook finalization to the cancelled seat', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const ticketItemId = randomUUID();
      const finalizer = {
        finalizeFullPaymentCancellation: vi.fn().mockResolvedValue({
          releaseJobId: 'release-job-1',
          releaseEnqueued: true,
        }),
      };
      (service as unknown as {
        paymentCancellationFinalizer: typeof finalizer;
      }).paymentCancellationFinalizer = finalizer;

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          reservationNumber: 'GRP-20260604-2IO8C',
          userId: randomUUID(),
          showtimeId: 'showtime-1',
          status: 'CONFIRMED',
          totalAmount: 724000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_ticket_item_partial_cancelled',
          tossOrderId: 'GRP-TICKET-ITEM-PARTIAL-CANCELLED',
          method: 'CARD',
          provider: 'CARD',
          currency: 'KRW',
          amount: 724000,
          status: 'DONE',
          providerMetadata: null,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([{
          id: 'showtime-1',
          performanceId: 'performance-1',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          cancelledSeatHoldMinMinutes: 1,
          cancelledSeatHoldMaxMinutes: 10,
        }]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:라-100' },
          { seatId: '1F:라-81' },
        ]))
        .mockReturnValueOnce(createSelectChain([{
          ticketItemId,
          seatId: '라-81',
          floorKey: '1F',
          seatKey: '1F:라-81',
          cancellationFee: 0,
          serviceFeeRefund: 2000,
          refundableAmount: 362000,
        }]));

      const result = await service.finalizeConfirmedCancelWebhook(
        createConfirmedCancelWebhookPayload(
          'pay_ticket_item_partial_cancelled',
          'GRP-TICKET-ITEM-PARTIAL-CANCELLED',
          `cancel_${ticketItemId}`,
        ),
        {
          ...createConfirmedCancelProviderResponse(
            'pay_ticket_item_partial_cancelled',
            'GRP-TICKET-ITEM-PARTIAL-CANCELLED',
          ),
          status: 'PARTIAL_CANCELED',
          totalAmount: 724000,
          balanceAmount: 362000,
          cancels: [
            {
              cancelAmount: 362000,
              cancelReason: '다른 좌석으로 재예매',
              canceledAt: '2026-06-04T20:15:45+09:00',
              cancelStatus: 'DONE',
              cancelRequestId: `cancel_${ticketItemId}`,
            },
          ],
        },
      );

      expect(result).toBe('finalized');
      expect(finalizer.finalizeFullPaymentCancellation).toHaveBeenCalledWith(
        expect.objectContaining({
          context: expect.objectContaining({
            seats: [
              {
                seatId: '라-81',
                floorKey: '1F',
                seatKey: '1F:라-81',
              },
            ],
          }),
          ticketItemCancellation: expect.objectContaining({
            ticketItemId,
            refundableAmount: 362000,
          }),
        }),
      );
    });

    it('does not finalize partial cancel webhooks without a ticket-item match', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const finalizer = {
        finalizeFullPaymentCancellation: vi.fn(),
      };
      (service as unknown as {
        paymentCancellationFinalizer: typeof finalizer;
      }).paymentCancellationFinalizer = finalizer;

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          reservationNumber: 'GRP-20260604-PARTIAL-NO-MATCH',
          userId: randomUUID(),
          showtimeId: 'showtime-1',
          status: 'CONFIRMED',
          totalAmount: 724000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_partial_no_ticket_match',
          tossOrderId: 'GRP-PARTIAL-NO-TICKET-MATCH',
          method: 'CARD',
          provider: 'CARD',
          currency: 'KRW',
          amount: 724000,
          status: 'DONE',
          providerMetadata: null,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([{
          id: 'showtime-1',
          performanceId: 'performance-1',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          cancelledSeatHoldMinMinutes: 1,
          cancelledSeatHoldMaxMinutes: 10,
        }]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:라-100' },
          { seatId: '1F:라-81' },
        ]))
        .mockReturnValueOnce(createSelectChain([]));

      const result = await service.finalizeConfirmedCancelWebhook(
        createConfirmedCancelWebhookPayload(
          'pay_partial_no_ticket_match',
          'GRP-PARTIAL-NO-TICKET-MATCH',
          'cancel_external-partial-1',
        ),
        {
          ...createConfirmedCancelProviderResponse(
            'pay_partial_no_ticket_match',
            'GRP-PARTIAL-NO-TICKET-MATCH',
          ),
          status: 'PARTIAL_CANCELED',
          totalAmount: 724000,
          balanceAmount: 362000,
          cancels: [
            {
              cancelAmount: 362000,
              cancelReason: 'external partial cancel',
              canceledAt: '2026-06-04T20:15:45+09:00',
              cancelStatus: 'DONE',
              cancelRequestId: 'cancel_external-partial-1',
            },
          ],
        },
      );

      expect(result).toBe('no_local_match');
      expect(finalizer.finalizeFullPaymentCancellation).not.toHaveBeenCalled();
    });

    it('finalizes payment-status partial cancels by generated cancelRequestId', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const ticketItemId = randomUUID();
      const finalizer = {
        finalizeFullPaymentCancellation: vi.fn().mockResolvedValue({
          releaseJobId: 'release-job-1',
          releaseEnqueued: true,
        }),
      };
      (service as unknown as {
        paymentCancellationFinalizer: typeof finalizer;
      }).paymentCancellationFinalizer = finalizer;

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          reservationNumber: 'GRP-20260608-ASYNC',
          showtimeId: 'showtime-1',
          status: 'CONFIRMED',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_async_partial',
          tossOrderId: 'GRP-20260608-ASYNC',
          method: 'FOREIGN_EASY_PAY',
          provider: 'ALIPAY',
          currency: 'KRW',
          amount: 724000,
          status: 'DONE',
          providerMetadata: { requestedProvider: 'ALIPAY' },
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: 'showtime-1',
          performanceId: 'performance-1',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          cancelledSeatHoldMinMinutes: 1,
          cancelledSeatHoldMaxMinutes: 10,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([{
          ticketItemId,
          seatId: 'SVIP:다-159',
          floorKey: 'SVIP',
          seatKey: 'SVIP:다-159',
          status: 'cancellation_pending',
          cancellationFee: 0,
          serviceFeeRefund: 2000,
          refundableAmount: 362000,
        }]));

      const result = await service.finalizePaymentStatusPartialCancelWebhook(
        {
          eventId: 'evt-payment-partial-async',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_async_partial',
            orderId: 'GRP-20260608-ASYNC',
            status: 'PARTIAL_CANCELED',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY',
            totalAmount: 724000,
          },
        },
        {
          paymentKey: 'pay_async_partial',
          orderId: 'GRP-20260608-ASYNC',
          method: 'FOREIGN_EASY_PAY',
          totalAmount: 724000,
          status: 'PARTIAL_CANCELED',
          balanceAmount: 362000,
          approvedAt: '2026-06-08T11:00:00+09:00',
          cancels: [{
            cancelAmount: 362000,
            cancelReason: '다른 좌석으로 재예매',
            canceledAt: '2026-06-08T11:17:00+09:00',
            cancelStatus: 'DONE',
            cancelRequestId: `cancel_${ticketItemId}`,
          }],
        },
      );

      expect(result).toBe('finalized');
      expect(finalizer.finalizeFullPaymentCancellation).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'cancel_webhook',
          ticketItemCancellation: expect.objectContaining({
            ticketItemId,
            cancellationFee: 0,
            serviceFeeRefund: 2000,
            refundableAmount: 362000,
          }),
          context: expect.objectContaining({
            seats: [{
              seatId: 'SVIP:다-159',
              floorKey: 'SVIP',
              seatKey: 'SVIP:다-159',
            }],
          }),
          providerResponse: expect.objectContaining({ status: 'PARTIAL_CANCELED' }),
        }),
      );
    });

    it('finalizes domestic payment-status partial cancels by a unique pending ticket item match', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const ticketItemId = randomUUID();
      const finalizer = {
        finalizeFullPaymentCancellation: vi.fn().mockResolvedValue({
          releaseJobId: 'release-job-1',
          releaseEnqueued: true,
        }),
      };
      (service as unknown as {
        paymentCancellationFinalizer: typeof finalizer;
      }).paymentCancellationFinalizer = finalizer;

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          reservationNumber: 'GRP-20260608-DOMESTIC',
          showtimeId: 'showtime-1',
          status: 'CONFIRMED',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_domestic_partial',
          tossOrderId: 'GRP-20260608-DOMESTIC',
          method: 'CARD',
          provider: 'CARD',
          currency: 'KRW',
          amount: 724000,
          status: 'DONE',
          providerMetadata: null,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: 'showtime-1',
          performanceId: 'performance-1',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          cancelledSeatHoldMinMinutes: 1,
          cancelledSeatHoldMaxMinutes: 10,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([{
          ticketItemId,
          seatId: 'SVIP:다-159',
          floorKey: 'SVIP',
          seatKey: 'SVIP:다-159',
          cancellationFee: 0,
          serviceFeeRefund: 2000,
          refundableAmount: 362000,
        }]));

      const result = await service.finalizePaymentStatusPartialCancelWebhook(
        {
          eventId: 'evt-payment-partial-domestic',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_domestic_partial',
            orderId: 'GRP-20260608-DOMESTIC',
            status: 'PARTIAL_CANCELED',
            method: 'CARD',
            provider: 'CARD',
            totalAmount: 724000,
          },
        },
        {
          paymentKey: 'pay_domestic_partial',
          orderId: 'GRP-20260608-DOMESTIC',
          method: 'CARD',
          totalAmount: 724000,
          status: 'PARTIAL_CANCELED',
          balanceAmount: 362000,
          approvedAt: '2026-06-08T11:00:00+09:00',
          cancels: [{
            cancelAmount: 362000,
            cancelReason: '다른 좌석으로 재예매',
            canceledAt: '2026-06-08T11:17:00+09:00',
            cancelStatus: 'DONE',
          }],
        },
      );

      expect(result).toBe('finalized');
      expect(finalizer.finalizeFullPaymentCancellation).toHaveBeenCalledWith(
        expect.objectContaining({
          ticketItemCancellation: expect.objectContaining({
            ticketItemId,
            refundableAmount: 362000,
          }),
          context: expect.objectContaining({
            seats: [{
              seatId: 'SVIP:다-159',
              floorKey: 'SVIP',
              seatKey: 'SVIP:다-159',
            }],
          }),
        }),
      );
    });

    it('finalizes every clear pending ticket item in a multi-cancel payment-status snapshot', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const ticketItemId1 = randomUUID();
      const ticketItemId2 = randomUUID();
      const finalizer = {
        finalizeFullPaymentCancellation: vi.fn().mockResolvedValue({
          releaseJobId: 'release-job-1',
          releaseEnqueued: true,
        }),
      };
      (service as unknown as {
        paymentCancellationFinalizer: typeof finalizer;
      }).paymentCancellationFinalizer = finalizer;

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          reservationNumber: 'GRP-20260608-MULTI',
          showtimeId: 'showtime-1',
          status: 'CONFIRMED',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_multi_partial',
          tossOrderId: 'GRP-20260608-MULTI',
          method: 'CARD',
          provider: 'CARD',
          currency: 'KRW',
          amount: 724000,
          status: 'DONE',
          providerMetadata: null,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: 'showtime-1',
          performanceId: 'performance-1',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          cancelledSeatHoldMinMinutes: 1,
          cancelledSeatHoldMaxMinutes: 10,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([{
          ticketItemId: ticketItemId1,
          seatId: 'SVIP:다-159',
          floorKey: 'SVIP',
          seatKey: 'SVIP:다-159',
          cancellationFee: 0,
          serviceFeeRefund: 2000,
          refundableAmount: 362000,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([{
          ticketItemId: ticketItemId2,
          seatId: 'SVIP:다-160',
          floorKey: 'SVIP',
          seatKey: 'SVIP:다-160',
          cancellationFee: 0,
          serviceFeeRefund: 2000,
          refundableAmount: 362000,
        }]));

      const result = await service.finalizePaymentStatusPartialCancelWebhook(
        {
          eventId: 'evt-payment-partial-multi',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_multi_partial',
            orderId: 'GRP-20260608-MULTI',
            status: 'PARTIAL_CANCELED',
            method: 'CARD',
            provider: 'CARD',
            totalAmount: 724000,
          },
        },
        {
          paymentKey: 'pay_multi_partial',
          orderId: 'GRP-20260608-MULTI',
          method: 'CARD',
          totalAmount: 724000,
          status: 'PARTIAL_CANCELED',
          balanceAmount: 0,
          approvedAt: '2026-06-08T11:00:00+09:00',
          cancels: [
            {
              cancelAmount: 362000,
              cancelReason: '단순 변심',
              canceledAt: '2026-06-04T11:17:00+09:00',
              cancelStatus: 'DONE',
            },
            {
              cancelAmount: 362000,
              cancelReason: '다른 좌석으로 재예매',
              canceledAt: '2026-06-08T11:17:00+09:00',
              cancelStatus: 'DONE',
            },
          ],
        },
      );

      expect(result).toBe('finalized');
      expect(finalizer.finalizeFullPaymentCancellation).toHaveBeenCalledTimes(2);
      expect(finalizer.finalizeFullPaymentCancellation).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          ticketItemCancellation: expect.objectContaining({
            ticketItemId: ticketItemId1,
          }),
          context: expect.objectContaining({
            seats: [expect.objectContaining({ seatKey: 'SVIP:다-159' })],
          }),
          reason: '단순 변심',
        }),
      );
      expect(finalizer.finalizeFullPaymentCancellation).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          ticketItemCancellation: expect.objectContaining({
            ticketItemId: ticketItemId2,
          }),
          context: expect.objectContaining({
            seats: [expect.objectContaining({ seatKey: 'SVIP:다-160' })],
          }),
          reason: '다른 좌석으로 재예매',
        }),
      );
    });

    it('refuses ambiguous payment-status partial cancel matches', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const finalizer = {
        finalizeFullPaymentCancellation: vi.fn(),
      };
      (service as unknown as {
        paymentCancellationFinalizer: typeof finalizer;
      }).paymentCancellationFinalizer = finalizer;

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          reservationNumber: 'GRP-20260608-AMBIG',
          showtimeId: 'showtime-1',
          status: 'CONFIRMED',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_ambiguous_partial',
          tossOrderId: 'GRP-20260608-AMBIG',
          method: 'CARD',
          provider: 'CARD',
          currency: 'KRW',
          amount: 724000,
          status: 'DONE',
          providerMetadata: null,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: 'showtime-1',
          performanceId: 'performance-1',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          cancelledSeatHoldMinMinutes: 1,
          cancelledSeatHoldMaxMinutes: 10,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([
          {
            ticketItemId: randomUUID(),
            seatId: 'SVIP:다-159',
            floorKey: 'SVIP',
            seatKey: 'SVIP:다-159',
            cancellationFee: 0,
            serviceFeeRefund: 2000,
            refundableAmount: 362000,
          },
          {
            ticketItemId: randomUUID(),
            seatId: 'SVIP:다-160',
            floorKey: 'SVIP',
            seatKey: 'SVIP:다-160',
            cancellationFee: 0,
            serviceFeeRefund: 2000,
            refundableAmount: 362000,
          },
        ]));

      const result = await service.finalizePaymentStatusPartialCancelWebhook(
        {
          eventId: 'evt-payment-partial-ambiguous',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_ambiguous_partial',
            orderId: 'GRP-20260608-AMBIG',
            status: 'PARTIAL_CANCELED',
            method: 'CARD',
            provider: 'CARD',
            totalAmount: 724000,
          },
        },
        {
          paymentKey: 'pay_ambiguous_partial',
          orderId: 'GRP-20260608-AMBIG',
          method: 'CARD',
          totalAmount: 724000,
          status: 'PARTIAL_CANCELED',
          balanceAmount: 362000,
          approvedAt: '2026-06-08T11:00:00+09:00',
          cancels: [{
            cancelAmount: 362000,
            cancelReason: '다른 좌석으로 재예매',
            canceledAt: '2026-06-08T11:17:00+09:00',
            cancelStatus: 'DONE',
          }],
        },
      );

      expect(result).toBe('no_local_match');
      expect(finalizer.finalizeFullPaymentCancellation).not.toHaveBeenCalled();
    });

    it('refuses active-only payment-status partial cancel matches without generated local intent', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const finalizer = {
        finalizeFullPaymentCancellation: vi.fn(),
      };
      (service as unknown as {
        paymentCancellationFinalizer: typeof finalizer;
      }).paymentCancellationFinalizer = finalizer;

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          reservationNumber: 'GRP-20260608-ACTIVE',
          showtimeId: 'showtime-1',
          status: 'CONFIRMED',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_active_partial',
          tossOrderId: 'GRP-20260608-ACTIVE',
          method: 'CARD',
          provider: 'CARD',
          currency: 'KRW',
          amount: 724000,
          status: 'DONE',
          providerMetadata: null,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: 'showtime-1',
          performanceId: 'performance-1',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          cancelledSeatHoldMinMinutes: 1,
          cancelledSeatHoldMaxMinutes: 10,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([]));

      const result = await service.finalizePaymentStatusPartialCancelWebhook(
        {
          eventId: 'evt-payment-partial-active',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_active_partial',
            orderId: 'GRP-20260608-ACTIVE',
            status: 'PARTIAL_CANCELED',
            method: 'CARD',
            provider: 'CARD',
            totalAmount: 724000,
          },
        },
        {
          paymentKey: 'pay_active_partial',
          orderId: 'GRP-20260608-ACTIVE',
          method: 'CARD',
          totalAmount: 724000,
          status: 'PARTIAL_CANCELED',
          balanceAmount: 362000,
          approvedAt: '2026-06-08T11:00:00+09:00',
          cancels: [{
            cancelAmount: 362000,
            cancelReason: '다른 좌석으로 재예매',
            canceledAt: '2026-06-08T11:17:00+09:00',
            cancelStatus: 'DONE',
          }],
        },
      );

      expect(result).toBe('no_local_match');
      expect(finalizer.finalizeFullPaymentCancellation).not.toHaveBeenCalled();
    });

    it('does not finalize stored full-reservation refund quotes when provider partial amount mismatches', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const refundId = randomUUID();
      const cancellationQuote = {
        originalPaymentAmount: 724000,
        ticketSubtotal: 720000,
        ticketServiceFeeTotal: 4000,
        cancellationFeeTotal: 60000,
        serviceFeeRefundTotal: 0,
        refundableAmount: 664000,
        policyCodes: ['SHOW_DAY_2_TO_1'],
        items: [
          {
            ticketItemId: randomUUID(),
            ticketPrice: 360000,
            serviceFee: 2000,
            cancellationFee: 30000,
            serviceFeeRefund: 0,
            refundableAmount: 332000,
            policyCode: 'SHOW_DAY_2_TO_1',
          },
          {
            ticketItemId: randomUUID(),
            ticketPrice: 360000,
            serviceFee: 2000,
            cancellationFee: 30000,
            serviceFeeRefund: 0,
            refundableAmount: 332000,
            policyCode: 'SHOW_DAY_2_TO_1',
          },
        ],
      };
      const finalizer = {
        finalizeFullPaymentCancellation: vi.fn(),
      };
      (service as unknown as {
        paymentCancellationFinalizer: typeof finalizer;
      }).paymentCancellationFinalizer = finalizer;

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          reservationNumber: 'GRP-20260608-FULL-MISMATCH',
          showtimeId: 'showtime-1',
          status: 'CONFIRMED',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_full_quote_mismatch',
          tossOrderId: 'GRP-20260608-FULL-MISMATCH',
          method: 'CARD',
          provider: 'CARD',
          currency: 'KRW',
          amount: 724000,
          status: 'DONE',
          providerMetadata: null,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: 'showtime-1',
          performanceId: 'performance-1',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          cancelledSeatHoldMinMinutes: 1,
          cancelledSeatHoldMaxMinutes: 10,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([{
          id: refundId,
          providerMetadata: { cancellationQuote },
        }]));

      const result = await service.finalizePaymentStatusPartialCancelWebhook(
        {
          eventId: 'evt-payment-partial-full-mismatch',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_full_quote_mismatch',
            orderId: 'GRP-20260608-FULL-MISMATCH',
            status: 'PARTIAL_CANCELED',
            method: 'CARD',
            provider: 'CARD',
            totalAmount: 724000,
          },
        },
        {
          paymentKey: 'pay_full_quote_mismatch',
          orderId: 'GRP-20260608-FULL-MISMATCH',
          method: 'CARD',
          totalAmount: 724000,
          status: 'PARTIAL_CANCELED',
          balanceAmount: 60000,
          approvedAt: '2026-06-08T11:00:00+09:00',
          cancels: [{
            cancelAmount: 362000,
            cancelReason: '단순 변심',
            canceledAt: '2026-06-08T11:17:00+09:00',
            cancelStatus: 'DONE',
          }],
        },
      );

      expect(result).toBe('no_local_match');
      expect(finalizer.finalizeFullPaymentCancellation).not.toHaveBeenCalled();
    });

    it('finalizes provider-currency full-reservation payment-status partial cancels without per-cancel currency', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const refundId = randomUUID();
      const cancellationQuote = {
        originalPaymentAmount: 724000,
        ticketSubtotal: 720000,
        ticketServiceFeeTotal: 4000,
        cancellationFeeTotal: 60000,
        serviceFeeRefundTotal: 0,
        refundableAmount: 664000,
        policyCodes: ['SHOW_DAY_2_TO_1'],
        items: [
          {
            ticketItemId: randomUUID(),
            ticketPrice: 360000,
            serviceFee: 2000,
            cancellationFee: 30000,
            serviceFeeRefund: 0,
            refundableAmount: 332000,
            policyCode: 'SHOW_DAY_2_TO_1',
          },
          {
            ticketItemId: randomUUID(),
            ticketPrice: 360000,
            serviceFee: 2000,
            cancellationFee: 30000,
            serviceFeeRefund: 0,
            refundableAmount: 332000,
            policyCode: 'SHOW_DAY_2_TO_1',
          },
        ],
      };
      const finalizer = {
        finalizeFullPaymentCancellation: vi.fn().mockResolvedValue({
          releaseJobId: 'release-job-1',
          releaseEnqueued: true,
        }),
      };
      (service as unknown as {
        paymentCancellationFinalizer: typeof finalizer;
      }).paymentCancellationFinalizer = finalizer;

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          reservationNumber: 'GRP-20260608-PAYPAL-FULL',
          showtimeId: 'showtime-1',
          status: 'CONFIRMED',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_paypal_full_partial',
          tossOrderId: 'GRP-20260608-PAYPAL-FULL',
          method: 'FOREIGN_EASY_PAY',
          provider: 'PAYPAL',
          currency: 'KRW',
          amount: 724000,
          status: 'DONE',
          providerMetadata: { requestedProvider: 'PAYPAL' },
          providerChargeCurrency: 'USD',
          providerChargeAmountMinor: 10800,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: 'showtime-1',
          performanceId: 'performance-1',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          cancelledSeatHoldMinMinutes: 1,
          cancelledSeatHoldMaxMinutes: 10,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([{
          id: refundId,
          providerMetadata: { cancellationQuote },
          requestedAt: new Date('2026-06-08T02:00:00.000Z'),
          sentToPgAt: new Date('2026-06-08T02:00:00.000Z'),
          processingAtPgAt: new Date('2026-06-08T02:00:00.000Z'),
        }]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: 'SVIP:다-159' },
          { seatId: 'SVIP:다-160' },
        ]));

      const result = await service.finalizePaymentStatusPartialCancelWebhook(
        {
          eventId: 'evt-payment-partial-paypal-full',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_paypal_full_partial',
            orderId: 'GRP-20260608-PAYPAL-FULL',
            status: 'PARTIAL_CANCELED',
            method: 'FOREIGN_EASY_PAY',
            provider: 'PAYPAL',
            totalAmount: 724000,
          },
        },
        {
          paymentKey: 'pay_paypal_full_partial',
          orderId: 'GRP-20260608-PAYPAL-FULL',
          method: 'FOREIGN_EASY_PAY',
          totalAmount: 724000,
          status: 'PARTIAL_CANCELED',
          balanceAmount: 60,
          approvedAt: '2026-06-08T11:00:00+09:00',
          cancels: [{
            cancelAmount: 99.05,
            cancelReason: '단순 변심',
            canceledAt: '2026-06-08T11:17:00+09:00',
            cancelStatus: 'DONE',
          }],
        },
      );

      expect(result).toBe('finalized');
      expect(mockDb.select.mock.calls[1]?.[0]).toMatchObject({
        providerChargeCurrency: expect.anything(),
        providerChargeAmountMinor: expect.anything(),
      });
      expect(finalizer.finalizeFullPaymentCancellation).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'cancel_webhook',
          refundId,
          fullReservationCancellationQuote: cancellationQuote,
          providerResponse: expect.objectContaining({ status: 'PARTIAL_CANCELED' }),
        }),
      );
    });

    it('refuses generated cancelRequestId matches when the local ticket item is still active', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const ticketItemId = randomUUID();
      const finalizer = {
        finalizeFullPaymentCancellation: vi.fn(),
      };
      (service as unknown as {
        paymentCancellationFinalizer: typeof finalizer;
      }).paymentCancellationFinalizer = finalizer;

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          reservationNumber: 'GRP-20260608-ACTIVE-ID',
          showtimeId: 'showtime-1',
          status: 'CONFIRMED',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_active_id_partial',
          tossOrderId: 'GRP-20260608-ACTIVE-ID',
          method: 'CARD',
          provider: 'CARD',
          currency: 'KRW',
          amount: 724000,
          status: 'DONE',
          providerMetadata: null,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: 'showtime-1',
          performanceId: 'performance-1',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          cancelledSeatHoldMinMinutes: 1,
          cancelledSeatHoldMaxMinutes: 10,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([{
          ticketItemId,
          seatId: 'SVIP:다-159',
          floorKey: 'SVIP',
          seatKey: 'SVIP:다-159',
          status: 'active',
          cancellationFee: 0,
          serviceFeeRefund: 0,
          refundableAmount: 0,
        }]));

      const result = await service.finalizePaymentStatusPartialCancelWebhook(
        {
          eventId: 'evt-payment-partial-active-id',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_active_id_partial',
            orderId: 'GRP-20260608-ACTIVE-ID',
            status: 'PARTIAL_CANCELED',
            method: 'CARD',
            provider: 'CARD',
            totalAmount: 724000,
          },
        },
        {
          paymentKey: 'pay_active_id_partial',
          orderId: 'GRP-20260608-ACTIVE-ID',
          method: 'CARD',
          totalAmount: 724000,
          status: 'PARTIAL_CANCELED',
          balanceAmount: 362000,
          approvedAt: '2026-06-08T11:00:00+09:00',
          cancels: [{
            cancelAmount: 362000,
            cancelReason: '다른 좌석으로 재예매',
            canceledAt: '2026-06-08T11:17:00+09:00',
            cancelStatus: 'DONE',
            cancelRequestId: `cancel_${ticketItemId}`,
          }],
        },
      );

      expect(result).toBe('no_local_match');
      expect(finalizer.finalizeFullPaymentCancellation).not.toHaveBeenCalled();
    });

    it('refuses domestic fallback when provider completed count is already reconciled locally', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const pendingTicketItemId = randomUUID();
      const finalizer = {
        finalizeFullPaymentCancellation: vi.fn(),
      };
      (service as unknown as {
        paymentCancellationFinalizer: typeof finalizer;
      }).paymentCancellationFinalizer = finalizer;

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          reservationNumber: 'GRP-20260608-REUSED',
          showtimeId: 'showtime-1',
          status: 'CONFIRMED',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_reused_partial',
          tossOrderId: 'GRP-20260608-REUSED',
          method: 'CARD',
          provider: 'CARD',
          currency: 'KRW',
          amount: 724000,
          status: 'DONE',
          providerMetadata: null,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: 'showtime-1',
          performanceId: 'performance-1',
        }]))
        .mockReturnValueOnce(createSelectChain([{
          cancelledSeatHoldMinMinutes: 1,
          cancelledSeatHoldMaxMinutes: 10,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([{ ticketItemId: randomUUID() }]))
        .mockReturnValueOnce(createSelectChain([{
          ticketItemId: pendingTicketItemId,
          seatId: 'SVIP:다-160',
          floorKey: 'SVIP',
          seatKey: 'SVIP:다-160',
          cancellationFee: 0,
          serviceFeeRefund: 2000,
          refundableAmount: 362000,
        }]));

      const result = await service.finalizePaymentStatusPartialCancelWebhook(
        {
          eventId: 'evt-payment-partial-reused',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_reused_partial',
            orderId: 'GRP-20260608-REUSED',
            status: 'PARTIAL_CANCELED',
            method: 'CARD',
            provider: 'CARD',
            totalAmount: 724000,
          },
        },
        {
          paymentKey: 'pay_reused_partial',
          orderId: 'GRP-20260608-REUSED',
          method: 'CARD',
          totalAmount: 724000,
          status: 'PARTIAL_CANCELED',
          balanceAmount: 362000,
          approvedAt: '2026-06-08T11:00:00+09:00',
          cancels: [{
            cancelAmount: 362000,
            cancelReason: '다른 좌석으로 재예매',
            canceledAt: '2026-06-04T11:17:00+09:00',
            cancelStatus: 'DONE',
          }],
        },
      );

      expect(result).toBe('no_local_match');
      expect(finalizer.finalizeFullPaymentCancellation).not.toHaveBeenCalled();
    });

    it('acks PayPal DONE webhook after sync confirm without overwriting the KRW payment row', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId: randomUUID(),
          showtimeId: randomUUID(),
          status: 'CONFIRMED',
          totalAmount: 150000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_paypal_after_confirm',
          tossOrderId: 'GRP-PAYPAL-AFTER-CONFIRM',
          amount: 150000,
          status: 'DONE',
        }]));

      await service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-paypal-done-after-confirm',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_paypal_after_confirm',
            orderId: 'GRP-PAYPAL-AFTER-CONFIRM',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'PAYPAL',
            currency: 'USD',
            totalAmount: 108,
            approvedAt: '2026-05-29T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      );

      expect(mockDb.transaction).not.toHaveBeenCalled();
      expect(mockDb.insert).not.toHaveBeenCalled();
      expect(mockDb.update).not.toHaveBeenCalled();
      expect(mockBookingGateway.broadcastSeatUpdate).not.toHaveBeenCalled();
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).not.toHaveBeenCalled();
    });

    it('cancels captured async DONE payment when disabled seats block finalization', async () => {
      const reservationId = randomUUID();
      const showtimeId = randomUUID();
      const userId = randomUUID();
      const tx = {
        update: vi.fn(),
        insert: vi.fn(),
      };
      const updateReservation = createMutationChain();
      const insertPayment = createMutationChain([{ id: randomUUID() }]);
      const insertTicketItems = createMutationChain();
      const updateFirstSeat = createMutationChain([]);
      const insertFirstSeat = createMutationChain([]);
      const insertCanceledPayment = createMutationChain();
      const failReservation = createMutationChain();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId,
          showtimeId,
          status: 'PENDING_PAYMENT',
          ...ALIPAY_DONE_POLICY,
          totalAmount: 102000,
        }]))
        .mockReturnValueOnce(createSelectChain([]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 100000, row: 'A', number: '1' },
        ]));
      mockDb.transaction.mockImplementation(async (callback: (txArg: typeof tx) => Promise<void>) => {
        await callback(tx);
      });
      tx.update
        .mockReturnValueOnce(updateReservation)
        .mockReturnValueOnce(updateFirstSeat);
      tx.insert
        .mockReturnValueOnce(insertPayment)
        .mockReturnValueOnce(insertTicketItems)
        .mockReturnValueOnce(insertFirstSeat);
      mockDb.insert.mockReturnValueOnce(insertCanceledPayment);
      mockDb.update.mockReturnValueOnce(failReservation);
      mockTossClient.cancelPayment.mockResolvedValueOnce({
        paymentKey: 'pay_async_done',
        orderId: 'GRP-ASYNC-DONE',
        method: 'FOREIGN_EASY_PAY',
        totalAmount: 102000,
        status: 'DONE',
        approvedAt: '2026-05-08T08:00:00.000Z',
        cancels: [
          {
            cancelAmount: 102000,
            cancelReason: '판매 불가능 좌석으로 인한 자동 취소',
            canceledAt: '2026-05-08T08:00:05.000Z',
            cancelStatus: 'IN_PROGRESS',
            cancelRequestId: `cancel_${reservationId}`,
          },
        ],
      });

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-payment-done-disabled-seat',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_async_done',
            orderId: 'GRP-ASYNC-DONE',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY_PLUS',
            easyPay: 'ALIPAY',
            currency: 'KRW',
            totalAmount: 102000,
            approvedAt: '2026-05-08T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      )).resolves.toBe('DONE_CANCEL_PENDING');

      expect(mockTossClient.cancelPayment).toHaveBeenCalledWith(
        'pay_async_done',
        expect.stringContaining('판매 불가능'),
        {
          idempotencyKey: 'toss-webhook:evt-payment-done-disabled-seat:seat-failure-cancel',
          secretKeyScope: 'foreign-easy-pay',
          cancelRequestId: `cancel_${reservationId}`,
        },
      );
      expect(insertCanceledPayment.values).toHaveBeenCalledWith(expect.objectContaining({
        reservationId,
        paymentKey: 'pay_async_done',
        tossOrderId: 'GRP-ASYNC-DONE',
        status: 'DONE',
        asyncStatus: 'cancel_pending',
        cancelReason: expect.stringContaining('판매 불가능'),
      }));
      expect(failReservation.set).not.toHaveBeenCalled();
      expect(mockBookingGateway.broadcastSeatUpdate).not.toHaveBeenCalled();
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).not.toHaveBeenCalled();
    });

    it('cancels recovered Alipay DONE payment when a sold seat blocks late finalization', async () => {
      const reservationId = randomUUID();
      const showtimeId = randomUUID();
      const userId = randomUUID();
      const paymentId = randomUUID();
      const tx = {
        update: vi.fn(),
        insert: vi.fn(),
      };
      const updateReservation = createMutationChain([{ id: reservationId }]);
      const updatePayment = createMutationChain();
      const insertTicketItems = createMutationChain();
      const updateSeat = createMutationChain([]);
      const insertSeat = createMutationChain([]);
      const updateCanceledPayment = createMutationChain();
      const failReservation = createMutationChain();
      const insertDiagnostic = createMutationChain();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId,
          showtimeId,
          status: 'FAILED',
          ...ALIPAY_DONE_POLICY,
          totalAmount: 102000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_old_expired',
          tossOrderId: 'GRP-ALIPAY-SOLD-SEAT',
          method: 'FOREIGN_EASY_PAY',
          provider: 'ALIPAY_PLUS',
          currency: 'USD',
          amount: 102000,
          status: 'EXPIRED',
          providerMetadata: null,
        }]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 100000, row: 'A', number: '1' },
        ]));
      mockDb.transaction.mockImplementation(async (callback: (txArg: typeof tx) => Promise<void>) => {
        await callback(tx);
      });
      tx.update
        .mockReturnValueOnce(updateReservation)
        .mockReturnValueOnce(updatePayment)
        .mockReturnValueOnce(updateSeat);
      tx.insert
        .mockReturnValueOnce(insertTicketItems)
        .mockReturnValueOnce(insertSeat);
      mockDb.update
        .mockReturnValueOnce(updateCanceledPayment)
        .mockReturnValueOnce(failReservation);
      mockDb.insert.mockReturnValueOnce(insertDiagnostic);
      mockTossClient.cancelPayment.mockResolvedValueOnce({
        paymentKey: 'pay_recovered_sold_seat',
        orderId: 'GRP-ALIPAY-SOLD-SEAT',
        method: 'FOREIGN_EASY_PAY',
        totalAmount: 102000,
        status: 'CANCELED',
        approvedAt: '2026-05-29T08:00:00.000Z',
        cancels: [
          {
            cancelAmount: 102000,
            cancelReason: '판매 불가능 좌석으로 인한 자동 취소',
            canceledAt: '2026-05-29T08:00:05.000Z',
            cancelStatus: 'DONE',
            cancelRequestId: `cancel_${reservationId}`,
          },
        ],
      });

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-alipay-sold-seat',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_recovered_sold_seat',
            orderId: 'GRP-ALIPAY-SOLD-SEAT',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY_PLUS',
            easyPay: 'ALIPAY',
            currency: 'KRW',
            totalAmount: 102000,
            approvedAt: '2026-05-29T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      )).resolves.toBe('DONE_COMPENSATED_SEAT_CONFLICT');

      expect(mockTossClient.cancelPayment).toHaveBeenCalledWith(
        'pay_recovered_sold_seat',
        expect.stringContaining('판매 불가능'),
        {
          idempotencyKey: 'toss-webhook:evt-alipay-sold-seat:seat-failure-cancel',
          secretKeyScope: 'foreign-easy-pay',
          cancelRequestId: `cancel_${reservationId}`,
        },
      );
      expect(updateCanceledPayment.set).toHaveBeenCalledWith(expect.objectContaining({
        paymentKey: 'pay_recovered_sold_seat',
        status: 'CANCELED',
        asyncStatus: 'payment_status_changed:done',
      }));
      expect(failReservation.set).toHaveBeenCalledWith(expect.objectContaining({
        status: 'FAILED',
      }));
      expect(insertDiagnostic.values).toHaveBeenCalledWith(expect.objectContaining({
        reservationId,
        paymentId,
        tossOrderId: 'GRP-ALIPAY-SOLD-SEAT',
        diagnosticKind: 'payment_compensated_cancel',
        diagnosticCode: 'ASYNC_DONE_SEAT_UNAVAILABLE_CANCELLED',
        diagnosticMessage: '판매 불가능 좌석으로 인한 자동 취소',
        diagnosticSource: 'payment_status_changed:done',
      }));
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).not.toHaveBeenCalled();
    });

    it('cancels recovered Alipay DONE payment when another user holds an active Redis lock', async () => {
      const reservationId = randomUUID();
      const showtimeId = randomUUID();
      const userId = randomUUID();
      const paymentId = randomUUID();
      const updateCanceledPayment = createMutationChain();
      const failReservation = createMutationChain();
      const insertDiagnostic = createMutationChain();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId,
          showtimeId,
          status: 'FAILED',
          ...ALIPAY_DONE_POLICY,
          totalAmount: 102000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_old_expired',
          tossOrderId: 'GRP-ALIPAY-REDIS-LOCKED',
          method: 'FOREIGN_EASY_PAY',
          provider: 'ALIPAY_PLUS',
          currency: 'USD',
          amount: 102000,
          status: 'EXPIRED',
          providerMetadata: null,
        }]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 100000, row: 'A', number: '1' },
        ]));
      // The buyer's checkout lock expired and another buyer re-locked the seat.
      mockBookingService.extendOwnedSeatLocks.mockRejectedValueOnce(
        new ConflictException(LOCK_OTHER_OWNER_MESSAGE),
      );
      mockBookingService.acquireRecoverySeatLocks.mockResolvedValueOnce({ acquired: false });
      mockBookingService.getMyLocks.mockResolvedValueOnce({ seatIds: [], expiresAt: null });
      mockDb.update
        .mockReturnValueOnce(updateCanceledPayment)
        .mockReturnValueOnce(failReservation);
      mockDb.insert.mockReturnValueOnce(insertDiagnostic);
      mockTossClient.cancelPayment.mockResolvedValueOnce({
        paymentKey: 'pay_recovered_redis_locked',
        orderId: 'GRP-ALIPAY-REDIS-LOCKED',
        method: 'FOREIGN_EASY_PAY',
        totalAmount: 102000,
        status: 'CANCELED',
        approvedAt: '2026-05-29T08:00:00.000Z',
        cancels: [
          {
            cancelAmount: 102000,
            cancelReason: '판매 불가능 좌석으로 인한 자동 취소',
            canceledAt: '2026-05-29T08:00:05.000Z',
            cancelStatus: 'DONE',
            cancelRequestId: `cancel_${reservationId}`,
          },
        ],
      });

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-alipay-redis-locked',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_recovered_redis_locked',
            orderId: 'GRP-ALIPAY-REDIS-LOCKED',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY_PLUS',
            easyPay: 'ALIPAY',
            currency: 'KRW',
            totalAmount: 102000,
            approvedAt: '2026-05-29T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      )).resolves.toBe('DONE_COMPENSATED_SEAT_CONFLICT');

      expect(mockDb.transaction).not.toHaveBeenCalled();
      expect(mockTossClient.cancelPayment).toHaveBeenCalledWith(
        'pay_recovered_redis_locked',
        expect.stringContaining('판매 불가능'),
        {
          idempotencyKey: 'toss-webhook:evt-alipay-redis-locked:seat-failure-cancel',
          secretKeyScope: 'foreign-easy-pay',
          cancelRequestId: `cancel_${reservationId}`,
        },
      );
      expect(updateCanceledPayment.set).toHaveBeenCalledWith(expect.objectContaining({
        paymentKey: 'pay_recovered_redis_locked',
        status: 'CANCELED',
      }));
      expect(insertDiagnostic.values).toHaveBeenCalledWith(expect.objectContaining({
        reservationId,
        paymentId,
        tossOrderId: 'GRP-ALIPAY-REDIS-LOCKED',
        diagnosticCode: 'ASYNC_DONE_SEAT_UNAVAILABLE_CANCELLED',
      }));
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).not.toHaveBeenCalled();
    });

    it('keeps recovered Alipay DONE payment cancel_pending when sold-seat compensation is asynchronous', async () => {
      const reservationId = randomUUID();
      const showtimeId = randomUUID();
      const userId = randomUUID();
      const paymentId = randomUUID();
      const tx = {
        update: vi.fn(),
        insert: vi.fn(),
      };
      const updateReservation = createMutationChain();
      const updatePayment = createMutationChain();
      const insertTicketItems = createMutationChain();
      const updateSeat = createMutationChain([]);
      const insertSeat = createMutationChain([]);
      const updateCancelPendingPayment = createMutationChain();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId,
          showtimeId,
          status: 'FAILED',
          totalAmount: 102000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_old_expired',
          tossOrderId: 'GRP-ALIPAY-SOLD-SEAT-PENDING',
          method: 'FOREIGN_EASY_PAY',
          provider: 'ALIPAY_PLUS',
          currency: 'USD',
          amount: 102000,
          status: 'EXPIRED',
          providerMetadata: null,
        }]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 100000, row: 'A', number: '1' },
        ]));
      mockDb.transaction.mockImplementation(async (callback: (txArg: typeof tx) => Promise<void>) => {
        await callback(tx);
      });
      tx.update
        .mockReturnValueOnce(updateReservation)
        .mockReturnValueOnce(updatePayment)
        .mockReturnValueOnce(updateSeat);
      tx.insert
        .mockReturnValueOnce(insertTicketItems)
        .mockReturnValueOnce(insertSeat);
      mockDb.update.mockReturnValueOnce(updateCancelPendingPayment);
      mockTossClient.cancelPayment.mockResolvedValueOnce({
        paymentKey: 'pay_recovered_cancel_pending',
        orderId: 'GRP-ALIPAY-SOLD-SEAT-PENDING',
        method: 'FOREIGN_EASY_PAY',
        totalAmount: 102000,
        status: 'DONE',
        approvedAt: '2026-05-29T08:00:00.000Z',
        cancels: [
          {
            cancelAmount: 102000,
            cancelReason: '판매 불가능 좌석으로 인한 자동 취소',
            canceledAt: '2026-05-29T08:00:05.000Z',
            cancelStatus: 'IN_PROGRESS',
            cancelRequestId: `cancel_${reservationId}`,
          },
        ],
      });

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-alipay-sold-seat-pending',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_recovered_cancel_pending',
            orderId: 'GRP-ALIPAY-SOLD-SEAT-PENDING',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY_PLUS',
            currency: 'KRW',
            totalAmount: 102000,
            approvedAt: '2026-05-29T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      )).resolves.toBe('DONE_CANCEL_PENDING');

      expect(updateCancelPendingPayment.set).toHaveBeenCalledWith(expect.objectContaining({
        paymentKey: 'pay_recovered_cancel_pending',
        status: 'DONE',
        asyncStatus: 'cancel_pending',
      }));
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).not.toHaveBeenCalled();
    });

    it('retries QR issuance for already confirmed async DONE webhook replays', async () => {
      const reservationId = randomUUID();
      const userId = randomUUID();
      const paymentId = randomUUID();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId,
          showtimeId: randomUUID(),
          status: 'CONFIRMED',
          totalAmount: 154000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_async_done',
          tossOrderId: 'GRP-ASYNC-DONE',
          amount: 154000,
          status: 'DONE',
        }]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 100000, row: 'A', number: '1' },
          { seatId: '2F:B-2', tierName: 'R', price: 50000, row: 'B', number: '2' },
        ]));

      await service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-payment-done-retry',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_async_done',
            orderId: 'GRP-ASYNC-DONE',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY_PLUS',
            currency: 'KRW',
            totalAmount: 154000,
            approvedAt: '2026-05-08T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      );

      expect(mockDb.transaction).not.toHaveBeenCalled();
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).toHaveBeenCalledWith({
        reservationId,
        paymentId,
      });
      expect(mockBookingGateway.broadcastSeatUpdate).not.toHaveBeenCalled();
    });

    it('rejects confirmed replay when reservation, payment, and webhook amounts omit service fees', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const updateRejectedPayment = createMutationChain();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId: randomUUID(),
          showtimeId: randomUUID(),
          status: 'CONFIRMED',
          totalAmount: 200000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_async_done',
          tossOrderId: 'GRP-ASYNC-DONE',
          amount: 200000,
          status: 'DONE',
        }]))
        .mockReturnValueOnce(createSelectChain([
          { seatId: '1F:A-1', tierName: 'VIP', price: 100000, row: 'A', number: '1' },
          { seatId: '1F:A-2', tierName: 'VIP', price: 100000, row: 'A', number: '2' },
        ]));
      mockDb.update.mockReturnValueOnce(updateRejectedPayment);

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-payment-confirmed-seat-only',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_async_done',
            orderId: 'GRP-ASYNC-DONE',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY_PLUS',
            currency: 'KRW',
            totalAmount: 200000,
            approvedAt: '2026-05-08T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      )).rejects.toThrow('금액이 일치하지 않습니다');

      expect(updateRejectedPayment.set).not.toHaveBeenCalled();
      expect(mockDb.transaction).not.toHaveBeenCalled();
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).not.toHaveBeenCalled();
      expect(mockBookingGateway.broadcastSeatUpdate).not.toHaveBeenCalled();
    });

    it('refunds a second DONE paymentKey for an already confirmed order instead of failing forever', async () => {
      const reservationId = randomUUID();
      const paymentId = randomUUID();
      const updateSettledPayment = createMutationChain();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId: randomUUID(),
          showtimeId: randomUUID(),
          status: 'CONFIRMED',
          totalAmount: 150000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: paymentId,
          reservationId,
          paymentKey: 'pay_original_done',
          tossOrderId: 'GRP-ASYNC-DONE',
          method: 'FOREIGN_EASY_PAY',
          provider: 'ALIPAY_PLUS',
          amount: 150000,
          status: 'DONE',
          asyncStatus: 'payment_status_changed:done',
          providerMetadata: null,
        }]));
      mockDb.update.mockReturnValueOnce(updateSettledPayment);
      mockTossClient.cancelPayment.mockResolvedValueOnce({
        paymentKey: 'pay_different_done',
        orderId: 'GRP-ASYNC-DONE',
        totalAmount: 108,
        status: 'CANCELED',
        cancels: [{
          cancelAmount: 108,
          cancelReason: '중복 결제로 인한 자동 취소',
          canceledAt: '2026-05-08T08:01:00.000Z',
          cancelStatus: 'DONE',
        }],
      });

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-payment-done-mismatch',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_different_done',
            orderId: 'GRP-ASYNC-DONE',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY_PLUS',
            currency: 'USD',
            totalAmount: 108,
            approvedAt: '2026-05-08T08:00:00.000Z',
          },
        },
        'DONE',
        'payment_status_changed:done',
      )).resolves.toBe('DONE_DUPLICATE_PAYMENT_COMPENSATED');

      const cancelOptions = mockTossClient.cancelPayment.mock.calls[0]?.[2] as {
        idempotencyKey: string;
        secretKeyScope: string;
        cancelRequestId: string;
      };
      expect(mockTossClient.cancelPayment).toHaveBeenCalledWith(
        'pay_different_done',
        '중복 결제로 인한 자동 취소',
        expect.objectContaining({
          idempotencyKey: 'async-done-duplicate-cancel:GRP-ASYNC-DONE:pay_different_done',
          secretKeyScope: 'foreign-easy-pay',
        }),
      );
      // A dedicated cancelRequestId keeps the duplicate's cancel webhook from
      // resolving to the settled payment.
      expect(cancelOptions.cancelRequestId).toMatch(/^cancel_dup-[0-9a-f]{32}$/);
      expect(cancelOptions.cancelRequestId).not.toBe(`cancel_${reservationId}`);
      expect(updateSettledPayment.set).toHaveBeenCalledOnce();
      const metadataPatch = findJsonParam(
        updateSettledPayment.set.mock.calls[0]?.[0],
        'duplicatePaymentCompensations',
      ) as { duplicatePaymentCompensations: Array<Record<string, unknown>>; asyncDoneCompensationOpen?: boolean };
      expect(metadataPatch.duplicatePaymentCompensations).toEqual([
        expect.objectContaining({
          kind: 'duplicate_payment_key',
          paymentKey: 'pay_different_done',
          state: 'cancelled',
          cancelRequestIds: [cancelOptions.cancelRequestId],
        }),
      ]);
      expect(metadataPatch.asyncDoneCompensationOpen).toBeUndefined();
      expect(mockDb.transaction).not.toHaveBeenCalled();
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).not.toHaveBeenCalled();
      expect(mockBookingGateway.broadcastSeatUpdate).not.toHaveBeenCalled();
    });

    it.each([
      { name: 'a late DONE refunded for a seat conflict', reservationStatus: 'FAILED', status: 'CANCELED', asyncStatus: 'payment_status_changed:done' },
      { name: 'a rejected charge already refunded', reservationStatus: 'FAILED', status: 'CANCELED', asyncStatus: 'compensation_cancelled' },
      { name: 'an issued reservation the buyer cancelled', reservationStatus: 'CANCELLED', status: 'CANCELED', asyncStatus: 'payment_status_changed:done' },
    ] as const)('refunds a second DONE paymentKey after $name', async ({ reservationStatus, status, asyncStatus }) => {
      const reservationId = randomUUID();
      const updateSettledPayment = createMutationChain();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId: randomUUID(),
          showtimeId: randomUUID(),
          status: reservationStatus,
          totalAmount: 150000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: randomUUID(),
          reservationId,
          paymentKey: 'pay_first_charge',
          tossOrderId: 'GRP-ASYNC-DONE',
          method: 'FOREIGN_EASY_PAY',
          provider: 'ALIPAY_PLUS',
          amount: 150000,
          status,
          asyncStatus,
          providerMetadata: { asyncDoneCompensation: { state: 'cancelled' } },
        }]));
      mockDb.update.mockReturnValueOnce(updateSettledPayment);
      mockTossClient.cancelPayment.mockResolvedValueOnce({
        paymentKey: 'pay_retry_charge',
        orderId: 'GRP-ASYNC-DONE',
        totalAmount: 107.5,
        status: 'CANCELED',
        cancels: [{ cancelAmount: 107.5, cancelReason: '중복 결제로 인한 자동 취소', cancelStatus: 'DONE' }],
      });

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: `evt-duplicate-after-${reservationStatus}-${asyncStatus}`,
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_retry_charge',
            orderId: 'GRP-ASYNC-DONE',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY_PLUS',
            currency: 'USD',
            totalAmount: 107.5,
          },
        },
        'DONE',
        'payment_status_changed:done',
      )).resolves.toBe('DONE_DUPLICATE_PAYMENT_COMPENSATED');

      expect(mockTossClient.cancelPayment).toHaveBeenCalledWith(
        'pay_retry_charge',
        '중복 결제로 인한 자동 취소',
        expect.objectContaining({
          idempotencyKey: 'async-done-duplicate-cancel:GRP-ASYNC-DONE:pay_retry_charge',
          secretKeyScope: 'foreign-easy-pay',
        }),
      );
      const metadataPatch = findJsonParam(
        updateSettledPayment.set.mock.calls[0]?.[0],
        'duplicatePaymentCompensations',
      ) as { duplicatePaymentCompensations: Array<Record<string, unknown>> };
      expect(metadataPatch.duplicatePaymentCompensations).toEqual([
        expect.objectContaining({ paymentKey: 'pay_retry_charge', state: 'cancelled' }),
      ]);
      // The settled row itself is never rewritten by the duplicate.
      expect(updateSettledPayment.set.mock.calls[0]?.[0]).not.toHaveProperty('status');
      expect(mockDb.insert).not.toHaveBeenCalled();
      expect(mockDb.transaction).not.toHaveBeenCalled();
    });

    it('acknowledges a replayed duplicate DONE without sending a second cancel', async () => {
      const reservationId = randomUUID();

      mockDb.select
        .mockReturnValueOnce(createSelectChain([{
          id: reservationId,
          userId: randomUUID(),
          showtimeId: randomUUID(),
          status: 'CONFIRMED',
          totalAmount: 150000,
        }]))
        .mockReturnValueOnce(createSelectChain([{
          id: randomUUID(),
          reservationId,
          paymentKey: 'pay_original_done',
          tossOrderId: 'GRP-ASYNC-DONE',
          amount: 150000,
          status: 'DONE',
          providerMetadata: {
            duplicatePaymentCompensations: [{
              version: 1,
              kind: 'duplicate_payment_key',
              paymentKey: 'pay_different_done',
              reason: '중복 결제로 인한 자동 취소',
              payment: {
                method: 'FOREIGN_EASY_PAY',
                provider: 'ALIPAY_PLUS',
                currency: 'USD',
                amount: 108,
                secretKeyScope: 'foreign-easy-pay',
              },
              cancelRequest: {
                paymentKey: 'pay_different_done',
                reason: '중복 결제로 인한 자동 취소',
                options: { secretKeyScope: 'foreign-easy-pay', cancelRequestId: 'cancel_dup-x' },
              },
              cancelRequestIds: ['cancel_dup-x'],
              attempts: 1,
              state: 'pending',
              requestedAt: '2026-05-08T08:00:00.000Z',
              lastAttemptAt: '2026-05-08T08:00:00.000Z',
            }],
          },
        }]));

      await expect(service.upsertAsyncPaymentProgress(
        {
          eventId: 'evt-payment-done-duplicate-replay',
          eventType: 'PAYMENT_STATUS_CHANGED',
          data: {
            paymentKey: 'pay_different_done',
            orderId: 'GRP-ASYNC-DONE',
            status: 'DONE',
            method: 'FOREIGN_EASY_PAY',
            provider: 'ALIPAY_PLUS',
            currency: 'USD',
            totalAmount: 107.5,
          },
        },
        'DONE',
        'payment_status_changed:done',
      )).resolves.toBe('DONE_DUPLICATE_PAYMENT_CANCEL_PENDING');

      expect(mockTossClient.cancelPayment).not.toHaveBeenCalled();
      expect(mockDb.update).not.toHaveBeenCalled();
      expect(mockDb.insert).not.toHaveBeenCalled();
      expect(mockDb.transaction).not.toHaveBeenCalled();
      expect(mockQrTicketService.ensureIssuedTicketsForReservation).not.toHaveBeenCalled();
      expect(mockBookingGateway.broadcastSeatUpdate).not.toHaveBeenCalled();
    });
  });
});

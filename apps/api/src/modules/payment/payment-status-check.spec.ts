import { describe, expect, it, vi } from 'vitest';
import { NotFoundException } from '@nestjs/common';
import { PaymentService } from './payment.service.js';
import { TossPaymentError } from './toss-payments.client.js';

function setup(overrides: Record<string, unknown> = {}, paymentKey: string | null = 'stored-key') {
  const reservation = { id: 'reservation', status: 'PENDING_PAYMENT', createdAt: new Date('2026-11-10T03:00:00Z'), checkoutStartedAt: new Date('2026-11-10T03:01:00Z'),
    checkoutPaymentMethod: { method: 'FOREIGN_EASY_PAY', provider: 'ALIPAY_PLUS', currency: 'USD' }, ...overrides };
  const chain = (rows: unknown[]) => ({ from: () => ({ where: vi.fn().mockResolvedValue(rows) }) });
  const db = { select: vi.fn().mockReturnValueOnce(chain(overrides.missing ? [] : [reservation])).mockReturnValue(chain(paymentKey ? [{ paymentKey }] : [])),
    update: vi.fn(() => ({ set: () => ({ where: async () => {} }) })) };
  const toss = { queryPaymentByOrderId: vi.fn(),
    queryTransactions: vi.fn().mockResolvedValue([{ transactionKey: 'tx', paymentKey: 'found-key', orderId: 'order' }]),
    cancelPayment: vi.fn() };
  const service = new PaymentService(db as never, undefined, undefined, toss as never);
  const reconcile = vi.spyOn(service, 'reconcileAsyncPaymentReturn').mockResolvedValue(undefined);
  const release = vi.spyOn(service, 'releaseTossPaymentHandoff');
  return { db, toss, service, reconcile, release };
}
const request = { orderId: 'order', userId: 'buyer' };

describe('owner-scoped manual payment status check', () => {
  it('refuses missing or other-owner orders before querying a provider', async () => {
    const { service, toss, reconcile } = setup({ missing: true });
    await expect(service.checkPaymentStatus(request)).rejects.toBeInstanceOf(NotFoundException);
    expect(toss.queryPaymentByOrderId).not.toHaveBeenCalled();
    expect(toss.queryTransactions).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
  });
  it.each([{ status: 'CONFIRMED' }, { status: 'FAILED' }, { checkoutStartedAt: null },
    { checkoutPaymentMethod: { method: 'CARD', provider: 'CARD', currency: 'KRW' } }])('leaves settled or merchant-confirmed orders alone: %j', async (overrides) => {
    const { service, toss, reconcile } = setup(overrides);
    await expect(service.checkPaymentStatus(request)).resolves.toEqual({ outcome: 'not_needed' });
    expect(toss.queryPaymentByOrderId).not.toHaveBeenCalled(); expect(reconcile).not.toHaveBeenCalled();
    expect(toss.queryTransactions).not.toHaveBeenCalled();
  });
  it('reconciles the stored key through the existing verified async return path', async () => {
    const { service, reconcile, release } = setup();
    await expect(service.checkPaymentStatus(request)).resolves.toEqual({ outcome: 'checked' });
    expect(reconcile).toHaveBeenCalledWith({ ...request, paymentKey: 'stored-key' });
    expect(release).not.toHaveBeenCalled();
  });
  it('discovers a missing return key through the supported foreign-MID ledger and verifies it before applying', async () => {
    const { service, toss, reconcile } = setup({}, null);
    toss.queryPaymentByOrderId.mockRejectedValue({ code: 'NOT_FOUND_PAYMENT' });
    await expect(service.checkPaymentStatus(request)).resolves.toEqual({ outcome: 'checked' });
    expect(toss.queryPaymentByOrderId).toHaveBeenCalledWith('order', expect.objectContaining({ secretKeyScope: 'foreign-easy-pay' }));
    expect(toss.queryTransactions).toHaveBeenCalledWith(expect.objectContaining({
      secretKeyScope: 'foreign-easy-pay', startDate: '2026-11-10T11:50:00', limit: 5000,
    }));
    expect(reconcile).toHaveBeenCalledWith({ ...request, paymentKey: 'found-key' });
  });
  it('checks a wallet session by order on a buyer request even before it appears in the transaction ledger', async () => {
    const { service, toss, reconcile } = setup({}, null);
    toss.queryPaymentByOrderId.mockResolvedValue({ orderId: 'order', paymentKey: 'expired-wallet-key', status: 'EXPIRED' });
    await expect(service.checkPaymentStatus(request)).resolves.toEqual({ outcome: 'checked' });
    expect(reconcile).toHaveBeenCalledWith({ ...request, paymentKey: 'expired-wallet-key' });
    expect(toss.queryTransactions).not.toHaveBeenCalled();
  });
  it('reconciles a transaction on the next page even when the order lookup returns a real 404', async () => {
    const { service, toss, reconcile, db } = setup({}, null);
    toss.queryPaymentByOrderId.mockRejectedValue(new TossPaymentError('NOT_FOUND_PAYMENT', 'missing', 404));
    toss.queryTransactions.mockResolvedValueOnce(Array.from({ length: 5000 }, (_, i) => ({
      orderId: 'another-order', paymentKey: 'other', transactionKey: `cursor-${i}` })))
      .mockResolvedValueOnce([{ orderId: 'order', paymentKey: 'paid-key', transactionKey: 'next' }]);
    expect(await service.checkPaymentStatus(request)).toEqual({ outcome: 'checked' });
    expect(toss.queryTransactions).toHaveBeenNthCalledWith(2, expect.objectContaining({ startingAfter: 'cursor-4999' }));
    expect(reconcile).toHaveBeenCalledWith({ ...request, paymentKey: 'paid-key' });
    expect(db.update).not.toHaveBeenCalled();
  });
  it.each(['NOT_FOUND_PAYMENT', 'NOT_FOUND_MERCHANT', 'TIMEOUT'])('keeps an old handoff blocked when lookup fails with %s', async (code) => {
    const { service, toss, reconcile, release, db } = setup({}, null);
    toss.queryTransactions.mockRejectedValue({ code });
    await expect(service.checkPaymentStatus(request)).resolves.toEqual({ outcome: 'unavailable' });
    expect(reconcile).not.toHaveBeenCalled(); expect(release).not.toHaveBeenCalled();
    expect(toss.cancelPayment).not.toHaveBeenCalled(); expect(db.update).not.toHaveBeenCalled();
  });
  it('records an exact individual-MID miss only after a complete ledger check', async () => {
    const { service, toss, reconcile, release, db } = setup({}, null);
    toss.queryPaymentByOrderId.mockRejectedValue(new TossPaymentError('NOT_FOUND_PAYMENT', 'missing', 404));
    toss.queryTransactions.mockResolvedValue([{ transactionKey: 'other-tx', paymentKey: 'other-key', orderId: 'another-order' }]);
    await expect(service.checkPaymentStatus(request)).resolves.toEqual({ outcome: 'checked' });
    expect(reconcile).not.toHaveBeenCalled(); expect(release).not.toHaveBeenCalled();
    expect(toss.cancelPayment).not.toHaveBeenCalled(); expect(db.update).toHaveBeenCalledTimes(1);
  });
  it.each([new TossPaymentError('NOT_FOUND_MERCHANT', 'unknown merchant', 404),
    new TossPaymentError('NOT_FOUND_PAYMENT', 'outage', 503), new Error('timeout')])(
    'keeps an empty ledger unverified when the exact lookup is inconclusive', async error => {
      const { service, toss, db } = setup({}, null);
      toss.queryPaymentByOrderId.mockRejectedValue(error); toss.queryTransactions.mockResolvedValue([]);
      expect(await service.checkPaymentStatus(request)).toEqual({ outcome: 'unavailable' });
      expect(db.update).not.toHaveBeenCalled();
    });
  it.each([
    [{ transactionKey: 'tx', orderId: 'order' }],
    [{ transactionKey: 'tx1', orderId: 'order', paymentKey: 'one' }, { transactionKey: 'tx2', orderId: 'order', paymentKey: 'two' }],
    Array.from({ length: 5000 }, (_, i) => ({ transactionKey: `tx${i}`, orderId: 'another-order', paymentKey: 'other-key' })),
  ])('keeps incomplete or ambiguous provider evidence unresolved', async (...rows) => {
    const { service, toss, reconcile, db } = setup({}, null);
    toss.queryTransactions.mockResolvedValue(rows);
    await expect(service.checkPaymentStatus(request)).resolves.toEqual({ outcome: 'unavailable' });
    expect(reconcile).not.toHaveBeenCalled(); expect(db.update).not.toHaveBeenCalled();
  });
  it('does not claim a successful check when provider reconciliation fails', async () => {
    const { service, reconcile } = setup(); reconcile.mockRejectedValue(new Error('mismatched order'));
    await expect(service.checkPaymentStatus(request)).resolves.toEqual({ outcome: 'unavailable' });
  });
});

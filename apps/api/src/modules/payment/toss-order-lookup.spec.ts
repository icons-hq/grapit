import { afterEach, describe, expect, it, vi } from 'vitest';
import { TossPaymentsClient } from './toss-payments.client.js';
const response = { paymentKey: 'synthetic-key', orderId: 'order', status: 'EXPIRED', totalAmount: 416.16 };
function client(lookupKey = 'test_sk_synthetic_foreign') {
  const config: Record<string, string> = {
    TOSS_SECRET_KEY: 'test_sk_synthetic_default', TOSS_FOREIGN_EASY_PAY_SECRET_KEY: 'test_gsk_synthetic_widget',
    TOSS_FOREIGN_EASY_PAY_LOOKUP_SECRET_KEY: lookupKey,
  };
  return new TossPaymentsClient({ get: (name: string) => config[name] } as never);
}
afterEach(() => vi.unstubAllGlobals());
it('looks up the exact order with only the foreign account and a bounded timeout', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => response }); vi.stubGlobal('fetch', fetch);
  await expect(client().queryPaymentByOrderId('order', { secretKeyScope: 'foreign-easy-pay' })).resolves.toEqual(response);
  const [url, options] = fetch.mock.calls[0]!;
  expect(url).toBe('https://api.tosspayments.com/v1/payments/orders/order');
  expect(options.method).toBe('GET'); expect(options.signal).toBeInstanceOf(AbortSignal);
  expect(options.headers.Authorization).toBe(`Basic ${Buffer.from('test_sk_synthetic_foreign:').toString('base64')}`);
});
describe('order lookup evidence', () => {
  it.each(['', 'test_gsk_not_an_individual_key', 'live_sk_wrong_environment'])('keeps unusable keys off the order lookup route: %s', async key => {
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    await expect(client(key).queryPaymentByOrderId('order', { secretKeyScope: 'foreign-easy-pay' }))
      .rejects.toMatchObject({ code: 'WALLET_ORDER_LOOKUP_UNAVAILABLE' });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('still rechecks the discovered payment key under the wallet widget account', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => response }); vi.stubGlobal('fetch', fetch);
    await client().queryPayment('synthetic-key', { secretKeyScope: 'foreign-easy-pay' });
    expect(fetch.mock.calls[0]![1].headers.Authorization).toBe(`Basic ${Buffer.from('test_gsk_synthetic_widget:').toString('base64')}`);
  });
  it.each([{ ...response, orderId: 'another-order' }, {}, { ...response, paymentKey: '' }])('rejects mismatched or malformed responses: %j', async (body) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => body }));
    await expect(client().queryPaymentByOrderId('order')).rejects.toMatchObject({ code: 'INVALID_PROVIDER_RESPONSE' });
  });
  it('propagates unsupported merchant lookup without fabricating an unpaid result', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404, json: async () => ({ code: 'NOT_FOUND_MERCHANT' }) }));
    await expect(client().queryPaymentByOrderId('order')).rejects.toMatchObject({ code: 'NOT_FOUND_MERCHANT' });
  });
});

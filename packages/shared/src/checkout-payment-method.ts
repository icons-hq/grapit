import type { PaymentMethod } from './types/booking.types';
import type { PerformanceAllowedPaymentMethod } from './types/performance.types';

// Only documented SDK codes can reach the wallet diagnostic log. Error messages
// and unknown values can contain customer input and are never sent.
export const WALLET_SDK_ERROR_CODES = [
  'NEED_AGREEMENT_WITH_REQUIRED_TERMS', 'NOT_SELECTED_PAYMENT_METHOD', 'NOT_SETUP_AMOUNT',
  'INVALID_AMOUNT_CURRENCY', 'INVALID_AMOUNT_VALUE', 'INVALID_PARAMETERS', 'INVALID_METHOD_TRANSACTION',
  'INCORRECT_FAIL_URL_FORMAT', 'INCORRECT_SUCCESS_URL_FORMAT', 'NOT_SUPPORTED_PROMISE',
  'NOT_SUPPORTED_METHOD', 'PROVIDER_STATUS_UNHEALTHY', 'NETWORK_ERROR', 'UNKNOWN',
  'USER_CANCEL', 'PAY_PROCESS_CANCELED', 'PAYMENT_REQUEST_ABORTED', 'PAY_PROCESS_ABORTED',
] as const;

export type WalletSdkErrorCode = (typeof WALLET_SDK_ERROR_CODES)[number];

export function getWalletSdkErrorCode(code: unknown) {
  return WALLET_SDK_ERROR_CODES.find(known => known === code);
}

/**
 * Payment method categories a performance can allow and buyer checkout can complete. The
 * admin performance form offers exactly this list, and isCheckoutPaymentMethodAllowed
 * accepts nothing outside it, so the admin choices and the server-enforced set are the same.
 *
 * Virtual accounts require a separate deposit after merchant confirmation. Mobile phone
 * payments are unsupported. Widget selections
 * with no category here (PAYCO, Samsung Pay, gift certificates, unknown codes) are flagged
 * unsupported in the browser and never reach the server.
 */
export const CHECKOUT_CONFIGURABLE_PAYMENT_METHODS = [
  'CARD',
  'TRANSFER',
  'VIRTUAL_ACCOUNT',
  'SIMPLE_PAY',
  'FOREIGN_EASY_PAY',
] as const satisfies readonly PerformanceAllowedPaymentMethod[];

/** Only these supported routes require this merchant to request payment approval. */
export function isMerchantConfirmedCheckoutMethod(method: PaymentMethod | null | undefined): boolean {
  if (!method) return false;
  if (method.method === 'CARD') return method.provider === 'CARD';
  if (method.method === 'TRANSFER' || method.method === 'VIRTUAL_ACCOUNT') return method.provider === 'CARD';
  if (method.method === 'SIMPLE_PAY') {
    return ['TOSS_PAY', 'NAVER_PAY', 'KAKAOPAY'].includes(method.provider);
  }
  return method.method === 'FOREIGN_EASY_PAY' && method.provider === 'PAYPAL';
}

export interface EndCheckoutResponse {
  ended: true;
  canKeepSelection: boolean;
  paymentDeadlineAt?: string;
}

export function isForeignCheckout(method: PaymentMethod): boolean {
  return method.method === 'FOREIGN_EASY_PAY'
    || (method.method === 'CARD' && method.currency === 'USD')
    || method.overseasPaymentConsent?.required === true;
}

/** Consent timestamps can change on retry; the provider route and charge currency cannot. */
export function isSameCheckoutPaymentMethod(a: PaymentMethod, b: PaymentMethod): boolean {
  return a.method === b.method
    && a.provider === b.provider
    && (a.currency ?? (isForeignCheckout(a) ? 'USD' : 'KRW'))
      === (b.currency ?? (isForeignCheckout(b) ? 'USD' : 'KRW'))
    && isForeignCheckout(a) === isForeignCheckout(b);
}

/**
 * Reservation prepare answers 409 with this exact message when the method is not in the
 * performance's allowed payment methods. Checkout keeps the buyer on the payment step.
 */
export const CHECKOUT_PAYMENT_METHOD_NOT_ALLOWED_MESSAGE =
  '이 공연에서 사용할 수 없는 결제수단입니다. 다른 결제수단을 선택해주세요.';

/** Whether checkout can complete this method category under some performance policy. */
export function isCheckoutConfigurablePaymentMethod(method: Pick<PaymentMethod, 'method'>): boolean {
  return (CHECKOUT_CONFIGURABLE_PAYMENT_METHODS as readonly string[]).includes(method.method);
}

/**
 * Whether checkout may use this method category for a performance: it must be a category
 * checkout supports and one the performance allows. A stored policy that still lists
 * MOBILE_PHONE does not enable it.
 */
export function isCheckoutPaymentMethodAllowed(
  method: Pick<PaymentMethod, 'method'>,
  allowedPaymentMethods: readonly string[],
): boolean {
  return isCheckoutConfigurablePaymentMethod(method)
    && allowedPaymentMethods.includes(method.method);
}

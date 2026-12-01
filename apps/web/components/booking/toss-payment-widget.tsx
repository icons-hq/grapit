'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  forwardRef,
  useImperativeHandle,
} from 'react';
import { useLocale } from 'next-intl';
import {
  loadTossPayments,
  type TossPaymentsWidgets,
  type WidgetAgreementStatus,
} from '@tosspayments/tosspayments-sdk';
import { Loader2 } from 'lucide-react';
import { apiClient } from '@/lib/api-client';
import { getLocalizedPathname } from '@/components/i18n/locale-switcher';
import { getVisibleCopy, resolveVisibleCopyLocale } from '@/lib/i18n/visible-copy';
import {
  isCountryCode,
  TICKET_SERVICE_FEE_KRW,
  isCheckoutConfigurablePaymentMethod,
  isForeignCheckout,
  isSameCheckoutPaymentMethod,
  getWalletSdkErrorCode,
} from '@grabit/shared';
import { isPaymentCheckoutDismissal } from '@/lib/booking/payment-return';
import { getCheckoutCopy } from '@/lib/booking/checkout-copy';
import type {
  FloorAwareSeatSelection,
  PaymentMethod,
  PaymentProvider,
  PrepareReservationResponse,
  ProviderChargeQuote,
  WalletSdkErrorCode,
} from '@grabit/shared';

const OVERSEAS_PAYMENT_CONSENT_VERSION = '2026-09-21';
const USPAY_VARIANT_KEY = 'uspay';
const PAYPAL_WIDGET_USD_ESTIMATE_RATE = 0.00068;
const PROVIDER_CHARGE_QUOTE_PROVIDERS = new Set<PaymentProvider>(['ALIPAY_PLUS', 'PAYPAL']);
const PLACEHOLDER_PHONE_NUMBERS = new Set(['01000000000']);

/**
 * What a Toss widget selection code means for checkout (audit #70). The widget reports
 * either the English ENUM code or its Korean label, so both are listed. Any code that is
 * not listed (PAYCO, Samsung Pay, L.PAY, SSG Pay, Apple Pay, gift certificates, card
 * issuer or bank shortcuts, a bare "간편결제" without a provider, new codes) is unsupported:
 * checkout refuses it in the browser instead of guessing a category.
 */
type WidgetMethodCategory =
  | { kind: 'CARD' }
  | { kind: 'OVERSEAS_CARD' }
  | { kind: 'TRANSFER' }
  | { kind: 'VIRTUAL_ACCOUNT' }
  | { kind: 'MOBILE_PHONE' }
  | { kind: 'SIMPLE_PAY'; provider: 'TOSS_PAY' | 'NAVER_PAY' | 'KAKAOPAY' }
  | { kind: 'FOREIGN_EASY_PAY'; provider: 'ALIPAY_PLUS' | 'TRUEMONEY' | 'PAYPAL' };

/**
 * Card issuer shortcut codes of the SDK type (SHINHAN, HYUNDAI, KOOKMIN, BC, IBK_BC, ...)
 * are deliberately left out. Most of them are also Toss bank institution codes (SHINHAN,
 * WOORI, KOOKMIN, HANA, NONGHYEOP, CITI, ...), so a code alone cannot tell a card from an
 * account transfer. The server compares the approved method with the method fixed on the
 * checkout (findApprovedMethodPolicyMismatch -> checkout_method_mismatch), so guessing CARD
 * for a transfer would charge the buyer and then cancel it in compensation. Refusing before
 * the handoff is safer. Operating premise: the DEFAULT variant keeps card issuer and bank
 * shortcuts off in the Toss console (open-audit runbook 1.3).
 */
const WIDGET_METHOD_CATEGORY_BY_CODE = new Map<string, WidgetMethodCategory>([
  ['CARD', { kind: 'CARD' }],
  ['카드', { kind: 'CARD' }],
  // International card brands are only shown by the overseas (uspay) payment UI.
  ...['VISA', 'MASTER', 'JCB', 'UNIONPAY', 'AMEX', 'DISCOVER', 'DINERS']
    .map((code): [string, WidgetMethodCategory] => [code, { kind: 'OVERSEAS_CARD' }]),
  ['TRANSFER', { kind: 'TRANSFER' }],
  ['계좌이체', { kind: 'TRANSFER' }],
  ['VIRTUAL_ACCOUNT', { kind: 'VIRTUAL_ACCOUNT' }],
  ['가상계좌', { kind: 'VIRTUAL_ACCOUNT' }],
  ['MOBILE_PHONE', { kind: 'MOBILE_PHONE' }],
  ['휴대폰', { kind: 'MOBILE_PHONE' }],
  ['TOSSPAY', { kind: 'SIMPLE_PAY', provider: 'TOSS_PAY' }],
  ['토스페이', { kind: 'SIMPLE_PAY', provider: 'TOSS_PAY' }],
  ['NAVERPAY', { kind: 'SIMPLE_PAY', provider: 'NAVER_PAY' }],
  ['네이버페이', { kind: 'SIMPLE_PAY', provider: 'NAVER_PAY' }],
  ['KAKAOPAY', { kind: 'SIMPLE_PAY', provider: 'KAKAOPAY' }],
  ['카카오페이', { kind: 'SIMPLE_PAY', provider: 'KAKAOPAY' }],
  ['ALIPAY', { kind: 'FOREIGN_EASY_PAY', provider: 'ALIPAY_PLUS' }],
  ['ALIPAY_PLUS', { kind: 'FOREIGN_EASY_PAY', provider: 'ALIPAY_PLUS' }],
  ['TRUEMONEY', { kind: 'FOREIGN_EASY_PAY', provider: 'TRUEMONEY' }],
  ['PAYPAL', { kind: 'FOREIGN_EASY_PAY', provider: 'PAYPAL' }],
  ['페이팔', { kind: 'FOREIGN_EASY_PAY', provider: 'PAYPAL' }],
]);

/**
 * Placeholder method of an unsupported selection. No supported selection produces a
 * provider-less SIMPLE_PAY, so it never compares equal to a payable selection, and the
 * selection is refused before prepare and before Provider Handoff anyway.
 */
const UNSUPPORTED_SELECTION_PAYMENT_METHOD: PaymentMethod = {
  method: 'SIMPLE_PAY',
  provider: 'CARD',
  currency: 'KRW',
};


type PaymentMethodWidget = Awaited<ReturnType<TossPaymentsWidgets['renderPaymentMethods']>>;
type AgreementWidget = Awaited<ReturnType<TossPaymentsWidgets['renderAgreement']>>;
type SelectedWidgetPaymentMethod = Awaited<ReturnType<PaymentMethodWidget['getSelectedPaymentMethod']>>;

interface PaymentWidgetState {
  variantKey: string;
  widgets: TossPaymentsWidgets;
}

interface TossPaymentWidgetProps {
  orderId: string;
  orderName: string;
  amount: number;
  performanceId: string;
  customerKey: string;
  customerName: string;
  customerEmail: string;
  customerMobilePhone?: string;
  customerCountry?: string;
  selectedSeats: FloorAwareSeatSelection[];
  initialPaymentMethod?: PaymentMethod;
  onReady: () => void;
  onPaymentMethodChange?: (selection: PaymentMethodSelection) => void;
  onWidgetAgreementChange?: (agreed: boolean) => void;
  onPaymentDeadlineChange?: (paymentDeadlineAt: string) => void;
  allowVirtualAccount?: boolean;
  /**
   * The widget could not load (missing client key, SDK or render failure): the message
   * it shows in place of the payment methods and terms, or null once a load starts again
   * or succeeds. Checkout uses it for the pay button instead of asking for terms the
   * buyer cannot see.
   */
  onLoadError?: (message: string | null) => void;
}

export interface TossPaymentWidgetRef {
  requestPayment: (prepareResult?: PrepareReservationResponse) => Promise<void>;
}

export interface PaymentMethodSelection {
  code: string;
  paymentMethod: PaymentMethod;
  requiresOverseasDisclaimer: boolean;
  requestFlow: 'widget';
  /**
   * The widget method has no checkout category (see WIDGET_METHOD_CATEGORY_BY_CODE).
   * Checkout never sends it to the server; `paymentMethod` is only a placeholder.
   */
  unsupported?: true;
}

/**
 * Whether checkout may send this widget selection to the server: a supported category that
 * checkout can complete. Virtual account and phone payments are classified exactly and
 * refused here under every performance policy (audit #70).
 */
export function isPayableWidgetSelection(selection: PaymentMethodSelection): boolean {
  return selection.unsupported !== true
    && isCheckoutConfigurablePaymentMethod(selection.paymentMethod);
}

function isSameWidgetSelection(a: PaymentMethodSelection, b: PaymentMethodSelection): boolean {
  return (a.unsupported === true) === (b.unsupported === true)
    && isSameCheckoutPaymentMethod(a.paymentMethod, b.paymentMethod);
}

/** Finish fallible iframe work while the buyer can still retry the prepared order. */
async function prepareAlipayAmount(
  widgets: TossPaymentsWidgets,
  methodWidget: PaymentMethodWidget,
  quote: ProviderChargeQuote,
  mismatchMessage: string,
) {
  const amount = { currency: quote.currency, value: quote.amountMinor / 100 };
  // Older cached widget scripts have no amount readback.
  if (typeof methodWidget.getSelectedPaymentInfo !== 'function') {
    await widgets.setAmount(amount);
    return methodWidget.getSelectedPaymentMethod();
  }
  let info = await methodWidget.getSelectedPaymentInfo();
  const matchesQuote = (actual: typeof info.amount) => actual.currency === amount.currency && actual.value === amount.value;
  if (!matchesQuote(info.amount)) {
    await widgets.setAmount(amount);
    info = await methodWidget.getSelectedPaymentInfo();
    if (!matchesQuote(info.amount)) throw new Error(mismatchMessage);
  }
  return info;
}

export interface TossPaymentBranchResponse {
  orderId: string;
  method: PaymentMethod['method'];
  provider: PaymentMethod['provider'];
  currency: string;
  successUrl: string;
  failUrl: string;
  pendingUrl?: string;
  asyncStatus: 'sync' | 'pending_webhook';
  useInternationalCardOnly: boolean;
  providerChargeQuote?: ProviderChargeQuote;
  checkoutEnabled?: boolean;
  disabledReason?: string;
  paymentDeadlineAt?: string;
}

interface WidgetPaymentRequestPayload {
  orderId: string;
  orderName: string;
  successUrl: string;
  failUrl: string;
  windowTarget: 'self';
  pendingUrl?: string;
  customerEmail?: string;
  customerName?: string;
  customerMobilePhone?: string;
  card?: {
    useInternationalCardOnly?: boolean;
  };
  foreignEasyPay?: {
    country: string;
    products: Array<{
      name: string;
      quantity: number;
      unitAmount: number;
      currency: string;
      description: string;
    }>;
  };
}

function sanitizePhoneNumber(phone: string | undefined): string | undefined {
  if (!phone) {
    return undefined;
  }

  const normalized = phone.replace(/\D/g, '');
  if (PLACEHOLDER_PHONE_NUMBERS.has(normalized)) {
    return undefined;
  }
  return normalized.length > 0 ? normalized : undefined;
}

function createOverseasConsent(): PaymentMethod['overseasPaymentConsent'] {
  return {
    required: true,
    agreed: false,
    agreementVersion: OVERSEAS_PAYMENT_CONSENT_VERSION,
    agreedAt: null,
  };
}


export function resolvePaymentWidgetVariantKey(): string {
  return resolvePaymentWidgetVariantKeys()[0] ?? 'DEFAULT';
}

export function resolvePaymentWidgetVariantKeys(): string[] {
  const rawVariantKeys = process.env.NEXT_PUBLIC_TOSS_PAYMENT_WIDGET_VARIANT_KEY ?? 'DEFAULT';
  const variantKeys = rawVariantKeys
    .split(',')
    .map((variantKey) => variantKey.trim())
    .filter((variantKey) => (
      variantKey.length > 0
      && variantKey.toLowerCase() !== 'alipay'
    ));

  return variantKeys.length > 0 ? [...new Set(variantKeys)] : ['DEFAULT'];
}

export function resolvePaymentWidgetRenderVariantKey(variantKey: string): string {
  const trimmedVariantKey = variantKey.trim();
  return trimmedVariantKey.length > 0 ? trimmedVariantKey : 'DEFAULT';
}

export function resolvePaymentWidgetClientKey(variantKey: string): string | undefined {
  if (isUsPayPaymentWidgetVariant(variantKey)) {
    return process.env.NEXT_PUBLIC_TOSS_FOREIGN_EASY_PAY_CLIENT_KEY
      || process.env.NEXT_PUBLIC_TOSS_FOREIGN_PAYMENT_WIDGET_CLIENT_KEY;
  }
  return process.env.NEXT_PUBLIC_TOSS_CLIENT_KEY;
}

export function isUsPayPaymentWidgetVariant(variantKey: string): boolean {
  return variantKey.toLowerCase() === USPAY_VARIANT_KEY;
}

export function isForeignPaymentWidgetVariant(variantKey: string): boolean {
  return isUsPayPaymentWidgetVariant(variantKey);
}

export function resolvePaymentWidgetVariantLabel(variantKey: string): string {
  return resolvePaymentWidgetVariantLabelForLocale(variantKey, 'ko');
}

export function resolvePaymentWidgetVariantLabelForLocale(
  variantKey: string,
  locale: string | undefined,
): string {
  const copy = getVisibleCopy(locale).bookingExtra.widget;
  if (isForeignPaymentWidgetVariant(variantKey)) {
    return copy.overseasTab;
  }
  return copy.domesticTab;
}

export function resolvePaymentWidgetRenderAmount({
  amount,
  variantKey,
}: {
  amount: number;
  variantKey: string;
}): { currency: 'KRW' | 'USD'; value: number } {
  if (isUsPayPaymentWidgetVariant(variantKey)) {
    return {
      currency: 'USD',
      value: Math.max(0.01, Math.round(amount * PAYPAL_WIDGET_USD_ESTIMATE_RATE * 100) / 100),
    };
  }

  return {
    currency: 'KRW',
    value: amount,
  };
}

/** English codes are matched case-insensitively; Korean labels have no case. */
function normalizePaymentMethodCode(code: string): string {
  return code.trim().toUpperCase();
}

function usesProviderChargeQuote(provider: PaymentProvider): boolean {
  return PROVIDER_CHARGE_QUOTE_PROVIDERS.has(provider);
}

function usesProviderChargeQuoteForPaymentMethod(paymentMethod: PaymentMethod): boolean {
  return usesProviderChargeQuote(paymentMethod.provider)
    || (
      paymentMethod.method === 'CARD'
      && paymentMethod.provider === 'CARD'
      && paymentMethod.overseasPaymentConsent?.required === true
    );
}

export function resolveProviderChargeDisabledMessage(
  provider: PaymentProvider,
  disabledReason?: string,
  locale?: string,
): string {
  const copy = getVisibleCopy(locale).bookingExtra.widget;
  if (provider === 'ALIPAY_PLUS') {
    return copy.alipayDisabled;
  }
  if (provider === 'PAYPAL') {
    return copy.paypalDisabled;
  }
  if (provider === 'CARD') {
    return copy.overseasCardDisabled;
  }
  return disabledReason ?? copy.foreignPaymentDisabled;
}

export function resolvePaymentMethodSelection(
  code: string,
  variantKey = 'DEFAULT',
): PaymentMethodSelection {
  const normalizedCode = normalizePaymentMethodCode(code);
  const isOverseasWidget = isForeignPaymentWidgetVariant(variantKey);
  const category = normalizedCode === 'OVERSEAS_CARD' && isOverseasWidget
    ? { kind: 'OVERSEAS_CARD' as const }
    : WIDGET_METHOD_CATEGORY_BY_CODE.get(normalizedCode);
  const domestic = (paymentMethod: PaymentMethod): PaymentMethodSelection => ({
    code,
    requestFlow: 'widget',
    requiresOverseasDisclaimer: false,
    paymentMethod,
  });
  const overseas = (paymentMethod: PaymentMethod): PaymentMethodSelection => ({
    code,
    requestFlow: 'widget',
    requiresOverseasDisclaimer: true,
    paymentMethod: { ...paymentMethod, overseasPaymentConsent: createOverseasConsent() },
  });

  switch (category?.kind) {
    case 'CARD':
      // The overseas payment UI charges every card in USD under the overseas card contract.
      return isOverseasWidget
        ? overseas({ method: 'CARD', provider: 'CARD', currency: 'USD' })
        : domestic({ method: 'CARD', provider: 'CARD', currency: 'KRW' });
    case 'OVERSEAS_CARD':
      return overseas({ method: 'CARD', provider: 'CARD', currency: 'USD' });
    case 'TRANSFER':
      return domestic({ method: 'TRANSFER', provider: 'CARD', currency: 'KRW' });
    case 'VIRTUAL_ACCOUNT':
      return domestic({ method: 'VIRTUAL_ACCOUNT', provider: 'CARD', currency: 'KRW' });
    case 'MOBILE_PHONE':
      return domestic({ method: 'MOBILE_PHONE', provider: 'CARD', currency: 'KRW' });
    case 'SIMPLE_PAY':
      return domestic({ method: 'SIMPLE_PAY', provider: category.provider, currency: 'KRW' });
    case 'FOREIGN_EASY_PAY':
      return overseas({
        method: 'FOREIGN_EASY_PAY',
        provider: category.provider,
        currency: 'USD',
        ...(category.provider === 'PAYPAL' ? {} : { pendingUrlRequired: true }),
      });
    default:
      return { ...domestic(UNSUPPORTED_SELECTION_PAYMENT_METHOD), unsupported: true };
  }
}

export function resolvePaymentRequestAmount({
  amount,
  currency,
  providerChargeQuote,
}: {
  amount: number;
  currency: string;
  providerChargeQuote?: ProviderChargeQuote;
}): { currency: string; value: number } {
  if (providerChargeQuote) {
    return {
      currency: providerChargeQuote.currency,
      value: providerChargeQuote.amountMinor / 100,
    };
  }

  return {
    currency,
    value: amount,
  };
}

function appendProviderChargeReturnParams({
  successUrl,
  provider,
  providerChargeQuote,
}: {
  successUrl: string;
  provider: 'PAYPAL' | 'OVERSEAS_CARD';
  providerChargeQuote: ProviderChargeQuote;
}): string {
  const url = new URL(successUrl);
  url.searchParams.set('provider', provider);
  url.searchParams.set('providerChargeAmount', providerChargeQuote.amountDecimal);
  return url.toString();
}

function appendPaymentDeadlineReturnParam(
  returnUrl: string,
  paymentDeadlineAt: string,
): string {
  const url = new URL(returnUrl);
  url.searchParams.set('paymentDeadlineAt', paymentDeadlineAt);
  return url.toString();
}

/** The HTTP status of an API error, or null when no response arrived. */
function getHttpStatus(error: unknown): number | null {
  const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof statusCode === 'number' ? statusCode : null;
}

/**
 * Best effort: the server accepts only a fresh, merchant-confirmed handoff with no
 * payment, a free confirm lease and no confirm attempt. Any refusal leaves the order
 * in status review.
 */
async function releaseTossPaymentHandoff(
  orderId: string,
  clientExit?: 'handoff_reply_unknown' | 'before_sdk_request' | 'sdk_dismissed' | 'sdk_rejected',
  sdkErrorCode?: WalletSdkErrorCode,
): Promise<void> {
  try {
    await apiClient.post('/api/v1/payments/branch/release', { orderId, ...(clientExit && { clientExit }), ...(sdkErrorCode && { sdkErrorCode }) }, {
      showErrorToast: false,
    });
  } catch {
    // Recovery lookup decides what the buyer sees next.
  }
}

function resolveInitialPaymentMethodSelection(_variantKey: string): PaymentMethodSelection {
  return resolvePaymentMethodSelection('CARD', _variantKey);
}

function formatWidgetTemplate(template: string, values: object) {
  const record = values as Record<string, unknown>;
  return template.replace(/\{(\w+)\}/g, (_, key: string) =>
    String(record[key] ?? ''),
  );
}

function buildProviderChargeProducts({
  selectedSeats,
  providerChargeQuote,
  locale,
}: {
  selectedSeats: FloorAwareSeatSelection[];
  providerChargeQuote: ProviderChargeQuote;
  locale: string;
}): NonNullable<WidgetPaymentRequestPayload['foreignEasyPay']>['products'] {
  const totalKrw = selectedSeats.reduce((sum, seat) => sum + seat.price, 0)
    + selectedSeats.length * TICKET_SERVICE_FEE_KRW;
  let allocatedMinor = 0;
  const seatTemplate = getVisibleCopy(locale).reservation.detail.seatLabel;
  const ticketProducts = selectedSeats.map((seat) => {
    const unitAmountMinor = Math.floor((providerChargeQuote.amountMinor * seat.price) / totalKrw);
    allocatedMinor += unitAmountMinor;
    const seatLabel = formatWidgetTemplate(seatTemplate, seat);

    return {
      name: seatLabel,
      quantity: 1,
      unitAmount: unitAmountMinor / 100,
      currency: providerChargeQuote.currency,
      description: seat.floorLabel ? `${seat.floorLabel} ${seatLabel}` : seatLabel,
    };
  });

  return [
    ...ticketProducts,
    {
      name: 'Service fee / rounding adjustment',
      quantity: 1,
      unitAmount: (providerChargeQuote.amountMinor - allocatedMinor) / 100,
      currency: providerChargeQuote.currency,
      description: 'Service fee / rounding adjustment',
    },
  ];
}

export function buildWidgetPaymentRequest({
  branch,
  amount,
  customerEmail,
  customerName,
  customerMobilePhone,
  customerCountry,
  orderName,
  locale,
  selectedSeats = [],
}: {
  branch: TossPaymentBranchResponse;
  amount: number;
  customerEmail: string;
  customerName: string;
  customerMobilePhone?: string;
  customerCountry?: string;
  orderName: string;
  locale: string;
  selectedSeats?: FloorAwareSeatSelection[];
}): WidgetPaymentRequestPayload {
  const successUrl = branch.providerChargeQuote && branch.provider === 'PAYPAL'
    ? appendProviderChargeReturnParams({
        successUrl: branch.successUrl,
        provider: 'PAYPAL',
        providerChargeQuote: branch.providerChargeQuote,
      })
    : branch.providerChargeQuote
      && branch.method === 'CARD'
      && branch.provider === 'CARD'
      && branch.useInternationalCardOnly
        ? appendProviderChargeReturnParams({
            successUrl: branch.successUrl,
            provider: 'OVERSEAS_CARD',
            providerChargeQuote: branch.providerChargeQuote,
          })
        : branch.successUrl;
  const baseRequest: WidgetPaymentRequestPayload = {
    orderId: branch.orderId,
    orderName,
    successUrl,
    failUrl: branch.failUrl,
    windowTarget: 'self',
    customerEmail,
    customerName,
    customerMobilePhone: sanitizePhoneNumber(customerMobilePhone),
  };

  if (branch.pendingUrl) {
    baseRequest.pendingUrl = branch.pendingUrl;
  }

  if (branch.method === 'FOREIGN_EASY_PAY') {
    if (!isCountryCode(customerCountry)) {
      throw new Error(getCheckoutCopy(resolveVisibleCopyLocale(locale)).countryRequired);
    }
    const products = branch.providerChargeQuote && selectedSeats.length === 0
      ? [{ name: orderName, description: orderName, quantity: 1, unitAmount: Number(branch.providerChargeQuote.amountDecimal), currency: branch.providerChargeQuote.currency }]
      : branch.providerChargeQuote
      ? buildProviderChargeProducts({
          selectedSeats,
          providerChargeQuote: branch.providerChargeQuote,
          locale,
        })
      : [
          {
            name: orderName,
            quantity: 1,
            unitAmount: amount,
            currency: branch.currency,
            description: orderName,
          },
        ];

    return {
      ...baseRequest,
      foreignEasyPay: {
        country: customerCountry,
        products,
      },
    };
  }

  return baseRequest;
}

export const TossPaymentWidget = forwardRef<TossPaymentWidgetRef, TossPaymentWidgetProps>(
  function TossPaymentWidget(
    {
      orderId,
      orderName,
      amount,
      performanceId,
      customerKey,
      customerName,
      customerEmail,
      customerMobilePhone,
      customerCountry,
      selectedSeats,
      initialPaymentMethod,
      onReady,
      onPaymentMethodChange,
      onWidgetAgreementChange,
      onPaymentDeadlineChange,
      allowVirtualAccount = false,
      onLoadError,
    },
    ref,
  ) {
    const locale = resolveVisibleCopyLocale(useLocale());
    const widgetCopy = getVisibleCopy(locale).bookingExtra.widget;
    const confirmCopy = getVisibleCopy(locale).bookingExtra.confirm;
    const checkoutCopy = getCheckoutCopy(locale);
    const paymentWidgetVariantKeys = resolvePaymentWidgetVariantKeys();
    const [paymentWidgetVariantKey, setPaymentWidgetVariantKey] = useState(
      () => initialPaymentMethod && isForeignCheckout(initialPaymentMethod)
        ? paymentWidgetVariantKeys.find(isForeignPaymentWidgetVariant) ?? USPAY_VARIANT_KEY
        : paymentWidgetVariantKeys[0] ?? 'DEFAULT',
    );
    const [widgetState, setWidgetState] = useState<PaymentWidgetState | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const [error, setErrorState] = useState<string | null>(null);
    // Read through a ref so a new callback identity never restarts the widget load.
    const onLoadErrorRef = useRef(onLoadError);
    useEffect(() => {
      onLoadErrorRef.current = onLoadError;
    }, [onLoadError]);
    /** The shown load error and the one reported to checkout always change together. */
    const setError = useCallback((message: string | null) => {
      setErrorState(message);
      onLoadErrorRef.current?.(message);
    }, []);
    // An unmounted widget shows no error any more.
    useEffect(() => () => onLoadErrorRef.current?.(null), []);
    const paymentWidgetClientKey = resolvePaymentWidgetClientKey(paymentWidgetVariantKey);
    const widgets = widgetState?.variantKey === paymentWidgetVariantKey
      ? widgetState.widgets
      : null;
    const selectedPaymentMethodRef = useRef<PaymentMethodSelection>(
      resolveInitialPaymentMethodSelection(paymentWidgetVariantKey),
    );
    const paymentWidgetInstanceRef = useRef<PaymentMethodWidget | null>(null);
    const agreementWidgetInstanceRef = useRef<AgreementWidget | null>(null);
    /** Last reported required-terms state; null until the agreement widget reports. */
    const agreementAgreedRef = useRef<boolean | null>(null);
    const widgetDestroyPromiseRef = useRef<Promise<void> | null>(null);
    const shouldRenderPaymentWidgets = true;

    const destroyWidgetInstance = useCallback(async (
      instance: PaymentMethodWidget | AgreementWidget | null | undefined,
    ) => {
      try {
        await instance?.destroy();
      } catch {
        // Toss widgets can already be torn down during rapid variant switches.
      }
    }, []);

    const updateSelectedPaymentMethod = useCallback((selection: SelectedWidgetPaymentMethod) => {
      const normalized = resolvePaymentMethodSelection(selection.code, paymentWidgetVariantKey);
      selectedPaymentMethodRef.current = normalized;
      onPaymentMethodChange?.(normalized);
    }, [onPaymentMethodChange, paymentWidgetVariantKey]);

    const updateWidgetAgreement = useCallback((status: WidgetAgreementStatus) => {
      agreementAgreedRef.current = status.agreedRequiredTerms;
      onWidgetAgreementChange?.(status.agreedRequiredTerms);
    }, [onWidgetAgreementChange]);

    const destroyRenderedWidgets = useCallback(async () => {
      if (widgetDestroyPromiseRef.current) {
        await widgetDestroyPromiseRef.current;
      }

      const previousPaymentWidget = paymentWidgetInstanceRef.current;
      const previousAgreementWidget = agreementWidgetInstanceRef.current;
      paymentWidgetInstanceRef.current = null;
      agreementWidgetInstanceRef.current = null;

      const destroyPromise = Promise.all([
        destroyWidgetInstance(previousPaymentWidget),
        destroyWidgetInstance(previousAgreementWidget),
      ]).then(() => undefined);

      widgetDestroyPromiseRef.current = destroyPromise;
      await destroyPromise;
      if (widgetDestroyPromiseRef.current === destroyPromise) {
        widgetDestroyPromiseRef.current = null;
      }
    }, [destroyWidgetInstance]);

    const changePaymentWidgetVariant = useCallback((variantKey: string) => {
      agreementAgreedRef.current = null;
      setWidgetState(null);
      setPaymentWidgetVariantKey(variantKey);
      const normalized = resolveInitialPaymentMethodSelection(variantKey);
      onWidgetAgreementChange?.(false);
      selectedPaymentMethodRef.current = normalized;
      onPaymentMethodChange?.(normalized);
    }, [onPaymentMethodChange, onWidgetAgreementChange]);

    useImperativeHandle(ref, () => ({
      requestPayment: async (prepareResult) => {
        const origin = window.location.origin;
        const localizedBookingPath = getLocalizedPathname(
          `/booking/${performanceId}`,
          locale,
        );
        const completeUrl = `${origin}${localizedBookingPath}/complete`;
        const confirmUrl = `${origin}${localizedBookingPath}/confirm`;
        if (!widgets) {
          throw new Error(widgetCopy.widgetNotReady);
        }
        if (isLoading) {
          throw new Error(widgetCopy.widgetLoading);
        }
        const paymentMethodWidget = paymentWidgetInstanceRef.current;
        if (!paymentMethodWidget) {
          throw new Error(widgetCopy.widgetNotReady);
        }

        // Every check the browser can make runs before the server records Provider
        // Handoff. A missed or late iframe selection event must not reach the server.
        const liveSelection = resolvePaymentMethodSelection(
          (await paymentMethodWidget.getSelectedPaymentMethod()).code,
          paymentWidgetVariantKey,
        );
        const liveSelectionChanged = !isSameWidgetSelection(
          liveSelection,
          selectedPaymentMethodRef.current,
        );
        if (liveSelectionChanged || !isPayableWidgetSelection(liveSelection)) {
          selectedPaymentMethodRef.current = liveSelection;
          onPaymentMethodChange?.(liveSelection);
          // A virtual account, phone bill or unsupported widget method never reaches
          // the server, whatever the selection event said earlier (audit #70).
          throw new Error(isPayableWidgetSelection(liveSelection)
            ? checkoutCopy.methodChanged
            : checkoutCopy.methodNotAllowed);
        }
        const selection = selectedPaymentMethodRef.current;

        if (prepareResult && (prepareResult.orderId !== orderId
          || !isSameCheckoutPaymentMethod(prepareResult.paymentMethod, selection.paymentMethod))) {
          throw new Error(checkoutCopy.methodChanged);
        }
        if (selection.paymentMethod.method === 'FOREIGN_EASY_PAY'
          && !isCountryCode(customerCountry)) {
          throw new Error(checkoutCopy.countryRequired);
        }

        const requiresProviderChargeQuote = usesProviderChargeQuoteForPaymentMethod(
          selection.paymentMethod,
        );
        const providerChargeQuote = requiresProviderChargeQuote
          ? prepareResult?.providerChargeQuote
          : undefined;
        if (
          requiresProviderChargeQuote
          && (prepareResult?.checkoutEnabled !== true || !providerChargeQuote)
        ) {
          throw new Error(resolveProviderChargeDisabledMessage(
            selection.paymentMethod.provider,
            prepareResult?.disabledReason,
            locale,
          ));
        }

        const pendingUrl = selection.paymentMethod.pendingUrlRequired
          ? `${completeUrl}?pending=true&orderId=${encodeURIComponent(orderId)}&provider=${selection.paymentMethod.provider}`
          : undefined;

        const failUrl = new URL(confirmUrl);
        failUrl.searchParams.set('error', 'true');
        failUrl.searchParams.set('resumeOrderId', orderId);
        const branchPaymentMethod = prepareResult?.paymentMethod ?? selection.paymentMethod;
        const alipayQuote = selection.paymentMethod.provider === 'ALIPAY_PLUS' ? providerChargeQuote : undefined;
        if (alipayQuote) {
          const readyMethod = await prepareAlipayAmount(widgets, paymentMethodWidget, alipayQuote, checkoutCopy.walletAmountChanged);
          const current = resolvePaymentMethodSelection(readyMethod.code, paymentWidgetVariantKey);
          if (!isSameWidgetSelection(selection, current)) {
            updateSelectedPaymentMethod(readyMethod);
            throw new Error(checkoutCopy.methodChanged);
          }
          if (paymentMethodWidget !== paymentWidgetInstanceRef.current
            || !isSameWidgetSelection(selection, selectedPaymentMethodRef.current)) throw new Error(checkoutCopy.methodChanged);
        }
        if (agreementAgreedRef.current === false) throw new Error(confirmCopy.agreePaymentTerms);
        let branch: TossPaymentBranchResponse;
        try {
          branch = await apiClient.post<TossPaymentBranchResponse>('/api/v1/payments/branch', {
            orderId,
            paymentMethod: branchPaymentMethod,
            successUrl: completeUrl,
            failUrl: failUrl.toString(),
            pendingUrl,
          }, {
            showErrorToast: false,
          });
        } catch (error) {
          // A lost response or a gateway/server error (502/503/504 under open load) may
          // hide a committed handoff; the server re-checks every release condition. A 4xx
          // rejection committed nothing and may describe another tab's handoff.
          const statusCode = getHttpStatus(error);
          if (statusCode === null || statusCode >= 500) {
            await releaseTossPaymentHandoff(orderId, pendingUrl ? 'handoff_reply_unknown' : undefined);
          }
          throw error;
        }

        // From here the server holds Provider Handoff. If this document fails before the
        // provider checkout opens (for example NEED_CARD_PAYMENT_DETAIL), no provider
        // payment or webhook will ever exist, so hand the order back before reporting.
        let calledSdk = false;
        try {
          if (branch.paymentDeadlineAt) {
            onPaymentDeadlineChange?.(branch.paymentDeadlineAt);
          }
          const branchForRequest = branch.paymentDeadlineAt
            ? {
                ...branch,
                failUrl: appendPaymentDeadlineReturnParam(
                  branch.failUrl,
                  branch.paymentDeadlineAt,
                ),
              }
            : branch;

          if (
            requiresProviderChargeQuote
            && (branchForRequest.checkoutEnabled !== true || !branchForRequest.providerChargeQuote)
          ) {
            throw new Error(resolveProviderChargeDisabledMessage(
              selection.paymentMethod.provider,
              branchForRequest.disabledReason,
              locale,
            ));
          }

          if (alipayQuote && (branchForRequest.orderId !== orderId || branchForRequest.provider !== 'ALIPAY_PLUS'
            || branchForRequest.method !== 'FOREIGN_EASY_PAY' || branchForRequest.currency !== alipayQuote.currency
            || branchForRequest.providerChargeQuote?.amountMinor !== alipayQuote.amountMinor
            || branchForRequest.providerChargeQuote.currency !== alipayQuote.currency)) {
            throw new Error(checkoutCopy.walletAmountChanged);
          }
          if (!alipayQuote && branchForRequest.providerChargeQuote) {
            await widgets.setAmount(resolvePaymentRequestAmount({
              amount,
              currency: branchForRequest.currency,
              providerChargeQuote: branchForRequest.providerChargeQuote,
            }));
          }

          const requestPayload = buildWidgetPaymentRequest({
            branch: branchForRequest,
            amount,
            customerEmail,
            customerName,
            customerMobilePhone,
            customerCountry,
            orderName,
            locale,
            selectedSeats,
          });

          // The buyer can change an iframe selection while the branch request is in flight.
          // Never send its amount/return contract to a different provider selection.
          if (paymentMethodWidget !== paymentWidgetInstanceRef.current
            || !isSameWidgetSelection(selection, selectedPaymentMethodRef.current)) {
            throw new Error(checkoutCopy.methodChanged);
          }
          calledSdk = true;
          await widgets.requestPayment(
            requestPayload as Parameters<TossPaymentsWidgets['requestPayment']>[0],
          );
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code;
          const exit = !calledSdk ? 'before_sdk_request'
            : isPaymentCheckoutDismissal(code) ? 'sdk_dismissed' : 'sdk_rejected';
          await releaseTossPaymentHandoff(orderId, pendingUrl ? exit : undefined,
            pendingUrl && calledSdk ? getWalletSdkErrorCode(code) : undefined);
          throw error;
        }
      },
    }), [
      widgets,
      performanceId,
      orderId,
      amount,
      customerEmail,
      customerName,
      customerMobilePhone,
      customerCountry,
      orderName,
      locale,
      isLoading,
      selectedSeats,
      onPaymentDeadlineChange,
      onPaymentMethodChange,
      paymentWidgetVariantKey,
      updateSelectedPaymentMethod,
      widgetCopy,
      confirmCopy,
      checkoutCopy,
    ]);

    useEffect(() => {
      let mounted = true;
      async function init() {
        try {
          setWidgetState(null);
          await destroyRenderedWidgets();
          if (!mounted) return;
          setIsLoading(true);
          setError(null);
          agreementAgreedRef.current = null;
          onWidgetAgreementChange?.(false);

          if (!paymentWidgetClientKey) {
            setError(widgetCopy.setupIncomplete);
            setIsLoading(false);
            return;
          }

          const tossPayments = await loadTossPayments(paymentWidgetClientKey);
          const w = tossPayments.widgets({ customerKey });
          if (!mounted) {
            return;
          }
          setWidgetState({ widgets: w, variantKey: paymentWidgetVariantKey });
        } catch (err) {
          console.error(widgetCopy.sdkInitLog, err);
          if (!mounted) {
            return;
          }
          setError(widgetCopy.systemLoadFailed);
          setIsLoading(false);
        }
      }

      init();
      return () => {
        mounted = false;
      };
    }, [
      customerKey,
      onPaymentMethodChange,
      onReady,
      onWidgetAgreementChange,
      paymentWidgetClientKey,
      paymentWidgetVariantKey,
      shouldRenderPaymentWidgets,
      destroyRenderedWidgets,
      setError,
      widgetCopy,
    ]);

    useEffect(() => {
      if (!shouldRenderPaymentWidgets) return;
      if (!widgets) return;
      const activeWidgets = widgets;

      let mounted = true;
      let paymentWidgetInstance: PaymentMethodWidget | null = null;
      let agreementWidgetInstance: AgreementWidget | null = null;

      async function render() {
        try {
          setIsLoading(true);
          setError(null);

          const renderAmount = resolvePaymentWidgetRenderAmount({
            amount,
            variantKey: paymentWidgetVariantKey,
          });
          await activeWidgets.setAmount(renderAmount);
          // A superseded effect must not clear the current SDK iframe after
          // its asynchronous amount/destroy operation eventually resolves.
          if (!mounted) return;

          await destroyRenderedWidgets();
          if (!mounted) return;
          document.getElementById('payment-method')?.replaceChildren();
          document.getElementById('agreement')?.replaceChildren();

          const paymentMethodWidget = await activeWidgets.renderPaymentMethods({
            selector: '#payment-method',
            variantKey: allowVirtualAccount && paymentWidgetVariantKey === 'DEFAULT' && process.env.NEXT_PUBLIC_TOSS_VIRTUAL_ACCOUNT_VARIANT_KEY
              ? process.env.NEXT_PUBLIC_TOSS_VIRTUAL_ACCOUNT_VARIANT_KEY : resolvePaymentWidgetRenderVariantKey(paymentWidgetVariantKey),
          });
          if (!mounted) {
            await destroyWidgetInstance(paymentMethodWidget);
            return;
          }
          paymentWidgetInstance = paymentMethodWidget;
          paymentWidgetInstanceRef.current = paymentMethodWidget;
          const agreementWidget = await activeWidgets.renderAgreement({
            selector: '#agreement',
            variantKey: 'AGREEMENT',
          });
          if (!mounted) {
            await destroyWidgetInstance(agreementWidget);
            return;
          }
          agreementWidgetInstance = agreementWidget;
          agreementWidgetInstanceRef.current = agreementWidget;
          paymentMethodWidget.on('paymentMethodSelect', updateSelectedPaymentMethod);
          agreementWidget.on('agreementStatusChange', updateWidgetAgreement);
          const selectedPaymentMethod = await paymentMethodWidget.getSelectedPaymentMethod();

          if (!mounted) {
            return;
          }

          updateSelectedPaymentMethod(selectedPaymentMethod);

          setIsLoading(false);
          onReady();
        } catch (err) {
          console.error(widgetCopy.widgetRenderLog, err);
          if (!mounted) {
            return;
          }
          setError(widgetCopy.widgetLoadFailed);
          setIsLoading(false);
        }
      }

      render();

      return () => {
        mounted = false;
        if (paymentWidgetInstanceRef.current === paymentWidgetInstance) {
          paymentWidgetInstanceRef.current = null;
        }
        if (agreementWidgetInstanceRef.current === agreementWidgetInstance) {
          agreementWidgetInstanceRef.current = null;
        }
        const destroyPromise = Promise.all([
          destroyWidgetInstance(paymentWidgetInstance),
          destroyWidgetInstance(agreementWidgetInstance),
        ]).then(() => undefined);
        widgetDestroyPromiseRef.current = destroyPromise;
        void destroyPromise.finally(() => {
          if (widgetDestroyPromiseRef.current === destroyPromise) {
            widgetDestroyPromiseRef.current = null;
          }
        });
      };
    }, [
      widgets,
      allowVirtualAccount,
      amount,
      onReady,
      updateSelectedPaymentMethod,
      updateWidgetAgreement,
      paymentWidgetVariantKey,
      shouldRenderPaymentWidgets,
      destroyRenderedWidgets,
      destroyWidgetInstance,
      setError,
      widgetCopy,
    ]);

    if (error) {
      return (
        <div className="flex min-h-[200px] items-center justify-center rounded-lg border border-red-200 bg-red-50 p-4">
          <p className="text-sm text-red-600">{error}</p>
        </div>
      );
    }

    return (
      <div className="space-y-4">
        {paymentWidgetVariantKeys.length > 1 && (
          <div
            role="tablist"
            aria-label={widgetCopy.paymentUiAria}
            className="grid gap-2 rounded-lg bg-gray-100 p-1"
            style={{
              gridTemplateColumns: `repeat(${paymentWidgetVariantKeys.length}, minmax(0, 1fr))`,
            }}
          >
            {paymentWidgetVariantKeys.map((variantKey) => {
              const selected = paymentWidgetVariantKey === variantKey;
              return (
                <button
                  key={variantKey}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`h-10 rounded-md px-3 text-sm font-semibold transition ${
                    selected
                      ? 'bg-background text-primary ring-1 ring-primary/30'
                      : 'text-gray-600 hover:text-gray-950'
                  }`}
                  onClick={() => changePaymentWidgetVariant(variantKey)}
                >
                  {resolvePaymentWidgetVariantLabelForLocale(variantKey, locale)}
                </button>
              );
            })}
          </div>
        )}
        {shouldRenderPaymentWidgets && isLoading && (
          <div className="flex min-h-[200px] items-center justify-center">
            <Loader2 className="h-8 w-8 animate-spin text-gray-400" />
          </div>
        )}
        {shouldRenderPaymentWidgets && (
          <div
            id="payment-method"
            aria-label={widgetCopy.paymentMethodAria}
            className={isLoading ? 'hidden' : ''}
          />
        )}
        {shouldRenderPaymentWidgets && (
          <div
            id="agreement"
            className={isLoading ? 'hidden' : ''}
          />
        )}
      </div>
    );
  },
);

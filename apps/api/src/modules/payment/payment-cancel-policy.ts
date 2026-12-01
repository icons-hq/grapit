import { categorizeTossMethodLabel } from './payment-method-policy.js';
import type { TossPaymentCancelOptions, TossPaymentResponse } from './toss-payments.client.js';

type PaymentCancelSecretScope =
  NonNullable<TossPaymentCancelOptions['secretKeyScope']>;

export interface PaymentCancelPaymentSnapshot {
  id?: string;
  paymentKey: string;
  method: string;
  provider: string;
  currency: string;
  amount: number;
  /** Completed cancellations only, in the original KRW ledger and provider minor units. */
  refundedAmount?: number;
  providerRefundedAmountMinor?: number;
  providerMetadata?: unknown;
  providerChargeCurrency?: string | null;
  providerChargeAmountMinor?: number | null;
}

export interface PaymentCancelTicketItemSnapshot {
  id: string;
  refundableAmount: number;
}

export interface PaymentCancelRequest {
  paymentKey: string;
  reason: string;
  options: TossPaymentCancelOptions;
}

export function describePaymentCancellation(payment: PaymentCancelPaymentSnapshot, command: PaymentCancelRequest) {
  const currency = payment.providerChargeCurrency === 'USD' ? 'USD' as const : 'KRW' as const;
  if (requiresProviderCurrencyPartialCancel(payment) && !canBuildProviderCurrencyPartialCancel(payment)) {
    throw new Error('Provider-currency cancellation requires provider charge data');
  }
  const originalAmountMinor = payment.providerChargeAmountMinor ?? payment.amount;
  const balanceBeforeMinor = originalAmountMinor - (payment.providerRefundedAmountMinor ?? 0);
  const amountMinor = command.options.cancelAmount === undefined ? balanceBeforeMinor
    : Math.round(command.options.cancelAmount * (currency === 'USD' ? 100 : 1));
  return { currency, amountMinor, amountDecimal: (amountMinor / (currency === 'USD' ? 100 : 1)).toFixed(currency === 'USD' ? 2 : 0),
    originalAmountMinor, balanceBeforeMinor };
}

export function withCompletedRefunds(payment: PaymentCancelPaymentSnapshot, items: Array<{
  status: string;
  refundableAmount: number;
  cancellationFee: number;
  price: number;
  addonAmount: number;
  cancellationCommand?: { amountMinor: number } | null;
}>): PaymentCancelPaymentSnapshot {
  const completed = items.filter((item) => item.status === 'cancelled');
  const foreign = requiresProviderCurrencyPartialCancel(payment);
  if (foreign && completed.some((item) => !item.cancellationCommand && !(
    item.refundableAmount === 0 && item.cancellationFee > 0 && item.cancellationFee === item.price + item.addonAmount
  ))) {
    throw new Error('Previous foreign refunds require ledger reconciliation');
  }
  return { ...payment,
    refundedAmount: completed.reduce((total, item) => total + item.refundableAmount, 0),
    providerRefundedAmountMinor: completed.reduce((total, item) => total + (item.cancellationCommand?.amountMinor ?? item.refundableAmount), 0),
  };
}

export function readStoredPaymentCancelRequest(metadata: unknown): PaymentCancelRequest | null {
  if (!isRecord(metadata) || !isRecord(metadata.cancelRequest)) return null;
  const value = metadata.cancelRequest;
  if (typeof value.paymentKey !== 'string' || typeof value.reason !== 'string' || !isRecord(value.options)) return null;
  if (typeof value.options.idempotencyKey !== 'string') return null;
  return value as unknown as PaymentCancelRequest;
}

/** Older commands ended the customer text with our attempt UUID. Some processors replace
 * non-ASCII characters. Only trust the intact suffix generated from the frozen idempotency key. */
export function legacyCancelAttemptSuffix(command: Pick<PaymentCancelRequest, 'reason' | 'options'>): string | undefined {
  const id = command.options.idempotencyKey?.split(':').at(-1);
  if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) return;
  const suffix = ` [${id}]`;
  return command.reason.endsWith(suffix) ? suffix : undefined;
}

export interface StoredCancelReceipt {
  expectedTransactionKey?: string;
  expectedCancelReason?: string;
  expectedAttemptSuffix?: string;
  expectedCancelAmount?: number;
  ledger?: { paymentKey: string; currency: string; total: number; remaining: number };
}

export function readStoredPaymentCancelReceipt(metadata: unknown): StoredCancelReceipt {
  const command = readStoredPaymentCancelRequest(metadata);
  if (!command || !isRecord(metadata)) return {};
  const amount = metadata.providerRefund;
  const scale = isRecord(amount) && amount.currency === 'USD' ? 100 : 1;
  const receipt: StoredCancelReceipt = {
    expectedTransactionKey: typeof metadata.providerTransactionKey === 'string' ? metadata.providerTransactionKey : undefined,
    expectedCancelReason: command.reason,
    expectedAttemptSuffix: legacyCancelAttemptSuffix(command),
    expectedCancelAmount: isRecord(amount) && typeof amount.amountMinor === 'number'
      ? amount.amountMinor / scale : command.options.cancelAmount,
  };
  if (isRecord(amount) && (amount.currency === 'USD' || amount.currency === 'KRW')
    && typeof amount.originalAmountMinor === 'number' && typeof amount.balanceBeforeMinor === 'number'
    && typeof amount.amountMinor === 'number') {
    receipt.ledger = { paymentKey: command.paymentKey, currency: amount.currency,
      total: amount.originalAmountMinor / scale, remaining: (amount.balanceBeforeMinor - amount.amountMinor) / scale };
  }
  return receipt;
}

/** A frozen amount is the evidence required before sending or restoring a cancellation. */
export function hasUnchangedCancellationBalance(response: TossPaymentResponse, snapshot: unknown): boolean {
  if (!isRecord(snapshot) || !['KRW', 'USD'].includes(String(snapshot.currency))
    || !Number.isSafeInteger(snapshot.originalAmountMinor) || !Number.isSafeInteger(snapshot.balanceBeforeMinor)) return false;
  const scale = snapshot.currency === 'USD' ? 100 : 1;
  return (response.currency === undefined || response.currency === snapshot.currency)
    && Math.round(response.totalAmount * scale) === snapshot.originalAmountMinor
    && Math.round((response.balanceAmount ?? -1) * scale) === snapshot.balanceBeforeMinor;
}

/** A new attempt after a definitive rejection may only touch the still-intact original deposit. */
export function isUntouchedEscrowDeposit(current: TossPaymentResponse, payment: {
  paymentKey: string; tossOrderId: string; amount: number;
}, mid: string, snapshot: unknown): boolean {
  return Boolean(mid && current.mId === mid && current.paymentKey === payment.paymentKey && current.orderId === payment.tossOrderId
    && current.currency === 'KRW' && current.status === 'DONE' && categorizeTossMethodLabel(current.method) === 'VIRTUAL_ACCOUNT'
    && current.useEscrow === true && current.escrowKey && current.isPartialCancelable === true
    && current.totalAmount === payment.amount && current.balanceAmount === payment.amount && !current.cancels?.length
    && current.virtualAccount?.refundStatus === 'NONE' && hasUnchangedCancellationBalance(current, snapshot));
}

/** Toss reports false for overseas cards even when it can accept a partial cancel. */
export function canSubmitPolicyPartialRefund(payment: TossPaymentResponse, command: PaymentCancelRequest, snapshot: unknown): boolean {
  if (payment.isPartialCancelable === true) return true;
  const { options } = command;
  return payment.isPartialCancelable === false
    && options.secretKeyScope === 'overseas-card' && options.currency === 'USD' && payment.currency === 'USD'
    && payment.paymentKey === command.paymentKey && Boolean(options.idempotencyKey)
    && (payment.status === 'DONE' || payment.status === 'PARTIAL_CANCELED')
    && !payment.useEscrow && !options.sealedRefundAccount
    && !payment.cancels?.some((cancel) => cancel.cancelStatus === 'IN_PROGRESS')
    && !hasProviderCancelForCommand(payment, command)
    && isRecord(snapshot) && typeof options.cancelAmount === 'number' && options.cancelAmount > 0
    && snapshot.amountMinor === Math.round(options.cancelAmount * 100)
    && hasUnchangedCancellationBalance(payment, snapshot);
}

/**
 * The provider still holds more than the local ledger expects (for example a seat that was cancelled only in
 * Grabit and refunded out of band). Our cancellation can only lower the balance, so this proves the frozen
 * command was not applied. A lower provider balance is never treated this way: it may hide an unknown refund.
 */
export function isProviderBalanceAboveSnapshot(response: TossPaymentResponse, snapshot: unknown): boolean {
  if (!isRecord(snapshot) || !['KRW', 'USD'].includes(String(snapshot.currency))
    || !Number.isSafeInteger(snapshot.originalAmountMinor) || !Number.isSafeInteger(snapshot.balanceBeforeMinor)
    || typeof response.balanceAmount !== 'number' || !Number.isFinite(response.balanceAmount)) return false;
  const scale = snapshot.currency === 'USD' ? 100 : 1;
  return (response.currency === undefined || response.currency === snapshot.currency)
    && Math.round(response.totalAmount * scale) === snapshot.originalAmountMinor
    && Math.round(response.balanceAmount * scale) > (snapshot.balanceBeforeMinor as number);
}

/** Any provider cancel row (done or in progress) that belongs to this exact frozen command. */
export function hasProviderCancelForCommand(response: TossPaymentResponse, command: PaymentCancelRequest): boolean {
  const cancelRequestId = command.options.cancelRequestId;
  const suffix = legacyCancelAttemptSuffix(command);
  return response.cancels?.some((cancel) => cancel.cancelReason === command.reason
    || (suffix !== undefined && cancel.cancelReason?.endsWith(suffix))
    || (Boolean(cancelRequestId) && cancel.cancelRequestId === cancelRequestId)) ?? false;
}

/**
 * Amount evidence for a cancellation whose refundable amount is zero (for example a 0 KRW tier seat after the
 * booking day). No provider cancel is sent, so the whole captured balance stays with the original payment.
 */
export function describeLocalOnlyCancellation(payment: PaymentCancelPaymentSnapshot) {
  const currency = payment.providerChargeCurrency === 'USD' ? 'USD' as const : 'KRW' as const;
  const originalAmountMinor = currency === 'USD' && typeof payment.providerChargeAmountMinor === 'number'
    ? payment.providerChargeAmountMinor
    : payment.amount;
  const balanceBeforeMinor = originalAmountMinor - (payment.providerRefundedAmountMinor ?? 0);
  return { currency, amountMinor: 0, amountDecimal: currency === 'USD' ? '0.00' : '0', originalAmountMinor, balanceBeforeMinor };
}

interface BuildFullPaymentCancelRequestInput {
  payment: PaymentCancelPaymentSnapshot;
  reason: string;
  idempotencyKey?: string;
  cancelRequestIdSeed?: string;
}

interface BuildFullReservationPaymentCancelRequestInput
  extends BuildFullPaymentCancelRequestInput {
  cancellationQuote: {
    refundableAmount: number;
    originalPaymentAmount: number;
  };
}

interface BuildTicketItemPaymentCancelRequestInput {
  payment: PaymentCancelPaymentSnapshot;
  ticketItem: PaymentCancelTicketItemSnapshot;
  activeTicketItems: PaymentCancelTicketItemSnapshot[];
  reason: string;
}

const FOREIGN_EASY_PAY_PROVIDERS = new Set([
  'ALIPAY',
  'ALIPAY_PLUS',
  'TRUEMONEY',
]);
const SAFE_CANCEL_REQUEST_ID_MAX_LENGTH = 64;

export function resolvePaymentCancelSecretScope(
  payment: PaymentCancelPaymentSnapshot,
): PaymentCancelSecretScope {
  if (usesForeignEasyPaySecret(payment)) {
    return 'foreign-easy-pay';
  }

  if (isOverseasCardPayment(payment)) {
    return 'overseas-card';
  }

  return 'default';
}

function virtualAccountRefundOptions(payment: PaymentCancelPaymentSnapshot): Pick<TossPaymentCancelOptions, 'sealedRefundAccount'> {
  if (payment.method !== 'VIRTUAL_ACCOUNT' || !isRecord(payment.providerMetadata)) return {};
  const sealed = payment.providerMetadata.sealedRefundAccount;
  return typeof sealed === 'string' ? { sealedRefundAccount: sealed } : {};
}

export function buildFullPaymentCancelRequest(
  input: BuildFullPaymentCancelRequestInput,
): PaymentCancelRequest {
  const options: TossPaymentCancelOptions = {
    ...virtualAccountRefundOptions(input.payment),
    secretKeyScope: resolvePaymentCancelSecretScope(input.payment),
  };

  if (input.idempotencyKey !== undefined) {
    options.idempotencyKey = input.idempotencyKey;
  }

  if (requiresCancelRequestId(input.payment)) {
    options.cancelRequestId = buildPaymentCancelRequestId(
      selectFullCancelRequestIdSeed(input),
    );
  }

  return {
    paymentKey: input.payment.paymentKey,
    reason: input.reason,
    options,
  };
}

export function buildFullReservationPaymentCancelRequest(
  input: BuildFullReservationPaymentCancelRequestInput,
): PaymentCancelRequest {
  assertRefundFitsBalance(input.payment, input.cancellationQuote.refundableAmount);
  if (input.cancellationQuote.refundableAmount + (input.payment.refundedAmount ?? 0) === input.payment.amount) {
    return buildFullPaymentCancelRequest(input);
  }

  const options: TossPaymentCancelOptions = {
    ...virtualAccountRefundOptions(input.payment),
    secretKeyScope: resolvePaymentCancelSecretScope(input.payment),
  };

  if (input.idempotencyKey !== undefined) {
    options.idempotencyKey = input.idempotencyKey;
  }
  const providerCurrencyCancel = buildProviderCurrencyCancelAmount(input.payment, {
    id: input.cancelRequestIdSeed ?? input.payment.id ?? input.payment.paymentKey,
    refundableAmount: input.cancellationQuote.refundableAmount,
  });

  if (providerCurrencyCancel) {
    options.cancelAmount = providerCurrencyCancel.cancelAmount;
    options.currency = providerCurrencyCancel.currency;
  } else {
    options.cancelAmount = input.cancellationQuote.refundableAmount;
  }

  if (requiresCancelRequestId(input.payment)) {
    options.cancelRequestId = buildPaymentCancelRequestId(
      selectFullCancelRequestIdSeed(input),
    );
  }

  return {
    paymentKey: input.payment.paymentKey,
    reason: input.reason,
    options,
  };
}

export function canBuildFullReservationPaymentCancelRequest(
  input: BuildFullReservationPaymentCancelRequestInput,
): boolean {
  try {
    buildFullReservationPaymentCancelRequest(input);
    return true;
  } catch {
    return false;
  }
}

export function buildTicketItemPaymentCancelRequest(
  input: BuildTicketItemPaymentCancelRequestInput,
): PaymentCancelRequest {
  assertRefundFitsBalance(input.payment, input.ticketItem.refundableAmount);
  const idempotencyKey = `ticket-item-cancel:${input.ticketItem.id}`;

  if (
    isLastActiveTicketItem(input.ticketItem, input.activeTicketItems)
    && input.ticketItem.refundableAmount + (input.payment.refundedAmount ?? 0) === input.payment.amount
  ) {
    return buildFullPaymentCancelRequest({
      payment: input.payment,
      reason: input.reason,
      idempotencyKey,
      cancelRequestIdSeed: input.ticketItem.id,
    });
  }

  const options: TossPaymentCancelOptions = {
    ...virtualAccountRefundOptions(input.payment),
    idempotencyKey,
    secretKeyScope: resolvePaymentCancelSecretScope(input.payment),
  };
  const providerCurrencyCancel = buildProviderCurrencyCancelAmount(
    input.payment,
    input.ticketItem,
  );

  if (providerCurrencyCancel) {
    options.cancelAmount = providerCurrencyCancel.cancelAmount;
    options.currency = providerCurrencyCancel.currency;
  } else {
    options.cancelAmount = input.ticketItem.refundableAmount;
  }

  if (requiresCancelRequestId(input.payment)) {
    options.cancelRequestId = buildPaymentCancelRequestId(input.ticketItem.id);
  }

  return {
    paymentKey: input.payment.paymentKey,
    reason: input.reason,
    options,
  };
}

function usesForeignEasyPaySecret(payment: PaymentCancelPaymentSnapshot): boolean {
  return FOREIGN_EASY_PAY_PROVIDERS.has(payment.provider.toUpperCase());
}

function requiresCancelRequestId(payment: PaymentCancelPaymentSnapshot): boolean {
  return FOREIGN_EASY_PAY_PROVIDERS.has(payment.provider.toUpperCase());
}

function requiresProviderCurrencyPartialCancel(
  payment: PaymentCancelPaymentSnapshot,
): boolean {
  const provider = payment.provider.toUpperCase();

  return provider === 'PAYPAL' || FOREIGN_EASY_PAY_PROVIDERS.has(provider)
    || isOverseasCardPayment(payment) || payment.currency.toUpperCase() !== 'KRW';
}

function canBuildProviderCurrencyPartialCancel(
  payment: PaymentCancelPaymentSnapshot,
): boolean {
  if (!requiresProviderCurrencyPartialCancel(payment)) {
    return true;
  }

  const providerChargeCurrency = payment.providerChargeCurrency?.trim().toUpperCase();

  return Boolean(
    providerChargeCurrency
    && providerChargeCurrency === 'USD'
    && Number.isSafeInteger(payment.providerChargeAmountMinor)
    && (payment.providerChargeAmountMinor ?? 0) > 0,
  );
}

function isOverseasCardPayment(payment: PaymentCancelPaymentSnapshot): boolean {
  if (!isRecord(payment.providerMetadata)) {
    return false;
  }

  const { requestedProvider, secretKeyScope } = payment.providerMetadata;

  return (
    (typeof secretKeyScope === 'string'
      && secretKeyScope.toLowerCase() === 'overseas-card')
    || (typeof requestedProvider === 'string'
      && requestedProvider.toUpperCase() === 'OVERSEAS_CARD')
  );
}

function buildPaymentCancelRequestId(seed: string): string {
  const safeSeed = seed
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');

  if (!safeSeed) {
    throw new Error('cancelRequestId seed must contain a safe character');
  }

  return `cancel_${safeSeed}`.slice(0, SAFE_CANCEL_REQUEST_ID_MAX_LENGTH);
}

function selectFullCancelRequestIdSeed(
  input: BuildFullPaymentCancelRequestInput,
): string {
  const seed = [
    input.cancelRequestIdSeed,
    input.payment.id,
    input.idempotencyKey,
  ].find((value) => typeof value === 'string' && value.trim().length > 0);

  if (!seed) {
    throw new Error(
      'cancelRequestId seed is required for async foreign payment cancellation',
    );
  }

  return seed;
}

function isLastActiveTicketItem(
  ticketItem: PaymentCancelTicketItemSnapshot,
  activeTicketItems: PaymentCancelTicketItemSnapshot[],
): boolean {
  return activeTicketItems.length === 1 && activeTicketItems[0]?.id === ticketItem.id;
}

function buildProviderCurrencyCancelAmount(
  payment: PaymentCancelPaymentSnapshot,
  ticketItem: PaymentCancelTicketItemSnapshot,
): { cancelAmount: number; currency: string } | null {
  const providerChargeCurrency = payment.providerChargeCurrency?.trim().toUpperCase();

  if (
    !providerChargeCurrency
    || providerChargeCurrency === 'KRW'
    || typeof payment.providerChargeAmountMinor !== 'number'
  ) {
    if (!canBuildProviderCurrencyPartialCancel(payment)) {
      throw new Error(
        'Provider-currency partial cancellation requires provider charge data',
      );
    }

    return null;
  }

  assertPositiveInteger('payment.amount', payment.amount);
  assertPositiveInteger(
    'providerChargeAmountMinor',
    payment.providerChargeAmountMinor,
  );
  assertPositiveInteger('ticketItem.refundableAmount', ticketItem.refundableAmount);
  if (providerChargeCurrency !== 'USD') {
    throw new Error('Unsupported provider charge currency');
  }
  const alreadyRefundedMinor = payment.providerRefundedAmountMinor ?? 0;
  if (!Number.isSafeInteger(alreadyRefundedMinor) || alreadyRefundedMinor < 0
    || alreadyRefundedMinor > payment.providerChargeAmountMinor) {
    throw new Error('Invalid provider refund balance');
  }

  const cumulativeRefund = (payment.refundedAmount ?? 0) + ticketItem.refundableAmount;
  const denominator = BigInt(payment.amount);
  const cumulativeMinor = Number((
    BigInt(payment.providerChargeAmountMinor) * BigInt(cumulativeRefund) * 2n + denominator
  ) / (denominator * 2n));
  const allocatedMinor = cumulativeMinor - alreadyRefundedMinor;

  if (allocatedMinor <= 0 || allocatedMinor > payment.providerChargeAmountMinor - alreadyRefundedMinor) {
    throw new Error(
      'Provider-currency partial cancellation amount must be greater than zero',
    );
  }

  return {
    cancelAmount: allocatedMinor / 100,
    currency: providerChargeCurrency,
  };
}

function assertPositiveInteger(label: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
}

function assertRefundFitsBalance(payment: PaymentCancelPaymentSnapshot, amount: number): void {
  assertPositiveInteger('payment.amount', payment.amount);
  assertPositiveInteger('refund amount', amount);
  const refunded = payment.refundedAmount ?? 0;
  if (!Number.isSafeInteger(refunded) || refunded < 0 || amount > payment.amount - refunded) {
    throw new Error('Refund exceeds the remaining payment balance');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

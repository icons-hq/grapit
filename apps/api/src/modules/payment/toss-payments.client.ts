import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { issueVirtualAccountMetadata, openRefundAccount, sameRefundHolder, virtualAccountRefundConfigured, VIRTUAL_ACCOUNT_MID, type RefundAccount } from './virtual-account.js';

/**
 * Upper bounds for Toss calls so a stalled provider cannot hold a confirm
 * request (and its confirm lease and seat locks) until the platform timeout.
 * A timed-out call has an unknown provider outcome; callers must reconcile it.
 */
export const TOSS_CONFIRM_TIMEOUT_MS = 30_000;
export const TOSS_CANCEL_TIMEOUT_MS = 60_000;
export const TOSS_QUERY_TIMEOUT_MS = 15_000;
/** Only the final digital delivery POST shares a lock with refund preparation. */
const TOSS_ESCROW_SUBMIT_TIMEOUT_MS = 2_000;

/**
 * Confirm failures whose provider outcome is unknown: the approval may or may
 * not have happened, so the payment must be looked up before deciding.
 */
export const TOSS_CONFIRM_OUTCOME_UNKNOWN_CODES = new Set([
  'PROVIDER_TIMEOUT',
  'NETWORK_ERROR',
  'INVALID_PROVIDER_RESPONSE',
  'ALREADY_PROCESSED_PAYMENT',
  'IDEMPOTENT_REQUEST_PROCESSING',
]);

const tossPaymentResponseSchema = z.object({
  paymentKey: z.string().min(1),
  orderId: z.string().min(1),
  status: z.string().min(1),
  totalAmount: z.number().finite(),
  currency: z.string().optional(),
  method: z.string().nullable().optional(),
  // The Payment API answers an object; a string (webhook-style payload) is
  // normalized to the same shape. An unexpected shape never fails the parse:
  // the payment method policy then treats the easy pay provider as unknown.
  easyPay: z.preprocess(
    (value) => typeof value === 'string' ? { provider: value } : value,
    z.object({ provider: z.string().nullable().optional() }).passthrough().nullable().optional(),
  ).catch(undefined),
  approvedAt: z.string().nullable().optional(),
}).passthrough();

const tossEscrowSchema = z.object({
  id: z.string().min(1), mid: z.string().min(1), targetId: z.string().min(1), targetType: z.literal('PAYMENT'),
  status: z.enum(['IN_PROGRESS', 'CANCEL_REQUESTED', 'CONFIRMED', 'CANCELED']),
  products: z.array(z.object({ id: z.string().min(1) })),
  deliveryIds: z.array(z.string().min(1).max(64)),
});

const tossDeliverySchema = z.object({
  id: z.string().min(1).max(64), targetId: z.string().min(1), targetType: z.literal('ESCROW_PRODUCT'),
  deliveryMethod: z.literal('DIRECT'), status: z.literal('COMPLETED'),
});

/**
 * Returns the payment when the body has the minimal Toss payment shape
 * (paymentKey, orderId, status, totalAmount), otherwise null. A malformed
 * body proves nothing about the payment.
 */
export function parseTossPaymentResponse(data: unknown): TossPaymentResponse | null {
  const parsed = tossPaymentResponseSchema.safeParse(data);
  return parsed.success ? parsed.data as TossPaymentResponse : null;
}

export interface TossPaymentResponse {
  mId?: string;
  secret?: string | null;
  paymentKey: string;
  orderId: string;
  method?: string | null;
  /** `Payment.easyPay`; `provider` is the 간편결제사 code (e.g. `토스페이`, `TOSSPAY`). */
  easyPay?: { provider?: string | null } | null;
  isPartialCancelable?: boolean;
  useEscrow?: boolean;
  escrowKey?: string | null;
  totalAmount: number;
  currency?: string;
  balanceAmount?: number;
  lastTransactionKey?: string | null;
  status: string;
  approvedAt?: string | null;
  card?: { settlementStatus?: string | null; acquireStatus?: string | null } | null;
  transfer?: { settlementStatus?: string | null } | null;
  virtualAccount?: {
    customerName?: string | null; depositorName?: string | null;
    refundStatus?: string | null;
    settlementStatus?: string | null;
    bankCode?: string; accountNumber?: string; dueDate?: string;
    expired?: boolean; refundReceiveAccount?: { bankCode: string; accountNumber: string; holderName: string } | null;
  } | null;
  cancels?: Array<{
    cancelAmount: number;
    cancelReason: string;
    canceledAt: string;
    cancelStatus?: string;
    transactionKey?: string;
    cancelRequestId?: string | null;
  }>;
}

export interface TossPaymentRequestOptions {
  idempotencyKey?: string;
  /** A bounded background job may shorten a provider request's timeout. */
  timeoutMs?: number;
  secretKeyScope?: 'default' | 'overseas-card' | 'foreign-easy-pay';
}

/** Only the initial confirm is allowed to pass refund details to encrypted storage.
 * Lookup/cancel snapshots are also used in refund ledgers and diagnostics. */
function minimizeVirtualAccountSnapshot(payment: TossPaymentResponse): TossPaymentResponse {
  if (!payment?.virtualAccount) return payment;
  const { bankCode, dueDate, settlementStatus, expired, refundStatus } = payment.virtualAccount;
  return { paymentKey: payment.paymentKey, orderId: payment.orderId, method: payment.method,
    mId: payment.mId, currency: payment.currency, totalAmount: payment.totalAmount, balanceAmount: payment.balanceAmount,
    status: payment.status, lastTransactionKey: payment.lastTransactionKey, approvedAt: payment.approvedAt, isPartialCancelable: payment.isPartialCancelable,
    useEscrow: payment.useEscrow, escrowKey: payment.escrowKey,
    cancels: payment.cancels, virtualAccount: { bankCode, dueDate, settlementStatus, expired, refundStatus } };
}

export interface TossSettlementQueryOptions extends TossPaymentRequestOptions {
  startDate: string;
  endDate: string;
  dateType: 'soldDate' | 'paidOutDate';
}

export interface TossSettlementRow {
  paymentKey: string;
  transactionKey?: string;
  currency?: string;
  amount: number;
  fee: number;
  supplyAmount: number;
  vat: number;
  payOutAmount: number;
  soldDate: string;
  paidOutDate: string;
  method?: string | null;
}

const TOSS_SETTLEMENT_PAGE_SIZE = 5_000;

export const TOSS_TRANSACTION_PAGE_SIZE = 5_000;
/** Toss documents transaction lookup as taking up to 60 seconds. */
export const TOSS_TRANSACTION_LOOKUP_TIMEOUT_MS = 65_000;

export type TossSecretKeyScope = NonNullable<TossPaymentRequestOptions['secretKeyScope']>;

export interface TossTransactionQueryOptions extends TossPaymentRequestOptions {
  startDate: string;
  endDate: string;
  startingAfter?: string;
  limit?: number;
  /** A caller with its own time budget may shorten it; defaults to the documented maximum. */
  timeoutMs?: number;
}

export interface TossTransactionRow {
  transactionKey: string;
  paymentKey?: string;
  orderId?: string;
  status?: string;
  transactionAt?: string;
  method?: string | null;
  currency?: string;
  amount?: number;
}

export interface TossPaymentCancelOptions extends TossPaymentRequestOptions {
  sealedRefundAccount?: string;
  cancelAmount?: number;
  currency?: string;
  cancelRequestId?: string;
}

export class TossPaymentError extends Error {
  public readonly code: string;
  /** HTTP status returned by Toss; undefined when no response was received. */
  public readonly httpStatus?: number;

  constructor(code: string, message: string, httpStatus?: number) {
    super(message);
    this.name = 'TossPaymentError';
    this.code = code;
    if (httpStatus !== undefined) {
      this.httpStatus = httpStatus;
    }
  }
}

/**
 * True when a confirm call failed without proving that Toss did not approve
 * the payment (no response, timeout, malformed body, 5xx, or a duplicate
 * confirm). False only for provider rejections that prove non-approval.
 */
export function isTossConfirmOutcomeUnknown(error: unknown): boolean {
  if (!(error instanceof TossPaymentError)) {
    return true;
  }
  if (TOSS_CONFIRM_OUTCOME_UNKNOWN_CODES.has(error.code)) {
    return true;
  }
  return typeof error.httpStatus === 'number' && error.httpStatus >= 500;
}

@Injectable()
export class TossPaymentsClient {
  private readonly secretKey: string;
  private readonly escrowSecretKey: string;
  private readonly overseasCardSecretKey: string;
  private readonly foreignEasyPaySecretKey: string;
  private readonly foreignEasyPayLookupSecretKey: string;
  private readonly baseUrl = 'https://api.tosspayments.com/v1';

  constructor(private readonly configService: ConfigService) {
    this.secretKey = this.configService.get<string>('TOSS_SECRET_KEY', '');
    this.escrowSecretKey = (this.configService.get<string>('TOSS_ESCROW_SECRET_KEY') ?? '').trim();
    this.overseasCardSecretKey =
      this.configService.get<string>('TOSS_OVERSEAS_CARD_SECRET_KEY', '');
    this.foreignEasyPaySecretKey =
      this.configService.get<string>('TOSS_FOREIGN_EASY_PAY_SECRET_KEY', '');
    this.foreignEasyPayLookupSecretKey = (this.configService.get<string>('TOSS_FOREIGN_EASY_PAY_LOOKUP_SECRET_KEY') ?? '').trim();
  }

  get virtualAccountMid(): string {
    return this.secretKey.startsWith('test_') ? 't' + VIRTUAL_ACCOUNT_MID : VIRTUAL_ACCOUNT_MID;
  }

  virtualAccountReady(): boolean {
    return virtualAccountRefundConfigured(this.configService.get<string>('TOSS_VIRTUAL_ACCOUNT_REFUND_KEY', ''));
  }

  virtualAccountMetadata(payment: TossPaymentResponse) {
    return issueVirtualAccountMetadata(payment, this.configService.get<string>('TOSS_VIRTUAL_ACCOUNT_REFUND_KEY', ''), this.virtualAccountMid);
  }

  getOverseasCardAvailability(): { enabled: boolean; disabledReason?: string } {
    if (this.isWidgetSecretKey(this.overseasCardSecretKey)) {
      return { enabled: true };
    }

    if (this.overseasCardSecretKey.trim().length > 0) {
      return {
        enabled: false,
        disabledReason: 'OVERSEAS_CARD_WIDGET_SECRET_KEY_INVALID',
      };
    }

    return {
      enabled: false,
      disabledReason: 'OVERSEAS_CARD_SECRET_KEY_MISSING',
    };
  }

  private getSecretKey(scope: TossPaymentRequestOptions['secretKeyScope']): string {
    if (scope === 'overseas-card') {
      if (!this.overseasCardSecretKey) {
        throw new TossPaymentError(
          'MISSING_OVERSEAS_CARD_SECRET_KEY',
          'TOSS_OVERSEAS_CARD_SECRET_KEY is required for overseas card payments',
        );
      }
      if (!this.isWidgetSecretKey(this.overseasCardSecretKey)) {
        throw new TossPaymentError(
          'INVALID_OVERSEAS_CARD_SECRET_KEY',
          'TOSS_OVERSEAS_CARD_SECRET_KEY must be a Toss payment widget secret key',
        );
      }
      return this.overseasCardSecretKey;
    }
    if (scope === 'foreign-easy-pay') {
      if (!this.foreignEasyPaySecretKey) {
        throw new TossPaymentError(
          'MISSING_FOREIGN_EASY_PAY_SECRET_KEY',
          'TOSS_FOREIGN_EASY_PAY_SECRET_KEY is required for foreign easy pay payments',
        );
      }
      return this.foreignEasyPaySecretKey;
    }

    return this.secretKey;
  }

  private getAuthHeader(scope?: TossPaymentRequestOptions['secretKeyScope']): string {
    return `Basic ${Buffer.from(this.getSecretKey(scope) + ':').toString('base64')}`;
  }

  private isWidgetSecretKey(value: string): boolean {
    return /^(test|live)_gsk_/.test(value.trim());
  }

  private buildHeaders(
    options: TossPaymentRequestOptions = {},
  ): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: this.getAuthHeader(options.secretKeyScope),
      'Content-Type': 'application/json',
    };

    if (options.idempotencyKey) {
      headers['Idempotency-Key'] = options.idempotencyKey;
    }

    return headers;
  }

  private toPaymentError(
    data: unknown,
    fallbackMessage: string,
    httpStatus?: number,
  ): TossPaymentError {
    const errorBody = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
    return new TossPaymentError(
      typeof errorBody.code === 'string' ? errorBody.code : 'UNKNOWN_ERROR',
      this.redactSensitiveMessage(
        typeof errorBody.message === 'string'
          ? errorBody.message
          : fallbackMessage,
      ),
      typeof httpStatus === 'number' ? httpStatus : undefined,
    );
  }

  private isTimeoutError(error: unknown): boolean {
    const name = (error as { name?: unknown } | null)?.name;
    return name === 'TimeoutError' || name === 'AbortError';
  }

  private redactSensitiveMessage(message: string): string {
    let redacted = message;

    if (this.secretKey) {
      redacted = redacted.replace(
        new RegExp(this.escapeRegExp(this.secretKey), 'g'),
        '[redacted toss secret]',
      );
    }
    if (this.overseasCardSecretKey) {
      redacted = redacted.replace(
        new RegExp(this.escapeRegExp(this.overseasCardSecretKey), 'g'),
        '[redacted toss secret]',
      );
    }
    if (this.foreignEasyPaySecretKey) {
      redacted = redacted.replace(
        new RegExp(this.escapeRegExp(this.foreignEasyPaySecretKey), 'g'),
        '[redacted toss secret]',
      );
    }

    return redacted
      .replace(/\b(?:test|live)_sk_[A-Za-z0-9_-]+/g, '[redacted toss secret]')
      .replace(/\bpay_[A-Za-z0-9_-]+/g, '[redacted paymentKey]');
  }

  private escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  async confirmPayment(params: {
    paymentKey: string;
    orderId: string;
    amount: number;
    idempotencyKey?: string;
    secretKeyScope?: TossPaymentRequestOptions['secretKeyScope'];
  }): Promise<TossPaymentResponse> {
    // Built before the request so key configuration errors stay definitive
    // (nothing was sent to Toss).
    const headers = this.buildHeaders({
      idempotencyKey: params.idempotencyKey,
      secretKeyScope: params.secretKeyScope,
    });

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/payments/confirm`, {
        method: 'POST',
        signal: AbortSignal.timeout(TOSS_CONFIRM_TIMEOUT_MS),
        headers,
        body: JSON.stringify({
          paymentKey: params.paymentKey,
          orderId: params.orderId,
          amount: params.amount,
        }),
      });
    } catch (error) {
      throw this.isTimeoutError(error)
        ? new TossPaymentError('PROVIDER_TIMEOUT', '결제 승인 응답 시간이 초과되었습니다')
        : new TossPaymentError('NETWORK_ERROR', '결제 승인 요청 중 통신 오류가 발생했습니다');
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch (error) {
      throw this.isTimeoutError(error)
        ? new TossPaymentError('PROVIDER_TIMEOUT', '결제 승인 응답 시간이 초과되었습니다', response.status)
        : new TossPaymentError(
            'INVALID_PROVIDER_RESPONSE',
            '결제 승인 응답을 확인할 수 없습니다',
            response.status,
          );
    }

    if (!response.ok) {
      throw this.toPaymentError(data, '결제 승인에 실패했습니다', response.status);
    }

    const parsed = tossPaymentResponseSchema.safeParse(data);
    if (!parsed.success) {
      throw new TossPaymentError(
        'INVALID_PROVIDER_RESPONSE',
        '결제 승인 응답 형식을 확인할 수 없습니다',
        response.status,
      );
    }

    return parsed.data as TossPaymentResponse;
  }

  async cancelPayment(
    paymentKey: string,
    reason: string,
    options: TossPaymentCancelOptions = {},
  ): Promise<TossPaymentResponse> {
    const body: {
      cancelReason: string;
      refundReceiveAccount?: RefundAccount;
      cancelAmount?: number;
      currency?: string;
      cancelRequestId?: string;
    } = {
      cancelReason: reason,
    };

    if (options.cancelAmount !== undefined) {
      body.cancelAmount = options.cancelAmount;
    }
    if (options.sealedRefundAccount) {
      body.refundReceiveAccount = openRefundAccount(options.sealedRefundAccount, paymentKey,
        this.configService.get<string>('TOSS_VIRTUAL_ACCOUNT_REFUND_KEY', ''));
    }
    if (options.currency !== undefined) {
      body.currency = options.currency;
    }
    if (options.cancelRequestId !== undefined) {
      body.cancelRequestId = options.cancelRequestId;
    }

    const response = await fetch(
      `${this.baseUrl}/payments/${encodeURIComponent(paymentKey)}/cancel`,
      {
        method: 'POST',
        // A timeout leaves the cancel outcome unknown; callers retry with the
        // same idempotency key or reconcile through queryPayment.
        signal: AbortSignal.timeout(Math.min(TOSS_CANCEL_TIMEOUT_MS, options.timeoutMs ?? TOSS_CANCEL_TIMEOUT_MS)),
        headers: this.buildHeaders(options),
        body: JSON.stringify(body),
      },
    );

    const data: unknown = await response.json();

    if (!response.ok) {
      throw this.toPaymentError(data, '결제 취소에 실패했습니다', response.status);
    }

    // TODO: zod 스키마로 런타임 검증 추가 (현재는 타입 단언만 수행)
    return minimizeVirtualAccountSnapshot(data as TossPaymentResponse);
  }

  /** Order lookup requires the individual API key of the same MID. A miss is inconclusive. */
  async queryPaymentByOrderId(orderId: string, options: TossPaymentRequestOptions = {}): Promise<TossPaymentResponse> {
    const accountSecret = this.getSecretKey(options.secretKeyScope);
    let lookupKey = accountSecret;
    if (options.secretKeyScope === 'foreign-easy-pay') {
      lookupKey = this.foreignEasyPayLookupSecretKey || accountSecret;
      const mode = /^(test|live)_g?sk_/.exec(accountSecret)?.[1];
      if (!mode || !lookupKey.startsWith(`${mode}_sk_`)) {
        throw new TossPaymentError('WALLET_ORDER_LOOKUP_UNAVAILABLE', '해외 지갑 주문 조회용 개별 연동 키가 없습니다.');
      }
    }
    const response = await fetch(`${this.baseUrl}/payments/orders/${encodeURIComponent(orderId)}`, {
      method: 'GET', signal: AbortSignal.timeout(Math.min(TOSS_QUERY_TIMEOUT_MS, options.timeoutMs ?? TOSS_QUERY_TIMEOUT_MS)),
      headers: { Authorization: 'Basic ' + Buffer.from(lookupKey + ':').toString('base64') },
    });
    const data: unknown = await response.json();
    if (!response.ok) throw this.toPaymentError(data, '결제 상태 조회에 실패했습니다', response.status);
    const payment = parseTossPaymentResponse(data);
    if (!payment || payment.orderId !== orderId) {
      throw new TossPaymentError('INVALID_PROVIDER_RESPONSE', '결제 상태 응답을 확인할 수 없습니다', 502);
    }
    return minimizeVirtualAccountSnapshot(payment);
  }

  async queryPayment(
    paymentKey: string,
    options: TossPaymentRequestOptions = {},
  ): Promise<TossPaymentResponse> {
    return minimizeVirtualAccountSnapshot(await this.fetchPayment(paymentKey, options));
  }

  /** Compare against the original buyer/depositor without returning their names in a snapshot. */
  async queryRefundAccountPayment(paymentKey: string, holderName: string) {
    const payment = await this.fetchPayment(paymentKey, {});
    const account = payment.virtualAccount;
    const matchesPayer = [account?.customerName, account?.depositorName].some(name =>
      typeof name === 'string' && name.length > 0 && !/[*•]/.test(name) && sameRefundHolder(name, holderName));
    return { payment: minimizeVirtualAccountSnapshot(payment), matchesPayer };
  }

  private async fetchPayment(paymentKey: string, options: TossPaymentRequestOptions): Promise<TossPaymentResponse> {
    const response = await fetch(
      `${this.baseUrl}/payments/${encodeURIComponent(paymentKey)}`,
      {
        method: 'GET',
        signal: AbortSignal.timeout(Math.min(TOSS_QUERY_TIMEOUT_MS, options.timeoutMs ?? TOSS_QUERY_TIMEOUT_MS)),
        headers: {
          Authorization: this.getAuthHeader(options.secretKeyScope),
        },
      },
    );

    const data: unknown = await response.json();

    if (!response.ok) {
      throw this.toPaymentError(data, '결제 상태 조회에 실패했습니다', response.status);
    }

    // TODO: zod 스키마로 런타임 검증 추가 (현재는 타입 단언만 수행)
    return data as TossPaymentResponse;
  }

  private async escrowRequest<T>(path: string, schema: z.ZodType<T>, body?: {
    data: unknown; idempotencyKey: string;
  }, queryTimeoutMs = TOSS_QUERY_TIMEOUT_MS): Promise<T> {
    // The order widget key authorizes GET /v1/payments but not additional-service APIs.
    const key = this.escrowSecretKey || this.secretKey;
    if (!/^(test|live)_sk_.+/.test(key) || key.startsWith('test_') !== this.secretKey.startsWith('test_')) {
      throw new TossPaymentError('ESCROW_SECRET_KEY_REQUIRED', '국내 MID의 같은 환경 API 개별 연동 시크릿 키가 필요합니다');
    }
    const response = await fetch(`https://api.tosspayments.com/v2/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Basic ' + Buffer.from(key + ':').toString('base64'), 'Content-Type': 'application/json',
        ...(body && { 'Idempotency-Key': body.idempotencyKey }) },
      signal: AbortSignal.timeout(body ? TOSS_ESCROW_SUBMIT_TIMEOUT_MS : Math.min(TOSS_QUERY_TIMEOUT_MS, queryTimeoutMs)),
      ...(body && { body: JSON.stringify(body.data) }),
    });
    const data = await response.json();
    if (!response.ok) {
      throw this.toPaymentError(data?.error, '토스 에스크로 요청에 실패했습니다', response.status);
    }
    const parsed = schema.safeParse(data?.entityBody);
    if (!parsed.success) throw new TossPaymentError('INVALID_PROVIDER_RESPONSE', '에스크로 응답 형식을 확인할 수 없습니다');
    return parsed.data;
  }

  queryEscrow(escrowKey: string, timeoutMs?: number) {
    return this.escrowRequest(`escrows/${encodeURIComponent(escrowKey)}`, tossEscrowSchema, undefined, timeoutMs);
  }

  registerDirectDelivery(targetId: string, receiverName: string, receivedAt: string, idempotencyKey: string) {
    return this.escrowRequest('deliveries', tossDeliverySchema, {
      data: { targetType: 'ESCROW_PRODUCT', targetId, deliveryMethod: 'DIRECT',
        direct: { receivedAt, receiverName, receiverRelation: 'BUYER' } },
      idempotencyKey,
    });
  }

  /**
   * One scope per distinct configured secret key, i.e. per Toss MID this server can
   * approve payments with. Proving that an order has no transaction needs all of them,
   * because the MID a checkout used depends on the widget variant and confirm scope.
   * A missing (or, for overseas card, non-widget) key cannot approve anything.
   */
  getTransactionLookupScopes(): TossSecretKeyScope[] {
    const scopes: TossSecretKeyScope[] = [];
    const seenKeys = new Set<string>();
    const add = (scope: TossSecretKeyScope, key: string) => {
      const normalized = key.trim();
      if (!normalized || seenKeys.has(normalized)) {
        return;
      }
      seenKeys.add(normalized);
      scopes.push(scope);
    };

    add('default', this.secretKey);
    if (this.isWidgetSecretKey(this.overseasCardSecretKey)) {
      add('overseas-card', this.overseasCardSecretKey);
    }
    add('foreign-easy-pay', this.foreignEasyPaySecretKey);
    return scopes;
  }

  /**
   * Transaction lookup (GET /v1/transactions) is in the widget secret key scope, unlike
   * order-ID lookup. Dates are KST `yyyy-MM-dd'T'HH:mm:ss`. Returns one page.
   */
  async queryTransactions(
    options: TossTransactionQueryOptions,
  ): Promise<TossTransactionRow[]> {
    const params = new URLSearchParams({
      startDate: options.startDate,
      endDate: options.endDate,
      limit: String(options.limit ?? TOSS_TRANSACTION_PAGE_SIZE),
    });
    if (options.startingAfter) {
      params.set('startingAfter', options.startingAfter);
    }

    const response = await fetch(`${this.baseUrl}/transactions?${params.toString()}`, {
      method: 'GET',
      signal: AbortSignal.timeout(options.timeoutMs ?? TOSS_TRANSACTION_LOOKUP_TIMEOUT_MS),
      headers: {
        Authorization: this.getAuthHeader(options.secretKeyScope),
      },
    });

    const data: unknown = await response.json();

    if (!response.ok) {
      throw this.toPaymentError(data, '거래 내역 조회에 실패했습니다');
    }
    if (!Array.isArray(data)) {
      throw new TossPaymentError('INVALID_TRANSACTION_RESPONSE', '거래 응답 형식을 확인할 수 없습니다');
    }

    return data as TossTransactionRow[];
  }

  async querySettlements(
    options: TossSettlementQueryOptions,
  ): Promise<TossSettlementRow[]> {
    const rows: TossSettlementRow[] = [];
    let page = 1;

    while (true) {
      const params = new URLSearchParams({
        startDate: options.startDate,
        endDate: options.endDate,
        dateType: options.dateType,
        page: String(page),
        size: String(TOSS_SETTLEMENT_PAGE_SIZE),
      });

      const response = await fetch(`${this.baseUrl}/settlements?${params.toString()}`, {
        method: 'GET',
        signal: AbortSignal.timeout(65_000),
        headers: {
          Authorization: this.getAuthHeader(options.secretKeyScope),
        },
      });

      const data: unknown = await response.json();

      if (!response.ok) {
        throw this.toPaymentError(data, '정산 내역 조회에 실패했습니다');
      }

      if (!Array.isArray(data)) throw new TossPaymentError('INVALID_SETTLEMENT_RESPONSE', '정산 응답 형식을 확인할 수 없습니다');
      const pageRows = data as TossSettlementRow[];
      rows.push(...pageRows);

      if (pageRows.length < TOSS_SETTLEMENT_PAGE_SIZE) {
        return rows;
      }

      page += 1;
    }
  }
}

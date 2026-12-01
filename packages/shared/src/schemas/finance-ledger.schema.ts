import { z } from 'zod';

const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}, '올바른 날짜가 필요합니다');

export const financeLedgerQuerySchema = z.object({
  eventId: z.string().uuid(),
  showtimeId: z.string().uuid().optional(),
  dateFrom: calendarDate,
  dateTo: calendarDate,
  dateBasis: z.enum(['event_total', 'activity', 'paid_at', 'cancelled_at']),
  asOf: z.string().datetime({ offset: true }),
  providerDateBasis: z.enum(['soldDate', 'paidOutDate']).default('paidOutDate'),
  includeProvider: z.enum(['true', 'false']).default('false'),
}).strict().refine((query) => query.dateFrom <= query.dateTo, '조회 시작일은 종료일보다 늦을 수 없습니다')
  .refine((query) => query.dateBasis !== 'activity' || Date.parse(query.asOf) >= Date.parse(`${query.dateFrom}T00:00:00+09:00`),
    { message: '기준 시각은 조회 시작일 이후여야 합니다.', path: ['asOf'] })
  .refine((query) => query.includeProvider !== 'true'
    || Date.parse(`${query.dateTo}T00:00:00Z`) - Date.parse(`${query.dateFrom}T00:00:00Z`) <= 30 * 86400000,
  { message: 'PG 정산 자료는 한 번에 최대 31일까지만 조회할 수 있습니다. 기간을 나누어 조회해주세요.', path: ['dateTo'] });

export const financeLedgerExportSchema = z.object({
  query: financeLedgerQuerySchema,
  dataset: z.enum(['payments', 'tickets', 'provider']),
  expectedVersion: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  reason: z.string().trim().min(1, '내보내기 사유가 필요합니다').max(500),
}).strict();

export type FinanceLedgerQuery = z.infer<typeof financeLedgerQuerySchema>;
export type FinanceLedgerExportRequest = z.infer<typeof financeLedgerExportSchema>;

export const financeSalesLabels = {
  event_total: '공연 누적', activity: '기간별 결제·환불',
  paid: '결제 금액', refunded: '환불 완료', net: '환불 후 금액', change: '기간 중 증감',
  opening: '기간 시작 금액', closing: '기간 종료 금액', pending: '환불 처리 중',
  active: '유지 중인 예매 금액', ticketPrice: '티켓값', addonPrice: '애드온값', bookingFee: '예매 수수료', expected: '정산 예상 금액',
  cancelFee: '취소 수수료', serviceFee: '환불되지 않은 예매 수수료',
  pendingExcluded: '처리 중 주문의 환불 제외액', expired: '만료된 티켓·추가상품 금액',
  difference: '구성 확인 필요 금액', order: '주문서 금액', payout: '결제사 지급액', deduction: '결제사 차감액',
} as const;

/** Monetary units are determined by the owner: orderKrw in won, chargedMinor in the charge currency's minor unit. */
export interface FinanceSalesFigures {
  opening: number | null;
  paid: number | null;
  refunded: number | null;
  net: number | null;
  closing: number | null;
}

export interface FinanceSalesLine {
  orderKrw: FinanceSalesFigures;
  chargedMinor: FinanceSalesFigures;
}

export interface FinanceSalesReport {
  asOf: string;
  orderKrw: FinanceSalesFigures;
  byCurrency: Array<FinanceSalesLine & { currency: string | null; paymentCount: number; pendingCancelMinor: number | null; expectedSettlementMinor: number | null }>;
  compositionDifferenceKrw: number | null;
}

export interface FinanceAmounts {
  originalOrderKrw: number | null;
  confirmedPaymentKrw: number | null;
  confirmedRefundKrw: number | null;
  pendingRefundKrw: number | null;
  remainingTicketKrw: number | null;
  activeTicketPriceKrw: number | null;
  activeAddonKrw: number | null;
  activeBookingFeeKrw: number | null;
  expectedSettlementKrw: number | null;
  pendingExcludedKrw: number | null;
  expiredTicketKrw: number | null;
  retainedCancellationFeeKrw: number | null;
  retainedServiceFeeKrw: number | null;
  periodApprovedKrw: number | null;
  periodRefundKrw: number | null;
}

export interface FinanceTicket {
  id: string;
  seat: string;
  state: 'active' | 'cancellation_pending' | 'cancelled' | 'expired' | 'unknown';
  priceKrw: number;
  addonKrw?: number;
  serviceFeeKrw: number;
  refundKrw: number | null;
  cancellationFeeKrw: number | null;
  serviceFeeRefundKrw: number | null;
  requestedAt: string | null;
  completedAt: string | null;
  enteredAt: string | null;
}

export interface FinancePaymentRow extends FinanceAmounts {
  expectedSettlementMinor: number | null;
  sales: FinanceSalesLine;
  compositionDifferenceKrw: number | null;
  addonTicketItemId?: string;
  addonRefundRequestedAt?: string | null;
  paymentId: string;
  reservationNumber: string;
  orderId: string;
  showtimeId: string;
  showtimeAt: string;
  paidAt: string;
  cancelledAt: string | null;
  storedPaymentAmount: number;
  storedPaymentCurrency: string;
  provider: string;
  method: string;
  chargeCurrency: string | null;
  chargeMinor: number | null;
  confirmedCancelMinor: number | null;
  pendingCancelMinor: number | null;
  balanceMinor: number | null;
  tickets: FinanceTicket[];
  warnings: string[];
}

export interface FinanceCurrencyTotal {
  currency: string;
  exponent: number;
  chargeMinor: number | null;
  confirmedCancelMinor: number | null;
  pendingCancelMinor: number | null;
  balanceMinor: number | null;
  unknownPaymentCount: number;
}

export interface FinanceProviderRow {
  paymentId: string;
  reservationNumber: string;
  transactionKey: string | null;
  currency: string;
  amountMinor: number;
  feeMinor: number;
  payoutMinor: number;
  soldDate: string;
  paidOutDate: string;
}

export interface FinanceProviderEvidence {
  status: 'not_queried' | 'ready' | 'empty' | 'partial' | 'failed';
  observedAt: string | null;
  dateBasis: 'soldDate' | 'paidOutDate';
  rows: FinanceProviderRow[];
  scopes: Array<{ scope: string; status: 'ready' | 'empty' | 'failed'; message: string | null }>;
}

export interface FinanceLedger {
  query: FinanceLedgerQuery;
  generatedAt: string;
  timezone: 'Asia/Seoul';
  performanceTitle: string;
  sales: FinanceSalesReport;
  exportVersions: { sales: string; provider: string };
  summary: FinanceAmounts & { paymentCount: number; unknownPaymentCount: number };
  currencies: FinanceCurrencyTotal[];
  rows: FinancePaymentRow[];
  provider: FinanceProviderEvidence;
  bankEvidence: 'unverified';
  closingStatus: 'not_closed';
  warnings: string[];
}

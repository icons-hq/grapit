import { render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FinanceLedger } from '@grabit/shared';
import { SettlementDashboard } from '../settlement-dashboard';
import { apiClient } from '@/lib/api-client';

const finance = { id: 'finance', role: 'admin', adminCapabilityBundle: 'finance' } as const;
const query: FinanceLedger['query'] = { eventId: '12345678-1234-4000-8000-123456789012', showtimeId: '12345678-1234-4000-8000-123456789013',
  dateFrom: '2026-09-01', dateTo: '2026-09-01', dateBasis: 'event_total', asOf: '2026-09-04T00:00:00Z', providerDateBasis: 'paidOutDate', includeProvider: 'false' };
const summary = { paymentCount: 1, unknownPaymentCount: 0, originalOrderKrw: 104000, confirmedPaymentKrw: 104000, confirmedRefundKrw: 45000, pendingRefundKrw: 0,
  remainingTicketKrw: 52000, activeTicketPriceKrw: 40000, activeAddonKrw: 10000, activeBookingFeeKrw: 2000, expectedSettlementKrw: 59000,
  pendingExcludedKrw: 0, expiredTicketKrw: 0, retainedCancellationFeeKrw: 5000, retainedServiceFeeKrw: 2000, periodApprovedKrw: 104000, periodRefundKrw: 0 };
const orderKrw = { opening: 0, paid: 104000, refunded: 45000, net: 59000, closing: 59000 };
const chargedMinor = { opening: 0, paid: 8000, refunded: 3461, net: 4539, closing: 4539 };
const sales = { asOf: query.asOf, orderKrw, compositionDifferenceKrw: 0,
  byCurrency: [{ currency: 'USD', paymentCount: 1, orderKrw, chargedMinor, pendingCancelMinor: 0, expectedSettlementMinor: 4539 }] };
const ledger: FinanceLedger = { query, generatedAt: '2026-09-04T00:00:01Z', performanceTitle: '정산 검증 공연', timezone: 'Asia/Seoul',
  summary, sales, exportVersions: { sales: 'a'.repeat(64), provider: 'b'.repeat(64) }, currencies: [{ currency: 'USD', exponent: 2, chargeMinor: 8000, confirmedCancelMinor: 3461, pendingCancelMinor: 0, balanceMinor: 4539, unknownPaymentCount: 0 }],
  rows: [{ ...summary, paymentId: 'payment-1', reservationNumber: 'BK-001', orderId: 'order-1',
    showtimeId: query.showtimeId!, showtimeAt: query.asOf, paidAt: query.asOf, cancelledAt: null, storedPaymentAmount: 104000,
    storedPaymentCurrency: 'KRW', provider: 'PAYPAL', method: 'FOREIGN_EASY_PAY', chargeCurrency: 'USD', chargeMinor: 8000,
    confirmedCancelMinor: 3461, pendingCancelMinor: 0, balanceMinor: 4539, tickets: [], warnings: [], sales: { orderKrw, chargedMinor },
    compositionDifferenceKrw: 0, expectedSettlementMinor: 4539 }], provider: { status: 'not_queried', observedAt: null, dateBasis: 'paidOutDate', rows: [], scopes: [] }, bankEvidence: 'unverified', closingStatus: 'not_closed', warnings: [] };
function setup(props: Partial<React.ComponentProps<typeof SettlementDashboard>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><SettlementDashboard user={finance} data={ledger} {...props} /></QueryClientProvider>);
}

describe('Finance ledger dashboard', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.unstubAllGlobals());
  it('uses one formula in order currency and charge currency and drills down to the contributing payment', async () => {
    setup();
    const totals = within(screen.getByRole('region', { name: '실제 결제 통화별 내역' }));
    expect(totals.getByText('$80.00')).toBeInTheDocument();
    expect(totals.getByText('$34.61')).toBeInTheDocument();
    expect(totals.getByText('$45.39')).toBeInTheDocument();
    expect(screen.queryByText(/minor units/)).not.toBeInTheDocument();
    await userEvent.click(totals.getByText('미국 달러'));
    await userEvent.click(totals.getByRole('button', { name: '해당 주문 보기' }));
    expect(screen.getByRole('combobox', { name: '표시할 주문' })).toHaveValue('currency:USD');
    expect(screen.getByText('BK-001')).toBeInTheDocument();
    expect(screen.getByText(/통장 입금액 · 은행 내역 확인 필요/)).toBeInTheDocument();
  });
  it('offers keyboard-accessible explanations for each report section', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    setup();
    for (const title of ['판매·정산', '조회 조건', '결제사 조회 기간', '판매 요약', '금액 구성', '실제 결제 통화별 내역', '주문 내역', '정산 예상 금액', '결제사 지급 내역', 'CSV 내려받기']) {
      expect(screen.getByRole('button', { name: title + ' 도움말' })).toBeInTheDocument();
    }
    const help = screen.getByRole('button', { name: '판매 요약 도움말' });
    await userEvent.click(help);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('완료된 환불');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });
  it('distinguishes an unqueried provider from failed and successful empty responses', () => {
    const view = setup();
    expect(screen.getByText(/결제사 자료 미조회/)).toBeInTheDocument();
    view.unmount();
    const empty = setup({ data: { ...ledger, provider: { ...ledger.provider, status: 'empty', observedAt: ledger.generatedAt } } });
    expect(screen.getByText(/조회 완료 · 이 기간의 결제사 지급 내역 0건/)).toBeInTheDocument();
    empty.unmount();
    setup({ data: { ...ledger, provider: { ...ledger.provider, status: 'failed', observedAt: ledger.generatedAt } } });
    expect(screen.getByText(/결제사 자료 조회 실패 · 지급액 확인이 필요/)).toBeInTheDocument();
  });
  it.each(['event_total', 'activity'] as const)('opens the booking breakdown by default and links it to the correct balance for %s', async (dateBasis) => {
    setup({ data: { ...ledger, query: { ...query, dateBasis } } });
    const scope = within(screen.getByRole('region', { name: '판매 요약' }));
    expect(scope.getByText(dateBasis === 'activity' ? /위의 ‘기간 종료 금액’에 이미 포함/ : /위의 ‘환불 후 금액’에 이미 포함/)).toBeVisible();
    expect(scope.getByRole('button', { name: /유지 중인 예매 금액.*52,000원/ })).toBeVisible();
    expect(scope.getByRole('button', { name: '티켓값 40,000원 주문 보기' })).toBeVisible();
    expect(scope.getByRole('button', { name: '예매 수수료 2,000원 주문 보기' })).toBeVisible();
    const estimate = within(scope.getByRole('region', { name: '정산 예상 금액' }));
    expect(estimate.getByText('처리 중인 환불까지 반영 · 토스 수수료 차감 전')).toBeVisible();
    expect(estimate.getByText('$45.39')).toBeVisible();
    await userEvent.click(scope.getByRole('button', { name: '애드온값 10,000원 주문 보기' }));
    expect(screen.getByRole('combobox', { name: '표시할 주문' })).toHaveValue('activeAddonKrw');
  });
  it('does not query automatically before the finance operator applies a scope', () => {
    const api = vi.spyOn(apiClient, 'get');
    setup({ data: undefined, requiredFilters: query });
    expect(api).not.toHaveBeenCalled();
    expect(screen.getByText(/공연과 조회 조건을 선택/)).toBeInTheDocument();
    expect(screen.queryByText('0원')).not.toBeInTheDocument();
  });
  it('sends showtime, period, KST cutoff and provider date basis to the API on an explicit query', async () => {
    const api = vi.spyOn(apiClient, 'get').mockResolvedValue(ledger);
    setup({ data: undefined, requiredFilters: query });
    await userEvent.click(screen.getByRole('button', { name: '결제사 지급 내역까지 조회' }));
    await screen.findByRole('region', { name: '정산 예상 금액' });
    const url = new URL(api.mock.calls[0]![0], 'https://example.test');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ eventId: query.eventId, showtimeId: query.showtimeId, dateFrom: '2026-09-01', dateTo: '2026-09-01', dateBasis: 'event_total', asOf: '2026-09-04T09:00:00+09:00', providerDateBasis: 'paidOutDate', includeProvider: 'true' });
  });
  it('shows no invented zero on API failure and lets the same query recover', async () => {
    vi.spyOn(apiClient, 'get').mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValue(ledger);
    setup({ data: undefined, requiredFilters: query });
    await userEvent.click(screen.getByRole('button', { name: '판매 조회' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('금액은 확인되지 않았습니다');
    expect(screen.queryByText('0원')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '판매 조회' }));
    expect(await screen.findByRole('region', { name: '정산 예상 금액' })).toBeInTheDocument();
  });

  it('explains the provider date limit before making an oversized request', async () => {
    const api = vi.spyOn(apiClient, 'get');
    setup({ data: undefined, requiredFilters: { ...query, dateFrom: '2026-08-01', dateTo: '2026-09-01' } });
    await userEvent.click(screen.getByRole('button', { name: '결제사 지급 내역까지 조회' }));
    expect(screen.getByRole('alert')).toHaveTextContent('31일');
    expect(api).not.toHaveBeenCalled();
  });
  it('requires a reason and sends the exact displayed scope when exporting', async () => {
    const exportFile = vi.fn();
    setup({ onExport: exportFile });
    const button = screen.getByRole('button', { name: '결제·환불 CSV' });
    expect(button).toBeDisabled();
    await userEvent.type(screen.getByRole('textbox', { name: '내보내기 사유' }), '9월 원장 대조');
    await userEvent.click(button);
    expect(exportFile).toHaveBeenCalledWith({ query, dataset: 'payments', reason: '9월 원장 대조', expectedVersion: ledger.exportVersions.sales });
  });
  it('hides stale totals and their export after a period is edited', async () => {
    setup();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '조회 방식' }), 'activity');
    expect(screen.getByText(/조회 조건이 변경되었습니다/)).toBeInTheDocument();
    expect(screen.queryByText('59,000원')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '결제·환불 CSV' })).not.toBeInTheDocument();
  });
  it('blocks provider export while any merchant query is unavailable', async () => {
    setup({ data: { ...ledger, provider: { ...ledger.provider, status: 'partial' } } });
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '자료 종류' }), 'provider');
    await userEvent.type(screen.getByRole('textbox', { name: '내보내기 사유' }), 'PG 대조');
    expect(screen.getByRole('button', { name: '결제사 지급 내역 CSV' })).toBeDisabled();
  });
  it('keeps scanner accounts outside the finance flow', () => {
    setup({ user: { id: 'scanner', role: 'admin', adminCapabilityBundle: 'scanner' } });
    expect(screen.getByRole('alert')).toHaveTextContent('정산을 조회할 권한이 없습니다');
    expect(screen.queryByRole('button', { name: '판매 조회' })).not.toBeInTheDocument();
  });
  it('marks an offline request as waiting and does not enable exports or show stale amounts', async () => {
    vi.spyOn(apiClient, 'get').mockResolvedValue(ledger);
    const view = setup({ data: undefined, requiredFilters: query });
    onlineManager.setOnline(false);
    try {
      await userEvent.click(screen.getByRole('button', { name: '판매 조회' }));
      expect(screen.getByText(/연결 복구를 기다리고 있습니다/)).toBeInTheDocument();
      expect(screen.queryByTestId('settlement-summary')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '결제·환불 CSV' })).not.toBeInTheDocument();
    } finally { view.unmount(); onlineManager.setOnline(true); }
  });
});

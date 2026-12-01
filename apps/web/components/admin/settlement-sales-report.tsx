'use client';

import { useRef, useState } from 'react';
import { financeSalesLabels as labels, type FinanceLedger, type FinancePaymentRow } from '@grabit/shared';
import { Button } from '@/components/ui/button';
import { formatAdminKstDateTime } from '@/lib/admin-datetime';
import { SettlementHeading, SettlementHelp } from './settlement-help';

const krw = new Intl.NumberFormat('ko-KR');
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
export function financeMoney(amount: number | null, currency: string | null = 'KRW') {
  if (amount === null || !Number.isSafeInteger(amount) || !currency) return '확인 필요';
  return currency === 'USD' ? usd.format(amount / 100) : `${krw.format(amount)}원`;
}
export function financeTime(value: string) { return `${formatAdminKstDateTime(value).replace('T', ' ')} KST`; }
const currencyName = (currency: string | null) => currency === 'KRW' ? '원화' : currency === 'USD' ? '미국 달러' : '결제 통화 확인 필요';
const card = 'min-w-0 rounded-xl border bg-card p-4 sm:p-5';
const bookingParts = [
  ['activeTicketPriceKrw', labels.ticketPrice], ['activeAddonKrw', labels.addonPrice], ['activeBookingFeeKrw', labels.bookingFee],
] as const;
const breakdown = [
  ['pendingRefundKrw', labels.pending],
  ['retainedCancellationFeeKrw', labels.cancelFee], ['retainedServiceFeeKrw', labels.serviceFee],
  ['pendingExcludedKrw', labels.pendingExcluded], ['expiredTicketKrw', labels.expired],
  ['compositionDifferenceKrw', labels.difference],
] as const;
const ticketStates = { active: '유효', cancellation_pending: '환불 처리 중', cancelled: '취소 완료', expired: '만료', unknown: '확인 필요' };

function matches(row: FinancePaymentRow, filter: string) {
  if (filter === 'all') return true;
  if (filter === 'warnings') return row.warnings.length > 0;
  if (filter.startsWith('currency:')) return (row.chargeCurrency ?? 'unknown') === filter.slice(9);
  if (filter === 'net') return row.sales.orderKrw.paid !== 0 || row.sales.orderKrw.refunded !== 0;
  if (filter === 'paid' || filter === 'refunded' || filter === 'opening' || filter === 'closing') return row.sales.orderKrw[filter] !== 0;
  if (filter === 'remainingTicketKrw') return row.remainingTicketKrw !== 0;
  if (filter === 'expectedSettlementKrw') return row.sales.orderKrw.closing !== 0 || row.pendingRefundKrw !== 0;
  return bookingParts.some(([key]) => key === filter && row[key] !== 0) || breakdown.some(([key]) => key === filter && row[key] !== 0);
}

function Metric({ label, amount, onClick, primary = false }: { label: string; amount: number | null; onClick: () => void; primary?: boolean }) {
  return <button type="button" className="min-w-0 rounded-lg px-3 py-2 text-left hover:bg-muted focus-visible:outline-ring" onClick={onClick}>
    <span className="block text-sm text-muted-foreground">{label}</span>
    <strong className={primary ? 'mt-1 block text-2xl tabular-nums text-primary sm:text-3xl' : 'mt-1 block text-xl tabular-nums'}>{financeMoney(amount)}</strong>
  </button>;
}

export function SettlementSalesReport({ ledger }: { ledger: FinanceLedger }) {
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(0);
  const [showComposition, setShowComposition] = useState(true);
  const ordersHeading = useRef<HTMLElement>(null);
  const activity = ledger.query.dateBasis === 'activity';
  const netLabel = activity ? labels.change : labels.net;
  const sales = ledger.sales.orderKrw;
  const filtered = ledger.rows.filter((row) => matches(row, filter));
  const pageSize = 20;
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const visiblePage = Math.min(page, pageCount - 1);
  const choose = (value: string, jump = false) => {
    setFilter(value); setPage(0);
    if (jump) ordersHeading.current?.focus({ preventScroll: false });
  };
  const options = [['all', '전체 주문'], ['warnings', '금액 확인 필요'], ['paid', labels.paid], ['refunded', labels.refunded],
    ['net', netLabel], ...(activity ? [['opening', labels.opening], ['closing', labels.closing]] : []),
    ['expectedSettlementKrw', labels.expected], ['remainingTicketKrw', labels.active], ...bookingParts, ...breakdown,
    ...ledger.sales.byCurrency.map((group) => [`currency:${group.currency ?? 'unknown'}`, currencyName(group.currency)])];
  return <>
    <section aria-label="판매 요약" className={card} data-testid="settlement-summary">
      <SettlementHeading title="판매 요약" help={activity ? '한국 시간으로 해당 기간에 승인된 결제와 완료된 환불을 각각 셉니다. 이전에 결제한 주문의 환불도 환불 완료일에 반영합니다.' : '판매 시작부터 기준 시각까지 승인된 결제에서 완료된 환불을 뺍니다. 달러 결제도 주문 당시 기록한 원화 금액으로 포함합니다.'} />
      <p className="mt-1 text-sm text-muted-foreground">{activity ? labels.activity : labels.event_total} · 주문 당시 원화 기준</p>
      <div className="mt-4 grid gap-1 rounded-xl bg-muted/40 p-2 sm:grid-cols-3 sm:items-center">
        <Metric label={labels.paid} amount={sales.paid} onClick={() => choose('paid', true)} />
        <Metric label={`− ${labels.refunded}`} amount={sales.refunded} onClick={() => choose('refunded', true)} />
        <Metric label={`= ${netLabel}`} amount={sales.net} primary onClick={() => choose('net', true)} />
      </div>
      {activity && <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <button className="underline underline-offset-4" onClick={() => choose('opening', true)}>{labels.opening} {financeMoney(sales.opening)}</button>
        <span>+ 기간 중 증감 =</span><button className="font-semibold underline underline-offset-4" onClick={() => choose('closing', true)}>{labels.closing} {financeMoney(sales.closing)}</button>
      </div>}
      <section aria-label={labels.expected} className="mt-3 grid gap-2 rounded-lg border border-primary/30 bg-primary/5 px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-x-4">
          <div className="flex items-center gap-1"><h3 className="font-semibold">{labels.expected}</h3>
            <SettlementHelp label={labels.expected}>처리 중인 환불이 모두 요청액대로 완료될 때 남는 금액입니다. 이미 끝난 환불은 한 번 반영했고, 토스 수수료는 차감 전입니다. 실제 결제 통화별 금액은 저장된 승인·취소 기록을 사용합니다.</SettlementHelp></div>
          <button type="button" aria-label={`${labels.expected} ${financeMoney(ledger.summary.expectedSettlementKrw)} 주문 보기`}
            onClick={() => choose('expectedSettlementKrw', true)} className="text-left text-2xl font-bold tabular-nums text-primary hover:underline sm:text-3xl">{financeMoney(ledger.summary.expectedSettlementKrw)}</button>
        </div>
        <p className="text-sm font-medium">처리 중인 환불까지 반영 · 토스 수수료 차감 전</p>
        <p className="text-sm text-muted-foreground">{activity ? labels.closing : labels.net} {financeMoney(sales.closing)} − <button type="button" className="underline underline-offset-4" onClick={() => choose('pendingRefundKrw', true)}>{labels.pending} {financeMoney(ledger.summary.pendingRefundKrw)}</button></p>
        {ledger.sales.byCurrency.length > 0 && <div className="flex flex-wrap gap-x-4 gap-y-1 border-t pt-2 text-sm"><span className="text-muted-foreground">토스 결제 통화별 예상 금액 · 승인·취소 기록 기준</span>
          {ledger.sales.byCurrency.map((group) => <span className="tabular-nums" key={group.currency ?? 'unknown'}>{currencyName(group.currency)} <strong>{financeMoney(group.expectedSettlementMinor, group.currency)}</strong></span>)}</div>}
      </section>
      <div className="mt-3 flex items-center gap-1 border-t pt-2">
        <button type="button" aria-expanded={showComposition} onClick={() => setShowComposition(!showComposition)} className="py-1 text-sm font-semibold">
          <span aria-hidden="true">{showComposition ? '▾ ' : '▸ '}</span>{showComposition ? '금액 구성 접기' : '금액 구성 보기'}</button>
        <SettlementHelp label="금액 구성">유지 중인 예매에는 티켓값, 함께 또는 나중에 구매한 애드온값, 해당 예매의 예매 수수료가 들어갑니다. 금액을 누르면 해당 주문을 볼 수 있습니다.</SettlementHelp></div>
      {showComposition && <div>
        <p className="mb-3 text-sm text-muted-foreground">아래 금액은 위의 ‘{activity ? labels.closing : labels.net}’에 이미 포함되어 있습니다.</p>
        <div className="rounded-lg bg-muted/40 px-3 py-2 text-sm">
          <button type="button" onClick={() => choose('remainingTicketKrw', true)}
            className="flex w-full items-baseline justify-between gap-3 py-1 text-left font-semibold"><span>{labels.active}</span>
            <span className="tabular-nums underline underline-offset-4">{financeMoney(ledger.summary.remainingTicketKrw)}</span></button>
            <dl aria-label="유지 중인 예매 금액 세부 내역" className="mt-1 ml-2 grid gap-1 border-l pl-3">{bookingParts.map(([key, label]) =>
              <div key={key} className="flex items-baseline justify-between gap-3"><dt className="text-muted-foreground">{label}</dt>
                <dd><button type="button" aria-label={`${label} ${financeMoney(ledger.summary[key])} 주문 보기`} onClick={() => choose(key, true)}
                  className="py-0.5 tabular-nums underline underline-offset-4">{financeMoney(ledger.summary[key])}</button></dd></div>)}</dl>
        </div>
        <dl className="mt-2 grid gap-1 px-3">{breakdown.filter(([key]) => !['compositionDifferenceKrw', 'pendingExcludedKrw', 'expiredTicketKrw'].includes(key) || ledger.rows.some((row) => row[key] !== 0)).map(([key, label]) =>
          <div className="flex items-baseline justify-between gap-3 text-sm" key={key}><dt>{label}</dt><dd><button className="underline underline-offset-4" onClick={() => choose(key, true)}>{financeMoney(key === 'compositionDifferenceKrw' ? ledger.sales[key] : ledger.summary[key])}</button></dd></div>)}</dl>
      </div>}
      {ledger.summary.unknownPaymentCount > 0 && <button className="mt-3 rounded-md border px-3 py-2 text-sm font-semibold" onClick={() => choose('warnings', true)}>금액 확인 필요 {ledger.summary.unknownPaymentCount}건 보기</button>}
    </section>

    <section aria-label="실제 결제 통화별 내역" className={card}>
      <SettlementHeading title="실제 결제 통화별 내역" help="결제사가 고객에게 청구한 통화로 표시합니다. 각 통화를 펼치면 같은 주문의 원화 금액을 볼 수 있습니다. 판매 요약은 이 원화 금액들의 합계입니다." />
      <div className="mt-3 grid gap-3">{ledger.sales.byCurrency.map((group) => <details className="rounded-lg border p-3" key={group.currency ?? 'unknown'}>
        <summary className="cursor-pointer font-medium">{currencyName(group.currency)} <span className="text-sm font-normal text-muted-foreground">· {group.paymentCount.toLocaleString('ko-KR')}건</span>
          <span className="mt-2 grid grid-cols-1 gap-1 text-sm sm:grid-cols-3">{(['paid', 'refunded', 'net'] as const).map((key) => <span key={key}>{key === 'net' ? netLabel : labels[key]} <strong className="tabular-nums">{financeMoney(group.chargedMinor[key], group.currency)}</strong></span>)}</span>
        </summary>
        <div className="mt-3 border-t pt-3 text-sm"><p className="font-medium">이 주문들의 원화 기준 금액</p><p className="mt-1">{labels.paid} {financeMoney(group.orderKrw.paid)} − {labels.refunded} {financeMoney(group.orderKrw.refunded)} = {netLabel} {financeMoney(group.orderKrw.net)}</p>
          <p className="mt-2">{activity ? labels.closing : labels.net} {financeMoney(group.chargedMinor.closing, group.currency)} − {labels.pending} {financeMoney(group.pendingCancelMinor, group.currency)}
            {' = '}<strong>{labels.expected} {financeMoney(group.expectedSettlementMinor, group.currency)}</strong> · 토스 수수료 차감 전</p>
          {activity && <p>{labels.opening} {financeMoney(group.chargedMinor.opening, group.currency)} · {labels.closing} {financeMoney(group.chargedMinor.closing, group.currency)}</p>}
          <button className="mt-2 underline underline-offset-4" onClick={() => choose(`currency:${group.currency ?? 'unknown'}`, true)}>해당 주문 보기</button></div>
      </details>)}{!ledger.sales.byCurrency.length && <p className="text-sm text-muted-foreground">결제 기록이 없습니다.</p>}</div>
    </section>

    <section ref={ordersHeading} tabIndex={-1} aria-label="주문 내역" className={card}>
      <SettlementHeading title="주문 내역" help="선택한 금액에 포함된 주문을 확인합니다. 한 결제는 한 번만 셉니다. 따로 결제한 추가상품은 별도 주문으로 표시하고 좌석과 연결합니다. 기간 조회에는 시작 금액을 구성하는 이전 주문도 포함합니다." />
      <div className="my-3 flex flex-wrap items-center gap-3"><label className="text-sm">표시할 주문 <select className="ml-1 rounded-md border bg-background px-2 py-1.5" value={filter} onChange={(event) => choose(event.target.value)}>
        {options.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label><span className="text-sm text-muted-foreground">{filtered.length.toLocaleString('ko-KR')}건</span></div>
      {filtered.slice(visiblePage * pageSize, (visiblePage + 1) * pageSize).map((row) => <details className="border-t py-2 text-sm" key={row.paymentId}>
        <summary className="cursor-pointer py-1"><strong>{row.reservationNumber}</strong> · {row.addonTicketItemId ? '추가상품 별도 결제' : '티켓 주문'} · {netLabel} {financeMoney(row.sales.orderKrw.net)}</summary>
        <div className="mt-2 grid gap-1 rounded-lg bg-muted/40 p-3">
          <p>{labels.order} {financeMoney(row.originalOrderKrw)} · 최초 승인 {financeMoney(row.confirmedPaymentKrw)}</p>
          <p>{labels.paid} {financeMoney(row.sales.orderKrw.paid)} − {labels.refunded} {financeMoney(row.sales.orderKrw.refunded)} = {financeMoney(row.sales.orderKrw.net)}</p>
          <p>{currencyName(row.chargeCurrency)} · {labels.paid} {financeMoney(row.sales.chargedMinor.paid, row.chargeCurrency)} · {labels.refunded} {financeMoney(row.sales.chargedMinor.refunded, row.chargeCurrency)}</p>
          <p>{labels.pending} {financeMoney(row.pendingRefundKrw)} · {labels.active} {financeMoney(row.remainingTicketKrw)}</p>
          <p className="border-l pl-3 text-muted-foreground">{bookingParts.map(([key, label]) => `${label} ${financeMoney(row[key])}`).join(' · ')}</p>
          <p>{labels.expected} {financeMoney(row.expectedSettlementKrw)} · {currencyName(row.chargeCurrency)} {financeMoney(row.expectedSettlementMinor, row.chargeCurrency)} · 토스 수수료 차감 전</p>
          <p>{labels.cancelFee} {financeMoney(row.retainedCancellationFeeKrw)} · {labels.serviceFee} {financeMoney(row.retainedServiceFeeKrw)}</p>
          {row.pendingExcludedKrw !== 0 && <p>{labels.pendingExcluded} {financeMoney(row.pendingExcludedKrw)}</p>}
          {row.expiredTicketKrw !== 0 && <p>{labels.expired} {financeMoney(row.expiredTicketKrw)}</p>}
          {row.compositionDifferenceKrw !== 0 && <p>{labels.difference} {financeMoney(row.compositionDifferenceKrw)}</p>}
          {activity && <p>{labels.opening} {financeMoney(row.sales.orderKrw.opening)} · {labels.closing} {financeMoney(row.sales.orderKrw.closing)}</p>}
          <p className="break-all text-muted-foreground">결제 {financeTime(row.paidAt)} · 주문 {row.orderId} · 결제 ID {row.paymentId}</p>
          {row.addonTicketItemId && <p className="break-all">연결 티켓 {row.addonTicketItemId}</p>}
          {row.warnings.map((warning) => <p key={warning}>{warning}</p>)}
          {row.tickets.map((item) => <div className="mt-1 border-t pt-1" key={item.id}>
            <strong>{item.seat} · {ticketStates[item.state]}</strong><p>티켓 {financeMoney(item.priceKrw)} · 추가상품 {financeMoney(item.addonKrw ?? 0)} · 예매 수수료 {financeMoney(item.serviceFeeKrw)}</p>
            {item.requestedAt && <p>{item.completedAt ? labels.refunded : labels.pending} {financeMoney(item.refundKrw)} · 요청 {financeTime(item.requestedAt)}{item.completedAt && ` · 완료 ${financeTime(item.completedAt)}`}</p>}
            <p>{item.enteredAt ? `입장 ${financeTime(item.enteredAt)}` : '입장 기록 없음'}</p></div>)}
        </div>
      </details>)}
      {filtered.length === 0 && <p className="text-sm text-muted-foreground">해당하는 주문이 없습니다.</p>}
      {pageCount > 1 && <div className="mt-3 flex items-center gap-3 text-sm"><Button variant="outline" size="sm" disabled={visiblePage === 0} onClick={() => setPage(visiblePage - 1)}>이전</Button>
        {visiblePage + 1} / {pageCount}<Button variant="outline" size="sm" disabled={visiblePage + 1 === pageCount} onClick={() => setPage(visiblePage + 1)}>다음</Button></div>}
    </section>
  </>;
}

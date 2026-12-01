'use client';

import { useState } from 'react';
import { financeLedgerQuerySchema, financeSalesLabels as labels, resolveAdminCapabilitySnapshot, type FinanceLedger, type FinanceLedgerExportRequest,
  type FinanceLedgerQuery } from '@grabit/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useAdminFinanceExport, useAdminFinanceLedger } from '@/hooks/use-admin-settlement';
import { useAuthStore } from '@/stores/use-auth-store';
import { useAdminEventContext } from './admin-event-context';
import { formatAdminKstDate, formatAdminKstDateTime } from '@/lib/admin-datetime';

import { TooltipProvider } from '@/components/ui/tooltip';
import { SettlementHeading, SettlementHelp } from './settlement-help';
import { SettlementSalesReport, financeMoney as money, financeTime as dateTime } from './settlement-sales-report';

interface Props {
  user?: Parameters<typeof resolveAdminCapabilitySnapshot>[0];
  data?: FinanceLedger | null;
  requiredFilters?: Partial<FinanceLedgerQuery>;
  onExport?: (payload: FinanceLedgerExportRequest) => void;
}
const datasetLabels = { payments: '결제·환불 CSV', tickets: '티켓·입장 CSV', provider: '결제사 지급 내역 CSV' } as const;
const inputStyle = 'h-11 w-full min-w-0 rounded-lg border border-gray-200 bg-white px-3 text-sm';

export function SettlementDashboard({ user: suppliedUser, data: suppliedData, requiredFilters, onExport }: Props) {
  const authUser = useAuthStore((state) => state.user);
  const capability = resolveAdminCapabilitySnapshot(suppliedUser ?? authUser);
  const allowed = capability.superuser || capability.capabilities.includes('settlement.export');
  const context = useAdminEventContext();
  const [form, setForm] = useState(() => {
    const now = new Date().toISOString();
    return { eventId: requiredFilters?.eventId ?? suppliedData?.query.eventId ?? '', showtimeId: requiredFilters?.showtimeId ?? suppliedData?.query.showtimeId ?? '',
      dateFrom: requiredFilters?.dateFrom ?? suppliedData?.query.dateFrom ?? `${formatAdminKstDate(now).slice(0, 7)}-01`,
      dateTo: requiredFilters?.dateTo ?? suppliedData?.query.dateTo ?? formatAdminKstDate(now),
      dateBasis: requiredFilters?.dateBasis ?? suppliedData?.query.dateBasis ?? 'event_total',
      asOfLocal: formatAdminKstDateTime(requiredFilters?.asOf ?? suppliedData?.query.asOf ?? now),
      providerDateBasis: requiredFilters?.providerDateBasis ?? suppliedData?.query.providerDateBasis ?? 'paidOutDate' };
  });
  const current = { ...form, ...(context ? { eventId: context.performanceId, showtimeId: context.showtimeId } : {}) };
  const [applied, setApplied] = useState<FinanceLedgerQuery | null>(suppliedData?.query ?? null);
  const [validation, setValidation] = useState('');
  const [reason, setReason] = useState('');
  const [dataset, setDataset] = useState<FinanceLedgerExportRequest['dataset']>('payments');
  const [exportNotice, setExportNotice] = useState('');
  const [showProviderDates, setShowProviderDates] = useState(false);
  const query = useAdminFinanceLedger(applied, allowed && suppliedData === undefined);
  const exportMutation = useAdminFinanceExport();
  const unchanged = applied && applied.eventId === current.eventId && (applied.showtimeId ?? '') === current.showtimeId
    && applied.dateFrom === current.dateFrom && applied.dateTo === current.dateTo && applied.dateBasis === current.dateBasis
    && formatAdminKstDateTime(applied.asOf) === current.asOfLocal && applied.providerDateBasis === current.providerDateBasis;
  const ledger = unchanged ? suppliedData ?? query.data : null;
  const paused = suppliedData === undefined && query.fetchStatus === 'paused';
  const loading = suppliedData === undefined && (query.isFetching || paused);
  const failed = suppliedData === undefined && query.isError;
  const hasData = Boolean(ledger && !failed && !loading);
  const canExport = hasData && Boolean(reason.trim()) && !exportMutation.isPending
    && (dataset !== 'provider' || ['ready', 'empty'].includes(ledger!.provider.status));

  function read(includeProvider = false) {
    const parsed = financeLedgerQuerySchema.safeParse({ eventId: current.eventId, ...(current.showtimeId ? { showtimeId: current.showtimeId } : {}),
      dateFrom: current.dateFrom, dateTo: current.dateTo, dateBasis: current.dateBasis,
      asOf: `${current.asOfLocal}+09:00`, providerDateBasis: current.providerDateBasis, includeProvider: includeProvider ? 'true' : 'false' });
    if (!parsed.success || context?.invalidShowtime) {
      setValidation(!parsed.success ? parsed.error.issues.find((issue) => issue.code === 'custom')?.message
        ?? '공연·기간·기준 시각을 확인해주세요.' : '선택한 공연에 속하는 회차를 확인해주세요.'); return;
    }
    if (new Date(parsed.data.asOf).getTime() > Date.now()) { setValidation('기준 시각은 현재보다 늦을 수 없습니다.'); return; }
    setValidation(''); setExportNotice('');
    if (JSON.stringify(applied) === JSON.stringify(parsed.data)) void query.refetch();
    else setApplied(parsed.data);
  }

  function exportCsv() {
    if (!ledger || !canExport) return;
    const payload = { query: ledger.query, dataset, reason: reason.trim(),
      expectedVersion: dataset === 'provider' ? ledger.exportVersions.provider : ledger.exportVersions.sales };
    if (onExport) { onExport(payload); return; }
    setExportNotice('');
    exportMutation.mutate(payload, { onSuccess: () => { setExportNotice('CSV를 내려받았습니다. 필터와 사유를 감사 로그에 기록했습니다.'); },
      onError: (error) => setExportNotice(error.message) });
  }

  if (!allowed) return <section role="alert" className="rounded-xl border bg-white p-6"><h1 className="text-xl font-semibold">정산을 조회할 권한이 없습니다</h1><p className="mt-2 text-gray-600">재무 권한이 있는 계정으로 확인해주세요.</p></section>;
  return <TooltipProvider delayDuration={150}><section className="space-y-5" aria-label="판매·정산">
    <header className="flex items-center gap-1"><h1 className="text-2xl font-semibold">판매·정산</h1>
      <SettlementHelp label="판매·정산">공연과 회차를 선택해 판매 금액, 환불, 결제사 지급 내역을 확인합니다. 모든 시각은 한국 시간입니다.</SettlementHelp></header>
    <form onSubmit={(event) => { event.preventDefault(); read(); }} className="space-y-4 rounded-xl border bg-card p-4">
      <SettlementHeading title="조회 조건" help="공연 누적은 판매 시작부터 기준 시각까지, 기간별 조회는 선택한 기간 중 결제와 환불을 집계합니다. 결제사 자료의 날짜는 지급일 또는 매출일 기준입니다." />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {!context && <label className="space-y-1 text-sm">공연 ID<Input aria-label="공연 ID" value={form.eventId} onChange={(event) => setForm({ ...form, eventId: event.target.value })} /></label>}
        <label className="space-y-1 text-sm">조회 방식<select aria-label="조회 방식" className={inputStyle} value={form.dateBasis} onChange={(event) => setForm({ ...form, dateBasis: event.target.value as FinanceLedgerQuery['dateBasis'] })}>
          <option value="event_total">{labels.event_total}</option><option value="activity">{labels.activity}</option></select></label>
        {form.dateBasis === 'activity' && <>
          <label className="space-y-1 text-sm">시작일<Input type="date" aria-label="조회 시작일" value={form.dateFrom} onChange={(event) => setForm({ ...form, dateFrom: event.target.value })} /></label>
          <label className="space-y-1 text-sm">종료일<Input type="date" aria-label="조회 종료일" value={form.dateTo} onChange={(event) => setForm({ ...form, dateTo: event.target.value })} /></label>
        </>}
        <label className="space-y-1 text-sm sm:col-span-2 xl:col-span-2">기준 시각 · 한국 시간
          <div className="flex flex-wrap gap-2"><Input type="datetime-local" step="1" aria-label="기준 시각" className="min-w-0 flex-1" value={form.asOfLocal} onChange={(event) => setForm({ ...form, asOfLocal: event.target.value.length === 16 ? `${event.target.value}:00` : event.target.value })} />
            <Button type="button" variant="outline" onClick={() => setForm({ ...form, asOfLocal: formatAdminKstDateTime(new Date().toISOString()) })}>현재 시각</Button></div></label>
      </div>
      <div className="flex items-center gap-1 text-sm"><button type="button" aria-expanded={showProviderDates} className="py-1 font-medium" onClick={() => setShowProviderDates(!showProviderDates)}>
        <span aria-hidden="true">{showProviderDates ? '▾ ' : '▸ '}</span>결제사 조회 기간 설정</button>
        <SettlementHelp label="결제사 조회 기간">결제사 자료를 조회할 때만 적용합니다. 판매가 발생한 정산 매출일 또는 결제사가 대금을 지급하는 정산 지급일을 선택하세요.</SettlementHelp></div>
      {showProviderDates && <div className="mt-2 grid gap-3 sm:grid-cols-3">
        {form.dateBasis === 'event_total' ? <>
          <label className="space-y-1">결제사 시작일<Input type="date" value={form.dateFrom} onChange={(event) => setForm({ ...form, dateFrom: event.target.value })} /></label>
          <label className="space-y-1">결제사 종료일<Input type="date" value={form.dateTo} onChange={(event) => setForm({ ...form, dateTo: event.target.value })} /></label>
        </> : <p className="self-center sm:col-span-2">{form.dateFrom} ~ {form.dateTo}</p>}
        <label className="space-y-1 text-sm">결제사 날짜 기준<select aria-label="결제사 날짜 기준" className={inputStyle} value={form.providerDateBasis} onChange={(event) => setForm({ ...form, providerDateBasis: event.target.value as FinanceLedgerQuery['providerDateBasis'] })}>
          <option value="paidOutDate">정산 지급일</option><option value="soldDate">정산 매출일</option></select></label>
      </div>}
      <div className="flex flex-wrap items-center gap-3"><Button type="submit" disabled={loading || !current.eventId}>판매 조회</Button>
        <Button type="button" variant="outline" disabled={loading || !current.eventId} onClick={() => read(true)}>결제사 지급 내역까지 조회</Button><span className="text-sm text-gray-500">모든 날짜는 한국 시간(KST)입니다. 결제사 자료는 한 번에 최대 31일까지 조회합니다.</span></div>
      {validation && <p role="alert" className="text-sm text-red-700">{validation}</p>}
    </form>
    {!applied || !unchanged ? <StateMessage>{applied ? '조회 조건이 변경되었습니다. 다시 조회하면 새 조건의 금액을 확인할 수 있습니다.' : '공연과 조회 조건을 선택한 뒤 판매 조회를 눌러주세요.'}</StateMessage>
      : loading ? <StateMessage>{paused ? '연결 복구를 기다리고 있습니다. 연결되면 원장을 다시 조회합니다.' : '판매 내역을 조회하고 있습니다.'}</StateMessage>
      : failed ? <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">판매 조회에 실패했습니다. 판매 조회 버튼으로 다시 시도해주세요. 금액은 확인되지 않았습니다.</div>
      : ledger && <>
        <div className="text-sm text-muted-foreground"><p className="font-semibold text-foreground">{ledger.performanceTitle} · {ledger.query.showtimeId ? '선택 회차' : '전체 회차'}</p>
          <p>{ledger.query.dateBasis === 'activity' ? `${ledger.query.dateFrom} ~ ${ledger.query.dateTo}` : '판매 시작부터'} · 기준 {dateTime(ledger.sales.asOf)}</p></div>
        <SettlementSalesReport key={JSON.stringify(ledger.query)} ledger={ledger} />
        <ProviderEvidence ledger={ledger} />
        <section className="space-y-3 rounded-xl border bg-card p-4" aria-label="CSV 내려받기">
          <SettlementHeading title="CSV 내려받기" help="판매 요약은 결제·환불 CSV에서 한 결제당 한 행으로 확인합니다. 티켓 파일은 한 좌석, 지급 파일은 결제사 거래 한 건이 한 행입니다. 첫 줄의 조회 조건과 빈 금액은 합산에서 제외하세요." />
          <p className="text-sm text-muted-foreground">화면과 같은 공연·회차·기준 시각을 사용합니다. 주문 내역에서 선택한 표시 필터와 관계없이 전체 조회 범위를 내려받습니다.</p>
          <label className="block space-y-1 text-sm">자료 종류<select aria-label="자료 종류" className={inputStyle} value={dataset} onChange={(event) => setDataset(event.target.value as typeof dataset)}>{Object.entries(datasetLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
          <label className="block space-y-1 text-sm">내보내기 사유<Textarea aria-label="내보내기 사유" value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} placeholder="예: 9월 승인·취소와 정산 지급 자료 대조" /></label>
          <Button disabled={!canExport} onClick={exportCsv}>{exportMutation.isPending ? 'CSV 생성 중' : datasetLabels[dataset]}</Button>
          {dataset === 'provider' && !['ready', 'empty'].includes(ledger.provider.status) && <p className="text-sm text-amber-800">결제사 자료를 모두 조회한 뒤 내보낼 수 있습니다.</p>}
          {exportNotice && <p role="status" className="text-sm">{exportNotice}</p>}
        </section>
      </>}
  </section></TooltipProvider>;
}

function ProviderEvidence({ ledger }: { ledger: FinanceLedger }) {
  const totals = new Map<string, { amount: number; fee: number; payout: number }>();
  for (const row of ledger.provider.rows) {
    const sum = totals.get(row.currency) ?? { amount: 0, fee: 0, payout: 0 };
    sum.amount += row.amountMinor; sum.fee += row.feeMinor; sum.payout += row.payoutMinor; totals.set(row.currency, sum);
  }
  return <section className="space-y-3 rounded-xl border bg-card p-4" aria-label="결제사 지급 내역">
    <SettlementHeading title="결제사 지급 내역" help="결제사가 정산한 거래 금액에서 결제사 수수료 등 차감액을 뺀 지급액입니다. 고객이 부담한 예매 수수료와 구분합니다. 통장 입금액은 은행 거래 내역으로, 주최사 지급액은 계약의 배분 기준으로 확인합니다." />
    <p className="text-sm text-muted-foreground">토스 수수료 등을 차감한 뒤 결제사가 지급하는 금액입니다. {ledger.query.dateFrom} ~ {ledger.query.dateTo} · {ledger.provider.dateBasis === 'paidOutDate' ? '정산 지급일' : '정산 매출일'} 기준 · 선택한 공연·회차</p>
    {ledger.provider.status === 'not_queried' ? <p className="text-sm text-gray-600">결제사 자료 미조회 · 결제사 지급 내역까지 조회를 눌러주세요.</p>
      : ledger.provider.status === 'failed' ? <p role="alert" className="text-sm text-red-800">결제사 자료 조회 실패 · 지급액 확인이 필요합니다.</p>
      : ledger.provider.status === 'empty' ? <p className="text-sm text-gray-600">조회 완료 · 이 기간의 결제사 지급 내역 0건</p> : <>
        {ledger.provider.status === 'partial' && <p role="alert" className="text-sm text-amber-800">일부 결제사 자료 조회 실패 · 아래 금액은 조회된 자료만 포함합니다.</p>}
        <div className="grid gap-3 sm:grid-cols-2">{[...totals].map(([currency, total]) => <dl key={currency} className="space-y-1 rounded-lg bg-gray-50 p-3 text-sm"><dt className="font-semibold">{currency} 정산 자료</dt><dd>정산 대상 금액 {money(total.amount, currency)}</dd><dd>{labels.deduction} {money(total.fee, currency)}</dd><dd className="font-semibold">{ledger.provider.status === 'partial' ? '조회된 지급액 소계' : labels.payout} {money(total.payout, currency)}</dd></dl>)}</div>
        <details className="text-sm"><summary className="cursor-pointer py-2 font-medium">정산 거래 {ledger.provider.rows.length}건 보기</summary><ul className="space-y-3">{ledger.provider.rows.map((row) => <li key={row.transactionKey} className="rounded-lg border p-3"><p>{row.reservationNumber} · {money(row.amountMinor, row.currency)} → 지급 {money(row.payoutMinor, row.currency)}</p><p className="text-gray-600">매출일 {row.soldDate} / 지급일 {row.paidOutDate} KST</p><p className="break-all text-xs text-gray-500">거래 {row.transactionKey}</p></li>)}</ul></details>
      </>}
    {ledger.provider.scopes.filter((scope) => scope.status === 'failed').map((scope) => <p key={scope.scope} className="text-sm text-red-800">{scope.scope}: {scope.message}</p>)}
    {ledger.provider.observedAt && <p className="text-xs text-gray-500">결제사 조회 {dateTime(ledger.provider.observedAt)}</p>}
    <p className="border-t pt-2 text-sm text-muted-foreground">통장 입금액 · 은행 내역 확인 필요<br />주최사 지급액 · 정산 계약 확인 필요</p>
  </section>;
}

function StateMessage({ children }: { children: React.ReactNode }) { return <p role="status" className="rounded-xl border bg-white p-5 text-sm leading-6 text-gray-600">{children}</p>; }

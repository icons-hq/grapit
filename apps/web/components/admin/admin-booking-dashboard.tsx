'use client';

import { useState, useEffect } from 'react';
import { Banknote, Clock3, RotateCcw, TicketCheck } from 'lucide-react';
import { toast } from 'sonner';
import { useAdminEventContext } from './admin-event-context';
import { AdminPageHeader } from './admin-page-header';
import { useAuthStore } from '@/stores/use-auth-store';
import { resolveAdminCapabilitySnapshot } from '@grabit/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { AdminStatCard } from '@/components/admin/admin-stat-card';
import { AdminBookingTable } from '@/components/admin/admin-booking-table';
import {
  AdminBookingDetailModal,
  type AdminRefundRequestOptions,
} from '@/components/admin/admin-booking-detail-modal';
import { ReservationExportPanel } from '@/components/admin/reservation-export-panel';
import { useAdminBookings, useAdminRefund } from '@/hooks/use-reservations';
import { useAdminPerformanceDetail, useAdminPerformances } from '@/hooks/use-admin';
import type {
  AdminBookingFunnelStatus,
  AdminBookingTierStats,
  BookingStats,
  PaymentStatus,
} from '@grabit/shared';

const FUNNEL_STATUS_OPTIONS = [
  { value: 'all', label: '전체 예매 상태' },
  { value: 'SOLD', label: '판매 완료' },
  { value: 'PAYMENT_PENDING', label: '결제 대기' },
  { value: 'PAYMENT_PROCESSING', label: '결제 확인 중' },
  { value: 'PAYMENT_FAILED', label: '결제 실패/만료' },
  { value: 'CANCEL_PROCESSING', label: '취소/환불 처리 중' },
  { value: 'PARTIAL_CANCELLED', label: '부분 취소' },
  { value: 'CANCELLED', label: '취소 완료' },
] as const satisfies ReadonlyArray<{
  value: AdminBookingFunnelStatus | 'all';
  label: string;
}>;

const PAYMENT_STATUS_OPTIONS = [
  { value: 'all', label: '전체 결제 상태' },
  { value: 'READY', label: '결제 준비' },
  { value: 'IN_PROGRESS', label: '결제 진행 중' },
  { value: 'DONE', label: '결제 완료' },
  { value: 'CANCELED', label: '결제 취소' },
  { value: 'PARTIAL_CANCELED', label: '부분 환불 완료' },
  { value: 'ABORTED', label: '결제 중단' },
  { value: 'EXPIRED', label: '결제 만료' },
] as const satisfies ReadonlyArray<{
  value: PaymentStatus | 'all';
  label: string;
}>;

const PAYMENT_METHOD_OPTIONS = [
  { value: 'all', label: '전체 결제수단' },
  { value: 'CARD', label: '카드' },
  { value: 'TRANSFER', label: '계좌이체' },
  { value: 'VIRTUAL_ACCOUNT', label: '가상계좌' },
  { value: 'MOBILE_PHONE', label: '휴대폰' },
  { value: 'FOREIGN_EASY_PAY', label: '해외 간편결제' },
  { value: 'SIMPLE_PAY', label: '국내 간편결제' },
] as const;

const AUDIENCE_REGION_OPTIONS = [
  { value: 'all', label: '전체 지역' },
  { value: 'domestic', label: '국내' },
  { value: 'overseas', label: '해외' },
] as const;

const PAGE_SIZE = 20;

const PAYMENT_FAILURE_BREAKDOWN_ITEMS = [
  ['localDeadlineExpiredCount', '내부 시간 만료'],
  ['providerExpiredCount', 'Toss 만료'],
  ['providerAbortedCount', 'Toss 실패/중단'],
  ['buyerCancelledBeforeConfirmCount', '승인 전 취소'],
  ['unreconciledProviderExpiredCount', 'Toss 만료 수신/미반영'],
  ['compensatedCancelCount', '자동 취소 보상'],
  ['otherPaymentFailureCount', '원인 확인 필요'],
] as const satisfies ReadonlyArray<readonly [keyof BookingStats, string]>;

function formatDateTime(dateString: string): string {
  const date = new Date(dateString);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const h = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  return `${y}.${m}.${d} ${h}:${min}`;
}

function PaymentFailureBreakdown({ stats }: { stats?: BookingStats }) {
  const items = PAYMENT_FAILURE_BREAKDOWN_ITEMS
    .map(([key, label]) => ({
      label,
      value: Number(stats?.[key] ?? 0),
    }))
    .filter((item) => item.value > 0);

  const wallet = stats?.walletRecovery;
  if (items.length === 0 && !wallet?.delayedOrders && !wallet?.expiredGroups) {
    return null;
  }

  return (
    <div className="mt-4 rounded-lg border border-[#E5E7EB] bg-white px-4 py-3 shadow-sm">
      <p className="text-sm font-semibold text-gray-900">실패/만료 분석</p>
      {wallet && <div className="mt-2 space-y-1 text-sm">
        <p>해외 지갑 30분 이상 확인 중 {wallet.delayedOrders}건</p>
        {wallet.expiredGroups > 0 && <p>만료 후 동일 회차 재예매 · 만료 {wallet.expiredGroups} / 재시도 {wallet.retriedGroups}
          {' / 현재 확정 '}{wallet.rebookedGroups} ({Math.round(100 * wallet.rebookedGroups / wallet.expiredGroups)}%)
          <span className="block text-xs text-muted-foreground">구매자·회차별 집계. 추가 구매는 원 티켓별로 집계합니다.</span>
        </p>}
        {wallet.expiredOrders > 0 && <p className="text-xs text-muted-foreground">
          만료 주문 {wallet.expiredOrders}건의 브라우저 기록 · 결제창 호출 전 {wallet.beforeSdk} · 닫힘 응답 {wallet.sdkDismissed}
          {' · 결제창 오류 '}{wallet.sdkRejected} · 요청 응답 유실 {wallet.branchUnknown}
          {' · 기록 없음 '}{wallet.expiredOrders - wallet.beforeSdk - wallet.sdkDismissed - wallet.sdkRejected - wallet.branchUnknown}
        </p>}
      </div>}
      <div className="mt-2 flex flex-wrap gap-2">
        {items.map((item) => (
          <span
            key={item.label}
            className="inline-flex items-center rounded border border-[#E5E7EB] bg-[#F8FAFC] px-2.5 py-1 text-xs font-medium text-[#334155]"
          >
            {item.label} {item.value.toLocaleString('ko-KR')}
          </span>
        ))}
      </div>
    </div>
  );
}

function formatWon(amount: number): string {
  return `${amount.toLocaleString('ko-KR')}원`;
}

const REFUND_RESULT_UNKNOWN_MESSAGE =
  '환불 요청 결과를 확인하지 못했습니다. 예매 상세에서 환불 상태를 확인한 뒤 다시 시도해주세요.';

/** ApiClientError (and its test doubles) carry the HTTP status of a server answer. */
function hasServerStatus(error: unknown): error is Error & { statusCode: number } {
  return error instanceof Error
    && typeof (error as { statusCode?: unknown }).statusCode === 'number';
}

function formatSeats(count: number): string {
  return `${count.toLocaleString('ko-KR')}석`;
}

export function AdminBookingDashboard() {
  const authUser = useAuthStore((state) => state.user);
  const permissions = resolveAdminCapabilitySnapshot(authUser);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [seatQuery, setSeatQuery] = useState('');
  const [debouncedSeatQuery, setDebouncedSeatQuery] = useState('');
  const context = useAdminEventContext();
  const [localPerformanceId, setLocalPerformanceId] = useState('all');
  const [localShowtimeId, setLocalShowtimeId] = useState('all');
  const performanceId = context ? context.performanceId || 'all' : localPerformanceId;
  const showtimeId = context ? context.showtimeId || 'all' : localShowtimeId;
  const setPerformanceId = (id: string) => context ? context.selectPerformance(id === 'all' ? '' : id) : setLocalPerformanceId(id);
  const setShowtimeId = (id: string) => context ? context.selectShowtime(id === 'all' ? '' : id) : setLocalShowtimeId(id);
  const bookingId = context?.bookingId ?? null;
  const [seatTier, setSeatTier] = useState('all');
  const [floorKey, setFloorKey] = useState('all');
  const [funnelStatus, setFunnelStatus] =
    useState<AdminBookingFunnelStatus | 'all'>('all');
  const [paymentStatus, setPaymentStatus] = useState<PaymentStatus | 'all'>(
    'all',
  );
  const [paymentMethod, setPaymentMethod] = useState('all');
  const [audienceRegion, setAudienceRegion] = useState<
    'domestic' | 'overseas' | 'all'
  >('all');
  const [page, setPage] = useState(1);
  const [selectedBookingId, setSelectedBookingId] = useState<string | null>(
    bookingId,
  );
  const [detailOpen, setDetailOpen] = useState(Boolean(bookingId));
  const [detailSessionKey, setDetailSessionKey] = useState(0);
  const eventScope = `${performanceId}:${showtimeId}`;
  const [filterScope, setFilterScope] = useState(eventScope);
  if (filterScope !== eventScope) {
    setFilterScope(eventScope);
    setSeatTier('all');
    setFloorKey('all');
    setSeatQuery('');
    setDebouncedSeatQuery('');
    setPage(1);
    setSelectedBookingId(bookingId);
    setDetailOpen(Boolean(bookingId));
  }
  useEffect(() => {
    if (bookingId) { setSelectedBookingId(bookingId); setDetailOpen(true); }
  }, [bookingId]);

  // Debounce search input by 300ms
  useEffect(() => {
    if (search === debouncedSearch) {
      return;
    }

    const timer = setTimeout(() => {
      setDebouncedSearch(search);
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [search, debouncedSearch]);

  useEffect(() => {
    if (seatQuery === debouncedSeatQuery) {
      return;
    }

    const timer = setTimeout(() => {
      setDebouncedSeatQuery(seatQuery);
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [seatQuery, debouncedSeatQuery]);

  const {
    data: performanceList,
    isLoading: isPerformanceListLoading,
    isError: isPerformanceListError,
  } = useAdminPerformances({ page: 1, limit: 200 });
  const {
    data: selectedPerformance,
    isLoading: isPerformanceDetailLoading,
    isError: isPerformanceDetailError,
  } = useAdminPerformanceDetail(
    performanceId !== 'all' ? performanceId : '',
  );

  const { data, isLoading, isFetching, isError, error, refetch } = useAdminBookings({
    performanceId: performanceId !== 'all' ? performanceId : undefined,
    showtimeId: showtimeId !== 'all' ? showtimeId : undefined,
    funnelStatus,
    paymentStatus,
    paymentMethod,
    audienceRegion,
    seatTier: seatTier !== 'all' ? seatTier : undefined,
    floorKey: floorKey !== 'all' ? floorKey : undefined,
    seatQuery: debouncedSeatQuery.trim() || undefined,
    search: debouncedSearch.trim() || undefined,
    page,
  });

  const refundMutation = useAdminRefund();

  function handleBookingDetailOpen(id: string) {
    setSelectedBookingId(id);
    setDetailSessionKey((current) => current + 1);
    setDetailOpen(true);
  }

  function handleRefund(
    id: string,
    reason: string,
    options: AdminRefundRequestOptions,
  ) {
    refundMutation.mutate(
      { id, reason, ...options },
      {
        onSuccess: (result) => {
          // The server reports what the PG actually did. Only a completed
          // cancel is a refund completion; keep the modal open on failures.
          switch (result.outcome) {
            case 'completed':
              toast.success(result.message);
              setDetailOpen(false);
              return;
            case 'processing':
              toast.warning(result.message);
              setDetailOpen(false);
              return;
            default:
              toast.error(result.message);
          }
        },
        onError: (error) => {
          // Only a server answer that says nothing happened (4xx, or 503: the PG could not be
          // queried and nothing changed) is shown as is. A network failure or any other 5xx
          // (an unhandled 500, a 502/504/524 from the proxy) may have come after the PG call, so
          // it is reported as an unknown result, never as "not refunded". The modal stays open.
          toast.error(
            hasServerStatus(error)
              && error.message
              && (error.statusCode < 500 || error.statusCode === 503)
              ? error.message
              : REFUND_RESULT_UNKNOWN_MESSAGE,
          );
        },
      },
    );
  }

  const stats = data?.stats;
  const tierStats = data?.tierStats ?? [];
  const bookings = data?.bookings ?? [];
  const total = data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const processingCount =
    (stats?.pendingPaymentCount ?? 0)
    + (stats?.paymentProcessingCount ?? 0)
    + (stats?.cancelProcessingCount ?? 0);
  const completedCancelCount =
    (stats?.cancelledCount ?? 0) + (stats?.partialCancelledCount ?? 0);
  const totalSoldSeats = tierStats.reduce((sum, tier) => sum + tier.soldSeats, 0);
  const performanceOptions = [
    {
      value: 'all',
      label: isPerformanceListError
        ? '공연 옵션 로드 실패'
        : isPerformanceListLoading
          ? '공연 불러오는 중'
          : '전체 공연',
    },
    ...(performanceList?.data ?? []).map((performance) => ({
      value: performance.id,
      label: performance.title,
    })),
  ];
  const showtimeOptions = [
    {
      value: 'all',
      label: performanceId !== 'all' && isPerformanceDetailError
        ? '회차 옵션 로드 실패'
        : performanceId !== 'all' && isPerformanceDetailLoading
          ? '회차 불러오는 중'
          : '전체 회차',
    },
    ...(selectedPerformance?.showtimes ?? []).map((showtime) => ({
      value: showtime.id,
      label: formatDateTime(showtime.dateTime),
    })),
  ];
  const seatTierOptions = [
    {
      value: 'all',
      label: performanceId !== 'all' && isPerformanceDetailError
        ? '등급 옵션 로드 실패'
        : performanceId !== 'all' && isPerformanceDetailLoading
          ? '등급 불러오는 중'
          : '전체 등급',
    },
    ...(selectedPerformance?.priceTiers ?? []).map((tier) => ({
      value: tier.tierName,
      label: tier.tierName,
    })),
  ];
  const floorOptions = [
    {
      value: 'all',
      label: performanceId !== 'all' && isPerformanceDetailError
        ? '층 옵션 로드 실패'
        : performanceId !== 'all' && isPerformanceDetailLoading
          ? '층 불러오는 중'
          : '전체 층',
    },
    ...(selectedPerformance?.seatMaps ?? []).map((seatMap) => ({
      value: seatMap.floorKey,
      label: seatMap.floorLabel,
    })),
  ];
  const activeManifestContext = performanceId !== 'all' && showtimeId !== 'all'
    ? {
        performanceLabel:
          performanceOptions.find((option) => option.value === performanceId)?.label
          ?? performanceId,
        showtimeId,
        showtimeLabel:
          showtimeOptions.find((option) => option.value === showtimeId)?.label
          ?? showtimeId,
      }
    : undefined;

  // A 503 means the server stopped a too-broad aggregate (statement timeout);
  // its message tells the operator how to narrow the range with the filters
  // above, so the header and filters stay in place and only the results area
  // shows the error.
  const listErrorHint = hasServerStatus(error) && error.statusCode === 503
    ? error.message
    : null;

  return (
    <div className="admin-booking-workspace">
      <AdminPageHeader title="예매·취소" description="예매를 검색해 결제, 좌석, 환불 상태를 확인하세요. 예매 행을 누르면 상세 내역이 열립니다." />

      {/* Search + filter */}
      <div className="admin-panel mt-5 grid gap-4 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <label className="flex flex-col gap-2 text-sm font-medium">예매 검색<Input
          type="search"
          placeholder="예매번호, 이름, 이메일, 전화번호로 검색"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-full"
          aria-label="예매 검색"
        /></label>
        <div className="grid w-full grid-cols-2 gap-3">
          {!context && <><SelectFilter
            id="admin-booking-performance"
            label="공연"
            value={performanceId}
            options={performanceOptions}
            disabled={isPerformanceListLoading || isPerformanceListError}
            onValueChange={(value) => {
              setPerformanceId(value);
              if (!context) setShowtimeId('all');
              setSeatTier('all');
              setFloorKey('all');
              setPage(1);
            }}
          />
          <SelectFilter
            id="admin-booking-showtime"
            label="회차"
            value={showtimeId}
            options={showtimeOptions}
            disabled={performanceId === 'all' || isPerformanceDetailLoading || isPerformanceDetailError}
            onValueChange={(value) => {
              setShowtimeId(value);
              setPage(1);
            }}
          />
          </>}          <SelectFilter
            id="admin-booking-funnel-status"
            label="예매 상태"
            value={funnelStatus}
            options={FUNNEL_STATUS_OPTIONS}
            onValueChange={(value) => {
              setFunnelStatus(value as AdminBookingFunnelStatus | 'all');
              setPage(1);
            }}
          />
          <SelectFilter
            id="admin-booking-payment-status"
            label="결제 상태"
            value={paymentStatus}
            options={PAYMENT_STATUS_OPTIONS}
            onValueChange={(value) => {
              setPaymentStatus(value as PaymentStatus | 'all');
              setPage(1);
            }}
          />
        </div>
        <p className="text-xs text-muted-foreground lg:col-span-2">공연명, 좌석, 결제사 주문번호, 회원 ID로도 검색할 수 있습니다.</p>
        <div className="flex flex-col items-start gap-3 sm:flex-row lg:col-span-2"><details className="admin-disclosure w-full flex-1"><summary>상세 검색 · 좌석, 결제수단, 국내·해외</summary><div className="admin-disclosure-body grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
<SelectFilter
            id="admin-booking-seat-tier"
            label="좌석 등급"
            value={seatTier}
            options={seatTierOptions}
            disabled={performanceId === 'all' || isPerformanceDetailLoading || isPerformanceDetailError}
            onValueChange={(value) => {
              setSeatTier(value);
              setPage(1);
            }}
          />
          <SelectFilter
            id="admin-booking-floor"
            label="층"
            value={floorKey}
            options={floorOptions}
            disabled={performanceId === 'all' || isPerformanceDetailLoading || isPerformanceDetailError}
            onValueChange={(value) => {
              setFloorKey(value);
              setPage(1);
            }}
          />
          <SelectFilter
            id="admin-booking-payment-method"
            label="결제 수단"
            value={paymentMethod}
            options={PAYMENT_METHOD_OPTIONS}
            onValueChange={(value) => {
              setPaymentMethod(value);
              setPage(1);
            }}
          />
          <SelectFilter
            id="admin-booking-audience-region"
            label="국내/해외"
            value={audienceRegion}
            options={AUDIENCE_REGION_OPTIONS}
            onValueChange={(value) => {
              setAudienceRegion(value as 'domestic' | 'overseas' | 'all');
              setPage(1);
            }}
          />
        <Input
          type="search"
          placeholder="좌석만 검색"
          value={seatQuery}
          onChange={(e) => setSeatQuery(e.target.value)}
          className="w-full lg:max-w-[240px]"
          aria-label="좌석 검색"
        />
        </div></details>
        <div><Button variant="outline" size="sm" onClick={() => { setSearch(''); setDebouncedSearch(''); setSeatQuery(''); setDebouncedSeatQuery(''); setSeatTier('all'); setFloorKey('all'); setFunnelStatus('all'); setPaymentStatus('all'); setPaymentMethod('all'); setAudienceRegion('all'); setPage(1); }}>검색 조건 초기화</Button></div></div>
      </div>

      {/* Booking table */}


      {isError ? (
        <section
          role="alert"
          aria-label="예매 조회 오류"
          className="mt-5 space-y-3 rounded-lg border border-[#F3C8C8] bg-[#FEF2F2] p-4"
        >
          <p className="text-sm font-semibold text-[#C62828]">
            예매를 조회하지 못했습니다. 현재 건수와 금액은 확인되지 않았습니다.
          </p>
          {listErrorHint && <p className="text-sm text-gray-700">{listErrorHint}</p>}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isFetching}
            onClick={() => void refetch()}
          >
            {isFetching ? '다시 조회 중...' : '다시 조회'}
          </Button>
        </section>
      ) : (
        <>
          <p className="mt-5 text-sm text-muted-foreground" aria-live="polite">
            {isLoading ? '예매를 조회하고 있습니다.' : (
              <>
                {`검색 결과 ${total.toLocaleString('ko-KR')}건`}
                <span className="ml-2 text-xs">
                  · 건수와 통계는 같은 조건에서 최대 30초 전 집계를 재사용합니다.
                </span>
              </>
            )}
          </p>
          <div className="mt-3">
            <AdminBookingTable
              bookings={bookings}
              isLoading={isLoading}
              onRowClick={handleBookingDetailOpen}
            />
          </div>
        </>
      )}

      {!isError && total > PAGE_SIZE && (
        <div className="mt-4 flex items-center justify-end gap-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={page <= 1 || isLoading}
            onClick={() => setPage((current) => Math.max(1, current - 1))}
          >
            이전
          </Button>
          <span className="text-sm text-gray-600">
            {page.toLocaleString('ko-KR')} / {totalPages.toLocaleString('ko-KR')}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={page >= totalPages || isLoading}
            onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
          >
            다음
          </Button>
        </div>
      )}

      <details className="admin-disclosure mt-6"><summary>좌석 등급별 통계와 결제 실패 분석</summary><div className="admin-disclosure-body">
      {/* Stats cards */}
      {isError ? <p className="text-sm text-muted-foreground">예매를 조회하지 못해 통계를 표시하지 않습니다.</p> : isLoading && !data ? <p role="status">선택한 범위의 예매를 조회하고 있습니다.</p> : <>
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <AdminStatCard
          icon={TicketCheck}
          label="판매 좌석"
          value={totalSoldSeats}
          format="seats"
        />
        <AdminStatCard
          icon={Clock3}
          label="결제/취소 진행"
          value={processingCount}
          format="count"
        />
        <AdminStatCard
          icon={RotateCcw}
          label="취소 완료"
          value={completedCancelCount}
          format="count"
        />
        <AdminStatCard
          icon={Banknote}
          label="판매 매출"
          value={stats?.completedRevenue ?? 0}
          format="currency"
        />
      </div>

      </>}

{!isError && <><PaymentFailureBreakdown stats={stats} /><TierStatsTable tierStats={tierStats} /></>}</div></details>
      {(permissions.superuser || permissions.capabilities.includes('reservations.export_raw')) && <details className="admin-disclosure mt-3"><summary>예매 명단 내려받기</summary><div className="admin-disclosure-body"><ReservationExportPanel activeManifestContext={activeManifestContext} /></div></details>}

      {/* Detail modal */}
      <AdminBookingDetailModal
        key={detailSessionKey}
        open={detailOpen}
        onOpenChange={(open) => {
          setDetailOpen(open);
        }}
        bookingId={selectedBookingId}
        onRefund={handleRefund}
        isRefunding={refundMutation.isPending}
      />
    </div>
  );
}

function TierStatsTable({ tierStats }: { tierStats: AdminBookingTierStats[] }) {
  return (
    <div className="rounded-lg bg-white shadow-sm">
      <div className="border-b px-4 py-3">
        <h2 className="text-base font-semibold text-gray-900">
          등급별 좌석 통계
        </h2>
      </div>
      <Table aria-label="좌석 등급별 통계">
        <TableHeader>
          <TableRow className="bg-[#F5F5F7]">
            <TableHead scope="col" className="text-sm font-semibold text-gray-600">
              등급
            </TableHead>
            <TableHead scope="col" className="text-sm font-semibold text-gray-600">
              판매
            </TableHead>
            <TableHead scope="col" className="text-sm font-semibold text-gray-600">
              매출
            </TableHead>
            <TableHead scope="col" className="text-sm font-semibold text-gray-600">
              평균단가
            </TableHead>
            <TableHead scope="col" className="text-sm font-semibold text-gray-600">
              잔여
            </TableHead>
            <TableHead scope="col" className="text-sm font-semibold text-gray-600">
              판매율
            </TableHead>
            <TableHead scope="col" className="text-sm font-semibold text-gray-600">
              취소
            </TableHead>
            <TableHead scope="col" className="text-sm font-semibold text-gray-600">
              입장
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {tierStats.length === 0 && (
            <TableRow>
              <TableCell colSpan={8} className="py-8 text-center text-sm text-gray-600">
                등급별 좌석 통계가 없습니다
              </TableCell>
            </TableRow>
          )}
          {tierStats.map((tier) => (
            <TableRow key={`${tier.tierName}-${tier.price}`}>
              <TableCell className="font-semibold text-gray-900">
                {tier.tierName}
              </TableCell>
              <TableCell>{formatSeats(tier.soldSeats)}</TableCell>
              <TableCell>{formatWon(tier.activeRevenue)}</TableCell>
              <TableCell>{formatWon(tier.averageTicketAmount)}</TableCell>
              <TableCell>
                {tier.remainingSeats === null ? '-' : formatSeats(tier.remainingSeats)}
              </TableCell>
              <TableCell>
                {tier.sellThroughRate === null ? '-' : `${tier.sellThroughRate}%`}
              </TableCell>
              <TableCell>
                처리중 {tier.cancelProcessingSeats.toLocaleString('ko-KR')} / 취소{' '}
                {tier.cancelledSeats.toLocaleString('ko-KR')}
              </TableCell>
              <TableCell>{formatSeats(tier.enteredSeats)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

interface SelectFilterProps {
  id: string;
  label: string;
  value: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  disabled?: boolean;
  onValueChange: (value: string) => void;
}

function SelectFilter({
  id,
  label,
  value,
  options,
  disabled = false,
  onValueChange,
}: SelectFilterProps) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-xs font-semibold text-gray-600">
        {label}
      </label>
      <Select value={value} onValueChange={onValueChange} disabled={disabled}>
        <SelectTrigger id={id} aria-label={label} className="h-10 w-full lg:w-40">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((opt) => (
            <SelectItem key={opt.value} value={opt.value}>
              {opt.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

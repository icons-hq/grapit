'use client';

import { createContext, useContext, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { resolveAdminCapabilitySnapshot, SEAT_OPERATION_CAPABILITIES, type AdminCapability } from '@grabit/shared';
import { useAuthStore } from '@/stores/use-auth-store';
import { useAdminPerformanceDetail, useAdminPerformances } from '@/hooks/use-admin';
import { formatAdminKstDateTime } from '@/lib/admin-datetime';
import { cn } from '@/lib/cn';

type EventContextValue = {
  performanceId: string;
  performanceTitle: string | null;
  showtimeId: string;
  bookingId: string | null;
  invalidShowtime: boolean;
  selectPerformance: (id: string) => void;
  selectShowtime: (id: string) => void;
  href: (path: string) => string;
};
const EventContext = createContext<EventContextValue | null>(null);

export function useAdminEventContext() {
  return useContext(EventContext);
}

export function AdminEventContextProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const params = useSearchParams();
  const router = useRouter();
  const routeId = pathname.match(/^\/admin\/performances\/([\da-f-]{36})(?:\/|$)/)?.[1];
  const requestedPerformanceId = routeId ?? params.get('performanceId') ?? '';
  const performanceId = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(requestedPerformanceId) ? requestedPerformanceId : '';
  const selectedPerformance = useAdminPerformanceDetail(performanceId);
  const requestedShowtimeId = params.get('showtimeId') ?? '';
  const showtimeId = selectedPerformance.data?.showtimes.some((showtime) => showtime.id === requestedShowtimeId) ? requestedShowtimeId : '';
  const invalidShowtime = Boolean(requestedShowtimeId && selectedPerformance.isSuccess && !showtimeId);
  function replace(nextPerformance: string, nextShowtime: string, changePerformance = false) {
    const query = new URLSearchParams(params.toString());
    if (nextPerformance) query.set('performanceId', nextPerformance); else query.delete('performanceId');
    if (nextShowtime) query.set('showtimeId', nextShowtime); else query.delete('showtimeId');
    query.delete('bookingId');
    let path = pathname;
    if (changePerformance && routeId) {
      path = nextPerformance ? `/admin/performances/${nextPerformance}` : '/admin/performances';
      query.delete('draftId'); query.delete('step');
    }
    router.replace(`${path}${query.size ? `?${query}` : ''}`, { scroll: false });
  }
  function href(path: string) {
    const [base, supplied] = path.split('?');
    if (!/^\/admin\/(performances\/[^/]+|bookings|benefits|operations|seat-operations|field-monitor|settlement|translations)(\/|$)/.test(base)) return path;
    const query = new URLSearchParams(supplied);
    if (performanceId && !query.has('performanceId')) query.set('performanceId', performanceId);
    if (showtimeId && !query.has('showtimeId')) query.set('showtimeId', showtimeId);
    return `${base}${query.size ? `?${query}` : ''}`;
  }
  return <EventContext.Provider value={{ performanceId, performanceTitle: selectedPerformance.data?.title ?? null, showtimeId, invalidShowtime, bookingId: params.get('bookingId'),
    selectPerformance: (id) => replace(id, '', true), selectShowtime: (id) => replace(performanceId, id), href }}>
    {children}
  </EventContext.Provider>;
}

export function AdminEventContextBar() {
  const pathname = usePathname();
  if (!/^\/admin\/(performances\/[^/]+|bookings|benefits|operations|seat-operations|field-monitor|settlement|translations)(\/|$)/.test(pathname)
    || pathname.endsWith('/new')) return null;
  return <EventContextControls />;
}

function EventContextControls() {
  const context = useAdminEventContext();
  const pathname = usePathname();
  const user = useAuthStore((state) => state.user);
  const snapshot = resolveAdminCapabilitySnapshot(user);
  const can = (capability: AdminCapability) => snapshot.superuser || snapshot.capabilities.includes(capability);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const list = useAdminPerformances({ page, limit: 200, ...(search ? { search } : {}) });
  const detail = useAdminPerformanceDetail(context?.performanceId ?? '');
  if (!context || !/^\/admin\/(performances|bookings|benefits|operations|seat-operations|field-monitor|settlement|translations)(\/|$)/.test(pathname)
    || pathname.endsWith('/new')) return null;
  const options: Array<{ id: string; title: string }> = [...(list.data?.data ?? [])];
  if (detail.data && !options.some((item) => item.id === detail.data.id)) options.push(detail.data);
  const tabs: Array<{ label: string; path: string; cap: AdminCapability | readonly AdminCapability[] }> = [
    { label: '준비', path: context.performanceId ? `/admin/performances/${context.performanceId}` : '/admin/performances', cap: 'event.write' },
    { label: '예매·취소', path: '/admin/bookings', cap: 'reservations.read' },
    { label: '고객 문의', path: '/admin/operations', cap: 'support.manage' },
    { label: '좌석', path: '/admin/seat-operations', cap: SEAT_OPERATION_CAPABILITIES },
    { label: '특전', path: '/admin/benefits', cap: 'benefits.manage' },
    { label: '입장 현황', path: '/admin/field-monitor', cap: 'field.scan.verify' },
    { label: '판매·정산', path: '/admin/settlement', cap: 'settlement.export' },
  ];
  return <section aria-label="선택한 공연과 회차" className="admin-panel mb-6 flex flex-col gap-4">
    <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(200px,0.65fr)]">
      <label className="space-y-1 text-sm font-medium text-gray-600">공연
        <select aria-label="업무 공연 선택" value={context.performanceId} onChange={(event) => context.selectPerformance(event.target.value)}
          className="h-11 w-full rounded-lg border border-gray-200 bg-white px-3 text-gray-950" disabled={list.isLoading || list.isError}>
          <option value="">{list.isError ? '공연 목록 조회 실패' : list.isLoading ? '공연 불러오는 중' : '전체 공연'}</option>
          {options.map((event) => <option key={event.id} value={event.id}>{event.title}</option>)}
        </select>
      </label>
      <label className="space-y-1 text-sm font-medium text-gray-600">회차 · 한국 시간
        <select aria-label="업무 회차 선택" value={context.showtimeId} onChange={(event) => context.selectShowtime(event.target.value)}
          className="h-11 w-full rounded-lg border border-gray-200 bg-white px-3 text-gray-950" disabled={!context.performanceId || detail.isLoading || detail.isError}>
          <option value="">{detail.isError ? '회차 조회 실패' : !context.performanceId ? '공연을 먼저 선택하세요' : detail.isLoading ? '회차 불러오는 중' : '전체 회차'}</option>
          {(detail.data?.showtimes ?? []).map((showtime) => <option key={showtime.id} value={showtime.id}>{formatAdminKstDateTime(showtime.dateTime).replace('T', ' ')} (한국 시간)</option>)}
        </select>
      </label>
    </div>
    <details className="text-sm">
      <summary className="cursor-pointer text-muted-foreground">공연 찾기{list.data?.total ? ` · 전체 ${list.data.total.toLocaleString('ko-KR')}개` : ''}</summary>
      <form className="mt-3 flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); setSearch(searchInput.trim()); setPage(1); }}>
        <input type="search" aria-label="전체 공연 이름 검색" placeholder="공연 이름으로 검색" value={searchInput} onChange={(event) => setSearchInput(event.target.value)} className="h-10 min-w-0 flex-1 rounded-md border border-input bg-white px-3" />
        <button type="submit" className="h-10 rounded-md border border-input px-3">검색</button>
        {search && <button type="button" className="h-10 px-2 underline" onClick={() => { setSearchInput(''); setSearch(''); setPage(1); }}>검색 초기화</button>}
      </form>
      {!list.isLoading && !list.isError && list.data?.total === 0 && <p role="status" className="mt-2 text-muted-foreground">검색한 공연이 없습니다. 다른 이름으로 검색해주세요.</p>}
      {(list.data?.totalPages ?? 1) > 1 && <div className="mt-3 flex items-center gap-3">
        <button type="button" aria-label="공연 목록 이전 페이지" disabled={page <= 1 || list.isFetching} onClick={() => setPage((current) => current - 1)} className="disabled:opacity-40">이전</button>
        <span>{page} / {list.data?.totalPages}</span>
        <button type="button" aria-label="공연 목록 다음 페이지" disabled={page >= (list.data?.totalPages ?? 1) || list.isFetching} onClick={() => setPage((current) => current + 1)} className="disabled:opacity-40">다음</button>
      </div>}
    </details>
    {(list.isError || detail.isError) && <button className="text-sm underline" onClick={() => { void list.refetch(); if (context.performanceId) void detail.refetch(); }}>선택 목록 다시 불러오기</button>}
    {context.invalidShowtime && <p role="alert" className="text-sm text-amber-800">이 공연에 속하지 않는 회차입니다. 위에서 회차를 다시 선택해주세요.</p>}
    {context.performanceId && <nav aria-label="공연 업무" className="flex flex-wrap gap-x-5 gap-y-2">
      {tabs.filter((tab) => typeof tab.cap === 'string' ? can(tab.cap) : tab.cap.some(can)).map((tab) => <Link key={tab.label} href={context.href(tab.path)}
        className={cn('border-b-2 pb-2 text-sm font-semibold', pathname === tab.path || (tab.label === '준비' && pathname.startsWith('/admin/performances'))
          ? 'border-violet-600 text-violet-700' : 'border-transparent text-gray-500 hover:text-gray-900')}>{tab.label}</Link>)}
    </nav>}
  </section>;
}

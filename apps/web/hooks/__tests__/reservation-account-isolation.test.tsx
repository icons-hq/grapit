import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useMyReservations, useReservationDetail, useRefundPreview, useCancelReservation } from '../use-reservations';
import { useAuthStore } from '@/stores/use-auth-store';

const get = vi.hoisted(() => vi.fn());
const post = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-client', () => ({ apiClient: { get, post } }));

describe('Buyer reservation cache isolation', () => {
  beforeEach(() => {
    get.mockReset();
    post.mockReset();
    window.history.replaceState({}, '', '/');
    useAuthStore.setState({ user: { id: 'buyer-a' } as never, accessToken: 'test-a' });
  });
  afterEach(() => { focusManager.setFocused(undefined); vi.useRealTimers(); });

  it('refreshes stale ticket benefits on window focus despite the app-wide no-focus-refetch default', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60000, refetchOnWindowFocus: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const active = { id: 'order-a', ticketItems: [{ id: 'seat-a', benefitEntitlements: [{ id: 'benefit-a', state: 'active' }] }] };
    const used = { id: 'order-a', ticketItems: [{ id: 'seat-a', benefitEntitlements: [{ id: 'benefit-a', state: 'redeemed' }] }] };
    get.mockResolvedValueOnce(active).mockResolvedValueOnce(used);
    const { result, unmount } = renderHook(() => useReservationDetail('order-a'), { wrapper });
    await waitFor(() => expect(result.current.data).toEqual(active));
    act(() => {
      focusManager.setFocused(false);
      vi.setSystemTime(Date.now() + 6000);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(result.current.data).toEqual(used));
    expect(get).toHaveBeenCalledTimes(2);
    unmount(); client.clear();
  });

  it.each(['completed', 'failed'])('refreshes a missing add-on receipt until it is %s', async (status) => {
    vi.useFakeTimers();
    focusManager.setFocused(true);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const ticket = { status: 'CANCELLED', refundTimeline: { currentState: 'COMPLETED' } };
    const pending = { ...ticket, addonRefundReceipts: [{ status: null }] };
    const finished = { ...ticket, addonRefundReceipts: [{ status }] };
    client.setQueryData(['reservations', 'order-a', 'buyer-a', 'ko'], pending);
    get.mockResolvedValue(finished);
    const { result, unmount } = renderHook(() => useReservationDetail('order-a'), { wrapper });
    expect(result.current.data).toEqual(pending);
    expect(get).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(10001));
    expect(result.current.data).toEqual(finished);
    await act(() => vi.advanceTimersByTimeAsync(30000));
    expect(get).toHaveBeenCalledTimes(1);
    unmount(); client.clear();
  });

  it('does not refetch an obsolete refund quote after the full cancellation succeeds', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    get.mockResolvedValue({ refundableAmount: 52000 });
    post.mockResolvedValue({ id: 'order-a' });
    const { result } = renderHook(() => ({ preview: useRefundPreview('order-a', true), cancel: useCancelReservation() }), { wrapper });
    await waitFor(() => expect(result.current.preview.isSuccess).toBe(true));
    await act(() => result.current.cancel.mutateAsync({ id: 'order-a', reason: 'Changed plans' }));
    expect(post).toHaveBeenCalledWith('/api/v1/reservations/order-a/refund', { reason: 'Changed plans' });
    expect(get).toHaveBeenCalledTimes(1);
    expect(client.getQueryState(['reservations', 'order-a', 'refund-preview', 'buyer-a'])?.isInvalidated).toBe(true);
  });

  it.each(['list', 'detail'])('refetches a %s in the selected language instead of retaining the previous title', async (kind) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60000 } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const original = kind === 'list' ? [{ performanceTitle: '공연' }] : { performanceTitle: '공연' };
    get.mockResolvedValueOnce(original).mockImplementation(() => new Promise(() => {}));
    const useTargetQuery: () => { data: unknown } = kind === 'list' ? useMyReservations : () => useReservationDetail('order-a');
    const { result, rerender } = renderHook(useTargetQuery, { wrapper });
    await waitFor(() => expect(result.current.data).toEqual(original));
    window.history.replaceState({}, '', '/th/mypage');
    rerender();
    expect(result.current.data).toBeUndefined();
    await waitFor(() => expect(get).toHaveBeenLastCalledWith(expect.stringContaining('locale=th')));
  });

  it.each(['list', 'detail'])('does not show the previous account during a %s lookup', async (kind) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60000 } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const firstResult = kind === 'list' ? [{ id: 'private-a' }] : { id: 'private-a' };
    get.mockResolvedValueOnce(firstResult).mockImplementation(() => new Promise(() => {}));
    const useTargetQuery: () => { data: unknown } = kind === 'list' ? useMyReservations : () => useReservationDetail('private-a');
    const { result } = renderHook(useTargetQuery, { wrapper });
    await waitFor(() => expect(result.current.data).toEqual(firstResult));
    act(() => useAuthStore.setState({ user: { id: 'buyer-b' } as never, accessToken: 'test-b' }));
    expect(result.current.data).toBeUndefined();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  });
});

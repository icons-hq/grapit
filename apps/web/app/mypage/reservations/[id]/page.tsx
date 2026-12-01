'use client';

import { ApiClientError } from '@/lib/api-client';
import { getBuyerRefundCopy } from '@/lib/booking/ticket-addon-copy';
import { getClientLocale } from '@/lib/i18n/client-copy';
import { getVisibleCopy } from '@/lib/i18n/visible-copy';
import { getCheckoutCopy } from '@/lib/booking/checkout-copy';
import { getLocalizedPathname } from '@/components/i18n/locale-switcher';
import { use, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { AuthGuard } from '@/components/auth/auth-guard';
import { PaymentRecoveryPanel } from '@/components/booking/payment-recovery-panel';
import { ReservationDetailView } from '@/components/reservation/reservation-detail';
import { RefundAccountForm } from '@/components/reservation/refund-account-form';
import {
  useReservationDetail,
  useCancelReservation,
  useCheckTicketCancellation,
} from '@/hooks/use-reservations';
import { ReservationDetailSkeleton } from '@/components/skeletons';
import { Button } from '@/components/ui/button';
import { useCheckPaymentStatus } from '@/hooks/use-check-payment-status';
import { useRestartCheckout } from '@/hooks/use-restart-checkout';
import { useBookingStore } from '@/stores/use-booking-store';
import type { ReservationDetail, CancellationExpectation } from '@grabit/shared';
import { toast } from 'sonner';
import { getCancellationCopy } from '@/lib/i18n/cancellation-copy';

interface ReservationDetailPageProps {
  params: Promise<{ id: string }>;
}

export default function ReservationDetailPage({ params }: ReservationDetailPageProps) {
  const { id } = use(params);
  const router = useRouter();
  const locale = getClientLocale();
  const { data: reservation, isLoading, isError, refetch, dataUpdatedAt } = useReservationDetail(id);
  const paymentCheck = useCheckPaymentStatus(reservation?.tossOrderId, refetch);
  const checkoutRestart = useRestartCheckout({ refetch });
  const cancelMutation = useCancelReservation();
  const checkTicketMutation = useCheckTicketCancellation();
  const cancellationCopy = getCancellationCopy(locale);

  const parentId = reservation?.addonParentReservationId;
  const correction = reservation?.refundTimeline?.accountCorrection;
  const showWalletDetail = Boolean(parentId && reservation?.walletState && reservation.walletState !== 'paid');
  useEffect(() => {
    if (parentId && !showWalletDetail && !correction) router.replace(getLocalizedPathname(`/mypage/reservations/${parentId}`, locale));
  }, [parentId, showWalletDetail, correction, router, locale]);

  async function handleCancel(reason: string, expected?: CancellationExpectation) {
    try {
      const result = await cancelMutation.mutateAsync({ id, reason, expected });
      const timeline = result.refundTimeline;
      if (timeline?.currentState === 'FAILED') throw new Error(cancellationCopy.unknown);
      if (timeline?.operatorReview) {
        toast.success(cancellationCopy.reviewTitle);
      } else if (timeline?.currentState === 'COMPLETED') {
        const copy = getVisibleCopy(locale).reservation;
        // The response covers the ticket payment. Separate add-ons have their own receipts.
        toast.success(result.refundableAmount > 0
          ? `${getBuyerRefundCopy(locale).ticket} · ${copy.refund.steps.completed.label}`
          : copy.status.cancelled);
      } else {
        toast.success(cancellationCopy.requested);
      }
      await refetch();
    } catch (error) {
      toast.error(error instanceof ApiClientError && error.statusCode === 409
        ? getBuyerRefundCopy(locale).changed : cancellationCopy.unknown);
      await refetch();
      throw error;
    }
  }

  async function handleCheckCancellation(recovery: NonNullable<ReservationDetail['cancellationRecovery']>) {
    if (recovery.kind === 'reservation') {
      await handleCancel(cancellationCopy.checkCancellation).catch(() => undefined);
      return;
    }
    try {
      await checkTicketMutation.mutateAsync({ id, ticketItemId: recovery.ticketItemId });
    } catch {
      toast.error(cancellationCopy.unknown);
    } finally {
      await refetch();
    }
  }

  function handleResumePayment(target: ReservationDetail) {
    if (!target.performanceId || !target.showtimeId || !target.tossOrderId) {
      toast.error(getCheckoutCopy(locale).unavailableBody);
      return;
    }
    const paymentDeadlineMs = Date.parse(target.paymentDeadlineAt);

    useBookingStore.getState().setBookingData({
      selectedSeats: target.seats,
      selectedAddons: target.addons ?? [],
      showtimeId: target.showtimeId,
      performanceId: target.performanceId,
      performanceTitle: target.performanceTitle,
      showDateTime: target.showDateTime,
      venue: target.venue,
      posterUrl: target.posterUrl,
      expiresAt: Number.isFinite(paymentDeadlineMs) ? paymentDeadlineMs : Date.now(),
    });
    router.push(
      `${getLocalizedPathname(`/booking/${target.performanceId}/confirm`, locale)}?resumeOrderId=${encodeURIComponent(target.tossOrderId)}`,
    );
  }

  return (
    <AuthGuard>
      <main className="mx-auto max-w-[720px] px-4 py-6 md:px-6 md:py-8">
        {isLoading && <ReservationDetailSkeleton />}

        {isError && (
          <div className="flex flex-col items-center py-16 text-center">
            <p className="text-base font-semibold text-gray-900">
              {getVisibleCopy(locale).mypage.loadError}
            </p>
            <Button className="mt-4" onClick={() => refetch()}>
              {getVisibleCopy(locale).commonErrors.retry}
            </Button>
          </div>
        )}

        {reservation && correction && <RefundAccountForm key={correction.requestId} correction={correction} reservationId={id}
          reservationNumber={reservation.reservationNumber} performanceTitle={reservation.performanceTitle} locale={locale} refresh={refetch} />}
        {reservation && showWalletDetail && <div className="space-y-4">
          <h1 className="text-xl font-semibold">{reservation.performanceTitle}</h1>
          <p>{reservation.reservationNumber}</p>
          <PaymentRecoveryPanel reservation={reservation} locale={locale} onCheck={paymentCheck.check}
            checking={paymentCheck.checking} checkedAt={paymentCheck.checkedAt} providerUnavailable={paymentCheck.providerUnavailable}
            onReselect={closeMissing => void checkoutRestart.restart(reservation, false, closeMissing)} changingMethod={checkoutRestart.restarting}
            changeError={checkoutRestart.restartError} />
          <Button variant="outline" onClick={() => router.push(getLocalizedPathname(`/mypage/reservations/${parentId}`, locale))}>
            {getCheckoutCopy(locale).tickets}
          </Button>
        </div>}
        {reservation && !parentId && (
          <ReservationDetailView
            reservation={reservation}
            onCancel={handleCancel}
            onCheckCancellation={handleCheckCancellation}
            isCancelling={cancelMutation.isPending || checkTicketMutation.isPending}
            onResumePayment={handleResumePayment}
            onCheckPayment={paymentCheck.check}
            isCheckingPayment={paymentCheck.checking}
            providerUnavailable={paymentCheck.providerUnavailable}
            paymentCheckedAt={reservation.walletState ? paymentCheck.checkedAt : dataUpdatedAt}
            onChangePaymentMethod={() => checkoutRestart.restart(reservation)}
            isChangingPaymentMethod={checkoutRestart.restarting}
            paymentChangeError={checkoutRestart.restartError}
            onReselectSeats={reservation.performanceId ? closeMissing => void checkoutRestart.restart(reservation, false, closeMissing) : undefined}
          />
        )}
      </main>
    </AuthGuard>
  );
}

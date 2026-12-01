'use client';

import { formatCopy } from '@/lib/i18n/client-copy';
import { getTicketAddonCopy } from '@/lib/booking/ticket-addon-copy';
import { trackAnalytics } from '@/lib/analytics-client';

import { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { AuthGuard } from '@/components/auth/auth-guard';
import { ConfirmHeader } from '@/components/booking/confirm-header';
import { OrderSummary, CheckoutAmountSummary } from '@/components/booking/order-summary';
import { BookerInfoSection } from '@/components/booking/booker-info-section';
import { PaymentDeadlineBanner } from '@/components/booking/payment-deadline-banner';
import { TermsAgreement } from '@/components/booking/terms-agreement';
import {
  TossPaymentWidget,
  type PaymentMethodSelection,
  type TossPaymentWidgetRef,
} from '@/components/booking/toss-payment-widget';
import { Button } from '@/components/ui/button';
import { Card, CardHeader, CardContent, CardFooter } from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import Link from 'next/link';
import {
  useBookingPaymentSnapshot,
  usePrepareReservation,
  useUnlockAllSeats,
  useCancelPendingReservation,
} from '@/hooks/use-booking';
import { useBookingAvailability } from '@/hooks/use-booking-availability';
import { PaymentRecoveryPanel } from '@/components/booking/payment-recovery-panel';
import { useCheckPaymentStatus } from '@/hooks/use-check-payment-status';
import { useCheckoutRecovery } from '@/hooks/use-checkout-recovery';
import { useRestartCheckout } from '@/hooks/use-restart-checkout';
import { useServerTimeReached } from '@/hooks/use-server-clock';
import {
  getQueueAccessClosedCopy,
  getQueueResumeRefusedCopy,
  isQueueAccessDeadline,
  isQueueAccessRejection,
  parseServerDeadline,
} from '@/lib/booking/queue-access';
import { isShowtimeSalesClosedError } from '@/lib/booking/showtime-sales';
import { getCheckoutCopy, getCheckoutMethodLabel } from '@/lib/booking/checkout-copy';
import { getLocalizedPathname } from '@/components/i18n/locale-switcher';
import {
  getPaymentFailureGuidance,
  type PaymentFailureGuidance,
} from '@/lib/booking/payment-failure-guidance';
import { getVisibleCopy, resolveVisibleCopyLocale } from '@/lib/i18n/visible-copy';
import { useBookingStore } from '@/stores/use-booking-store';
import { useAuthStore } from '@/stores/use-auth-store';
import { apiClient } from '@/lib/api-client';
import { isPaymentCheckoutDismissal } from '@/lib/booking/payment-return';
import {
  BOOKING_CONSENT_ITEM_KEYS,
  CONSENT_DOCUMENT_VERSIONS,
  CHECKOUT_PAYMENT_METHOD_NOT_ALLOWED_MESSAGE,
  TICKET_SERVICE_FEE_KRW,
  isCheckoutConfigurablePaymentMethod,
  isCheckoutPaymentMethodAllowed,
  isCountryCode,
  isForeignCheckout,
  isSameCheckoutPaymentMethod,
  resolveConsentDocumentLanguage,
  toFloorAwareSeatSelection as toSharedFloorAwareSeatSelection,
} from '@grabit/shared';
import type { FloorAwareSeatSelection, PrepareReservationResponse, SeatSelection } from '@grabit/shared';

function generateOrderId(): string {
  const random = Math.random().toString(36).slice(2, 7).toUpperCase();
  return `GRP-${Date.now()}-${random}`;
}

const LOCK_FAILURE_MESSAGES = [
  '좌석 점유 시간이 만료되었습니다. 좌석을 다시 선택해주세요.',
  '이미 다른 사용자가 선택한 좌석입니다.',
] as const;

const LEGACY_FLOOR_KEY = 'default';
const LEGACY_FLOOR_LABEL = '기본';

function toFloorAwareSeatSelection(seat: SeatSelection): FloorAwareSeatSelection {
  return toSharedFloorAwareSeatSelection(seat, {
    defaultFloorKey: LEGACY_FLOOR_KEY,
    defaultFloorLabel: LEGACY_FLOOR_LABEL,
  });
}

function isLockFailureMessage(message: string): boolean {
  return LOCK_FAILURE_MESSAGES.some((candidate) => candidate === message);
}

/** Prepare's 409 for a method outside the performance policy; the buyer can pick another method. */
function isPaymentMethodNotAllowedError(err: unknown): boolean {
  return err instanceof Error && 'statusCode' in err && Number(err.statusCode) === 409
    && err.message === CHECKOUT_PAYMENT_METHOD_NOT_ALLOWED_MESSAGE;
}

/**
 * An error checkout itself raised before the handoff (the payment widget's checks), whose
 * message is already in the page locale. Server rejections (status code), provider SDK
 * errors (`code`) and network failures carry Korean or browser text instead.
 */
function isPageLocaleCheckoutError(err: unknown): boolean {
  return err instanceof Error && !(err instanceof TypeError)
    && !('statusCode' in err) && !('code' in err);
}

/** Any queue 403 (window ended, admission missing, order bound to another browser session). */
function isQueueAccessRejectionError(err: unknown): boolean {
  return err instanceof Error && 'statusCode' in err
    && isQueueAccessRejection(Number(err.statusCode), err.message);
}

function getLocalizedLockFailureMessage(
  message: string,
  copy: ReturnType<typeof getVisibleCopy>['bookingExtra']['confirm'],
) {
  if (message === LOCK_FAILURE_MESSAGES[0]) return copy.lockExpired;
  if (message === LOCK_FAILURE_MESSAGES[1]) return copy.seatTaken;
  return message;
}

function ConfirmPageContent() {
  const params = useParams();
  const router = useRouter();
  const searchParams = useSearchParams();
  const t = useTranslations('booking');
  const locale = resolveVisibleCopyLocale(useLocale());
  const visibleCopy = getVisibleCopy(locale);
  const confirmCopy = visibleCopy.bookingExtra.confirm;
  const checkoutCopy = getCheckoutCopy(locale);
  const paymentFailureGuidanceCopy = visibleCopy.booking.paymentFailureGuidance;
  const paymentProviderMessagePrefix = visibleCopy.booking.paymentRecovery.providerMessagePrefix;
  const performanceId = params.performanceId as string;

  const { holderTicket, selectedSeats, selectedAddons, performanceTitle, showDateTime, venue, posterUrl, selectedShowtimeId } =
    useBookingStore();
  const applyPaymentDeadline = useBookingStore((s) => s.applyPaymentDeadline);
  // Prepare needs the queue access window on the server, whatever the seat
  // lock or payment countdown says (audit #32). Resuming a prepared order does
  // not (see resumesPreparedCheckout).
  const queueAccessExpiresAt = useBookingStore((s) => s.queueAccessExpiresAt);
  const queueAccessWindowClosed = useServerTimeReached(queueAccessExpiresAt);
  const queueAccessCopy = getQueueAccessClosedCopy(locale);
  const resumeRefusedCopy = getQueueResumeRefusedCopy(locale);
  // C1 sales cutoff: once the showtime starts (server clock), prepare answers 403, so the
  // pay button closes at the same instant instead of after a failed request.
  const showtimeStarted = useServerTimeReached(parseServerDeadline(showDateTime));
  const showtimeClosedMessage = t('seatSelection.showtimeClosed');
  const user = useAuthStore((s) => s.user);
  const {
    paymentDeadlineAt,
    lockExpiresAt,
    bookingPolicy,
    allowedPaymentMethods,
    allowedPaymentMethodsKnown,
    isPaymentDeadlineExpired,
  } = useBookingPaymentSnapshot();

  const [agreed, setAgreed] = useState(false);
  const [overseasDisclaimerAgreed, setOverseasDisclaimerAgreed] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isReselecting, setIsReselecting] = useState(false);
  const reselectingRef = useRef(false);
  const [widgetReady, setWidgetReady] = useState(false);
  const [widgetAgreementAgreed, setWidgetAgreementAgreed] = useState(false);
  // The payment widget failed to load and shows this message instead of the methods
  // and payment terms, so the pay button must not ask for those terms.
  const [widgetLoadError, setWidgetLoadError] = useState<string | null>(null);
  const [lockFailureMessage, setLockFailureMessage] = useState<string | null>(null);
  const [paymentMethodRejected, setPaymentMethodRejected] = useState(false);
  // The handoff of a resumed order was refused with a queue 403 (order bound to
  // another browser session and no live admission here).
  const [resumeAccessRefused, setResumeAccessRefused] = useState(false);
  const [paymentReturnError, setPaymentReturnError] = useState<PaymentFailureGuidance | null>(null);
  const [selectedPaymentMethod, setSelectedPaymentMethod] = useState<PaymentMethodSelection | null>(null);
  const [preparedReview, setPreparedReview] = useState<PrepareReservationResponse | null>(null);
  const [bookerInfo, setBookerInfo] = useState<{ name: string; phone: string }>({
    name: user?.name ?? '',
    phone: user?.phone ?? '',
  });

  const paymentWidgetRef = useRef<TossPaymentWidgetRef>(null);
  const reservationIdRef = useRef<string | null>(null);
  const paymentRequestInFlightRef = useRef(false);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const { bookingAvailable, bookingDisabledMessage } = useBookingAvailability();
  const prepareMutation = usePrepareReservation();
  const unlockAll = useUnlockAllSeats();
  const cancelPending = useCancelPendingReservation();
  const cancelAbandonedPending = useCancelPendingReservation({ showErrorToast: false });

  const resumeOrderId = searchParams.get('resumeOrderId');
  const hasPaymentErrorReturn = searchParams.get('error') === 'true';
  const returnOrderId = resumeOrderId ?? (hasPaymentErrorReturn ? searchParams.get('orderId') : null);
  const isResumingPendingPayment = Boolean(returnOrderId);
  const [newOrderId, setOrderId] = useState(generateOrderId);
  const orderId = returnOrderId ?? newOrderId;
  const recovery = useCheckoutRecovery(returnOrderId, performanceId, isProcessing);
  const holderId = recovery.reservation?.addonTicketItemId
    ?? (holderTicket && searchParams.get('ticketId') === holderTicket.id ? holderTicket.id : undefined);
  const parentId = recovery.reservation?.addonParentReservationId ?? (holderId ? holderTicket?.reservationId : searchParams.get('parentId'));
  const parentPath = parentId ? getLocalizedPathname(`/mypage/reservations/${encodeURIComponent(parentId)}`, locale) : null;
  const hasSelection = selectedSeats.length > 0 || Boolean(holderId && selectedAddons.length);
  const { refetch: refetchRecovery } = recovery;
  const paymentCheck = useCheckPaymentStatus(returnOrderId, refetchRecovery);
  const checkoutRestart = useRestartCheckout({ refetch: refetchRecovery, beforeNavigate: () => {
    // This page can survive router.replace on the same pathname. Never reuse its
    // earlier newOrderId after the server has permanently ended that order.
    setOrderId(generateOrderId());
    reservationIdRef.current = null;
    paymentRequestInFlightRef.current = false;
    setIsProcessing(false);
    setPreparedReview(null);
    setSelectedPaymentMethod(null);
    setAgreed(false);
    setOverseasDisclaimerAgreed(false);
    setPaymentReturnError(null);
    setLockFailureMessage(null);
  } });
  const bookingPath = getLocalizedPathname(`/booking/${performanceId}`, locale);
  const ticketsPath = `${getLocalizedPathname('/mypage', locale)}?tab=reservations`;

  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted || !returnOrderId) return;
      // BFCache preserves the unresolved SDK Promise and our processing flag.
      // Restore lookup on browser Back; the server still controls retry safety.
      paymentRequestInFlightRef.current = false;
      setIsProcessing(false);
      void refetchRecovery();
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, [returnOrderId, refetchRecovery]);

  useEffect(() => {
    if (recovery.reservation) reservationIdRef.current = recovery.reservation.id;
    if (
      !paymentRequestInFlightRef.current
      && recovery.state === 'confirmed'
    ) {
      router.replace(`${bookingPath}/complete?pending=true&orderId=${encodeURIComponent(orderId)}`);
    }
  }, [bookingPath, orderId, recovery.reservation, recovery.state, router]);

  const totalPrice = useMemo(
    () => selectedSeats.reduce((sum, s) => sum + s.price, 0)
      + selectedSeats.length * TICKET_SERVICE_FEE_KRW
      + selectedAddons.reduce((sum, addon) => sum + addon.price, 0),
    [selectedSeats, selectedAddons],
  );

  const orderName = useMemo(() => {
    if (!performanceTitle) return '';
    const base = performanceTitle.length > 30 ? `${performanceTitle.slice(0, 30)}...` : performanceTitle;
    if (holderId) return `${base} · ${getTicketAddonCopy(locale).title}`;
    if (selectedSeats.length <= 1) return base;
    return formatCopy(getVisibleCopy(locale).bookingAddons.otherSeats, { name: base, count: selectedSeats.length - 1 });
  }, [holderId, locale, performanceTitle, selectedSeats.length]);

  // Redirect if no booking data
  useEffect(() => {
    if (!hasSelection && !returnOrderId && !hasPaymentErrorReturn && !paymentReturnError) {
      router.replace(parentPath ?? bookingPath);
    }
  }, [bookingPath, parentPath, hasPaymentErrorReturn, hasSelection, paymentReturnError, returnOrderId, router]);

  // Handle error return from Toss. Guard with useRef so React StrictMode's
  // double-effect in dev mode does not fire two toasts for the same URL.
  const errorToastKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const hasError = searchParams.get('error');
    const code = searchParams.get('code');
    const message = searchParams.get('message');
    const failedOrderId = searchParams.get('orderId');
    const errorToastKey = `${code ?? ''}:${message ?? ''}:${failedOrderId ?? ''}`;
    if (hasError !== 'true' || errorToastKeyRef.current === errorToastKey) return;
    errorToastKeyRef.current = errorToastKey;
    const failureGuidance = getPaymentFailureGuidance({
      code,
      providerMessage: message,
      copy: paymentFailureGuidanceCopy,
      providerMessagePrefix: paymentProviderMessagePrefix,
    });

    paymentRequestInFlightRef.current = false;
    queueMicrotask(() => {
      setIsProcessing(false);
      setPaymentReturnError(isPaymentCheckoutDismissal(code) && returnOrderId ? null : failureGuidance);

    });

    if (!isPaymentCheckoutDismissal(code)) toast.error(failureGuidance.title, {
      description: failureGuidance.body,
    });

    // Clean up URL params
    const url = new URL(window.location.href);
    url.searchParams.delete('error');
    url.searchParams.delete('code');
    url.searchParams.delete('message');
    url.searchParams.delete('paymentDeadlineAt');
    if (returnOrderId) url.searchParams.set('resumeOrderId', returnOrderId);
    url.searchParams.delete('orderId');
    // Next.js copies its internal history state for external calls. Passing it
    // back would bypass useSearchParams updates and let a render erase this URL.
    window.history.replaceState(null, '', `${url.pathname}${url.search}`);
  }, [
    returnOrderId,
    paymentFailureGuidanceCopy,
    paymentProviderMessagePrefix,
    searchParams,
  ]);

  const handlePaymentReturnRecovery = useCallback(async () => {
    if (reselectingRef.current) return;
    reselectingRef.current = true;
    setIsReselecting(true);
    try {
      if (reservationIdRef.current) await cancelPending.mutateAsync(reservationIdRef.current);
      const showtimeId = useBookingStore.getState().selectedShowtimeId;
      // A delayed unlock-all must never erase seats chosen on the next screen.
      if (showtimeId && !holderId) await unlockAll.mutateAsync({ showtimeId });
      setPaymentReturnError(null);
      useBookingStore.getState().clearBooking();
      router.replace(parentPath ?? bookingPath);
    } catch {
      if (returnOrderId) await refetchRecovery();
    } finally {
      reselectingRef.current = false;
      if (mountedRef.current) setIsReselecting(false);
    }
  }, [bookingPath, parentPath, holderId, cancelPending, refetchRecovery, returnOrderId, router, unlockAll]);

  const handleExpire = useCallback(() => {
    const { expiresAt, queueAccessExpiresAt: accessEndsAt } = useBookingStore.getState();
    toast.error(
      isQueueAccessDeadline(expiresAt, accessEndsAt)
        ? queueAccessCopy.toast
        : confirmCopy.lockExpiredRedirect,
    );
    if (returnOrderId) void refetchRecovery();
  }, [confirmCopy, queueAccessCopy, refetchRecovery, returnOrderId]);

  const handleWidgetReady = useCallback(() => {
    setWidgetReady(true);
  }, [setWidgetReady]);

  const handleAgreementChange = useCallback((value: boolean) => {
    setAgreed(value);
  }, [setAgreed]);

  const handlePaymentMethodChange = useCallback((selection: PaymentMethodSelection) => {
    setSelectedPaymentMethod(selection);
    setOverseasDisclaimerAgreed(false);
    setPaymentMethodRejected(false);
    setPreparedReview((current) => current?.paymentMethod
      && isSameCheckoutPaymentMethod(current.paymentMethod, selection.paymentMethod) ? current : null);
  }, [setSelectedPaymentMethod, setOverseasDisclaimerAgreed, setPreparedReview]);

  const handleWidgetAgreementChange = useCallback((value: boolean) => {
    setWidgetAgreementAgreed(value);
  }, [setWidgetAgreementAgreed]);

  const handlePaymentDeadlineChange = useCallback((nextPaymentDeadlineAt: string) => {
    applyPaymentDeadline(nextPaymentDeadlineAt);
  }, [applyPaymentDeadline]);

  const handleBookerUpdate = useCallback((data: { name: string; phone: string }) => {
    setBookerInfo(data);
  }, [setBookerInfo]);

  const handleLockFailureRecovery = handlePaymentReturnRecovery;

  const requiresOverseasDisclaimer = selectedPaymentMethod?.requiresOverseasDisclaimer ?? false;
  const paymentMethod = useMemo(() => {
    if (!selectedPaymentMethod) {
      return {
        method: 'CARD',
        provider: 'CARD',
        currency: 'KRW',
      } as const;
    }

    if (!requiresOverseasDisclaimer) {
      return selectedPaymentMethod.paymentMethod;
    }

    const consent = selectedPaymentMethod.paymentMethod.overseasPaymentConsent;

    return {
      ...selectedPaymentMethod.paymentMethod,
      overseasPaymentConsent: {
        required: consent?.required ?? true,
        agreementVersion: consent?.agreementVersion ?? '2026-09-21',
        agreed: overseasDisclaimerAgreed,
        agreedAt: overseasDisclaimerAgreed ? new Date().toISOString() : null,
        fxRateDisclaimer: checkoutCopy.chargeNotice,
        refundDelayNotice: t('paymentDisclaimer.refundDelay'),
      },
    };
  }, [checkoutCopy.chargeNotice, overseasDisclaimerAgreed, requiresOverseasDisclaimer, selectedPaymentMethod, t]);

  const restoredMethod = recovery.reservation?.checkoutPaymentMethod;
  const methodMatchesRestoredOrder = !restoredMethod || !selectedPaymentMethod
    || isSameCheckoutPaymentMethod(restoredMethod, paymentMethod);
  const lockedMethodMismatch = Boolean(recovery.reservation?.checkoutStartedAt) && !methodMatchesRestoredOrder;
  // The server re-checks only a new or changed method, so the order's fixed method may resume.
  const methodFixedByOrder = restoredMethod
    ? isSameCheckoutPaymentMethod(restoredMethod, paymentMethod)
    : false;
  // A virtual account, phone bill or unsupported widget method is refused under every
  // policy, cached or not, and even for an order whose saved method it matches (audit #70).
  // Same rule as the widget's isPayableWidgetSelection, which re-checks before handoff.
  const selectionNotPayable = selectedPaymentMethod !== null
    && (selectedPaymentMethod.unsupported === true
      || !isCheckoutConfigurablePaymentMethod(selectedPaymentMethod.paymentMethod));
  const performanceMethods = recovery.reservation?.bookingPolicy?.allowedPaymentMethods
    ?? (allowedPaymentMethodsKnown ? allowedPaymentMethods : undefined);
  const paymentMethodNotAllowed = paymentMethodRejected || selectionNotPayable || (
    Array.isArray(performanceMethods)
    && !methodFixedByOrder
    && !isCheckoutPaymentMethodAllowed(paymentMethod, performanceMethods)
  );
  const visibleQuote = preparedReview?.providerChargeQuote
    ?? (methodMatchesRestoredOrder ? recovery.reservation?.providerChargeQuote : undefined);
  const needsCountry = paymentMethod.method === 'FOREIGN_EASY_PAY' && !paymentMethodNotAllowed && !isCountryCode(user?.country);
  function countrySettingsHref() {
    const params = new URLSearchParams();
    const savedOrderId = returnOrderId ?? preparedReview?.orderId;
    if (savedOrderId) {
      params.set('resumeOrderId', savedOrderId);
    } else if (holderId && parentId) {
      params.set('ticketId', holderId);
      params.set('parentId', parentId);
    }
    const returnTo = `${bookingPath}/confirm${params.size ? `?${params}` : ''}`;
    return `${getLocalizedPathname('/mypage', locale)}?${new URLSearchParams({ tab: 'settings', returnTo })}#profile-country`;
  }
  // A Prepared Checkout before Provider Handoff keeps its order, seats, method and
  // quote (ADR 0010), so paying it again with the saved method needs no new prepare:
  // the handoff (`POST /payments/branch`) re-validates the method and the seat locks,
  // and both the handoff and payment confirm are admitted through the order binding
  // (the browser session that prepared it) until the payment deadline. Prepare needs
  // the queue access window, which has usually closed when a buyer comes back from the
  // booking route's payment recovery screen or the reservation list, so these resumes
  // skip it. Another browser session is refused at the handoff with a queue 403, before
  // the provider checkout. A foreign method without a stored quote (or a changed
  // method) still prepares, inside the window.
  const restoredReservation = recovery.reservation;
  const resumesPreparedCheckout = Boolean(returnOrderId)
    && recovery.state === 'ready'
    && Boolean(restoredReservation?.id)
    && methodFixedByOrder
    && (Boolean(restoredReservation?.providerChargeQuote)
      || !isForeignCheckout(paymentMethod));
  const queueAccessClosed = !holderId && queueAccessWindowClosed && !resumesPreparedCheckout;
  const resumeRefused = resumeAccessRefused && resumesPreparedCheckout;

  async function handlePayment() {
    if (!bookingAvailable) return;
    if (lockFailureMessage) return;
    if (showtimeStarted) return;
    if (queueAccessClosed) return;
    if (resumeRefused) return;
    if (isPaymentDeadlineExpired) return;
    if (returnOrderId && recovery.state !== 'ready') return;
    if (lockedMethodMismatch) return;
    if (paymentMethodNotAllowed || needsCountry) return;
    if (widgetLoadError) return;
    if (
      !paymentWidgetRef.current
      || !agreed
      || !widgetAgreementAgreed
      || isProcessing
      || paymentRequestInFlightRef.current
    ) return;
    if (requiresOverseasDisclaimer && !overseasDisclaimerAgreed) return;

    paymentRequestInFlightRef.current = true;
    errorToastKeyRef.current = null;
    setPaymentReturnError(null);
    setIsProcessing(true);
    let prepareSucceeded = false;
    let resumedWithoutPrepare = false;
    const requestedBooking = useBookingStore.getState();
    const isCurrentBookingRequest = () => {
      const current = useBookingStore.getState();
      return mountedRef.current
        && current.performanceId === requestedBooking.performanceId
        && current.holderTicket?.id === requestedBooking.holderTicket?.id
        && current.selectedShowtimeId === requestedBooking.selectedShowtimeId
        && JSON.stringify(current.selectedSeats) === JSON.stringify(requestedBooking.selectedSeats)
        && JSON.stringify(current.selectedAddons) === JSON.stringify(requestedBooking.selectedAddons);
    };
    try {
      // Persist the identity before the request: the server may commit even if
      // this document disappears or the response never reaches the browser.
      const returnUrl = new URL(window.location.href);
      returnUrl.searchParams.set('resumeOrderId', orderId);
      window.history.replaceState(null, '', `${returnUrl.pathname}${returnUrl.search}`);

      // 1. Create pending reservation on server before payment, or reuse the
      //    prepared order when resuming it with its saved method.
      const now = new Date();
      const resumedCheckout: PrepareReservationResponse | null =
        resumesPreparedCheckout && restoredReservation
          ? {
              reservationId: restoredReservation.id,
              orderId,
              queueAdmission: restoredReservation.queueAdmission,
              paymentDeadlineAt: restoredReservation.paymentDeadlineAt,
              bookingPolicy,
              paymentMethod,
              ...(restoredReservation.providerChargeQuote
                ? {
                    checkoutEnabled: true,
                    providerChargeQuote: restoredReservation.providerChargeQuote,
                  }
                : {}),
            }
          : null;
      resumedWithoutPrepare = resumedCheckout !== null;
      const result = resumedCheckout ?? await prepareMutation.mutateAsync({
        orderId,
        showtimeId: selectedShowtimeId ?? '',
        ...(holderId ? { addonTicketItemId: holderId } : {}),
        seats: selectedSeats.map(toFloorAwareSeatSelection),
        addons: selectedAddons.map(({ addonId, seatKey, unitIndex }) => ({ addonId, seatKey, unitIndex: unitIndex ?? 1 })),
        amount: totalPrice,
        // Only the rows TermsAgreement shows, in the document language it renders.
        consentItems: BOOKING_CONSENT_ITEM_KEYS.map((key) => ({
          key,
          version: CONSENT_DOCUMENT_VERSIONS[key],
          language: resolveConsentDocumentLanguage(locale),
          accepted: true,
          sourceFlow: 'booking' as const,
        })),
        queueAdmission: {
          queueSessionId: `legacy-${orderId}`,
          admissionToken: `legacy-${orderId}`,
          refreshFamilyId: user?.id ?? 'anonymous',
          deviceSlotKey: user?.id ?? 'anonymous',
          admittedAt: now.toISOString(),
          activeUntilAt: lockExpiresAt ?? now.toISOString(),
          reentryGraceUntilAt: lockExpiresAt ?? now.toISOString(),
        },
        paymentDeadlineAt: paymentDeadlineAt ?? now.toISOString(),
        bookingPolicy,
        paymentMethod,
      });
      prepareSucceeded = true;
      // A late prepare response belongs only to the selection that requested it.
      if (!isCurrentBookingRequest()) {
        if (!isResumingPendingPayment) {
          await cancelAbandonedPending.mutateAsync(result.reservationId).catch(() => {});
        }
        paymentRequestInFlightRef.current = false;
        if (mountedRef.current) {
          setIsProcessing(false);
          if (!isResumingPendingPayment) setOrderId(generateOrderId());
        }
        return;
      }
      reservationIdRef.current = result.reservationId;
      if (result.paymentDeadlineAt) {
        applyPaymentDeadline(result.paymentDeadlineAt);
      }

      if (
        result.providerChargeQuote
        && JSON.stringify(result.providerChargeQuote) !== JSON.stringify(visibleQuote)
      ) {
        setPreparedReview(result);
        paymentRequestInFlightRef.current = false;
        setIsProcessing(false);
        return;
      }

      // 2. Initiate Toss payment — SDK redirects the browser
      trackAnalytics('checkout_start', { performanceId });
      await paymentWidgetRef.current.requestPayment(result);
      paymentRequestInFlightRef.current = false;
      if (mountedRef.current) setIsProcessing(false);
      if (returnOrderId) await refetchRecovery();
    } catch (err) {
      paymentRequestInFlightRef.current = false;
      if (!isCurrentBookingRequest()) {
        if (mountedRef.current) setIsProcessing(false);
        return;
      }
      const data = err instanceof Error && 'data' in err ? err.data : null;
      if (data && typeof data === 'object' && 'code' in data && data.code === 'PENDING_CHECKOUT_EXISTS'
        && 'recoveryOrderId' in data && typeof data.recoveryOrderId === 'string') {
        setIsProcessing(false);
        useBookingStore.getState().clearBooking();
        router.replace(`${bookingPath}/confirm?resumeOrderId=${encodeURIComponent(data.recoveryOrderId)}`);
        return;
      }
      const errorMessage =
        err instanceof Error ? err.message : confirmCopy.paymentRequestFailed;
      // Server rejections arrive in Korean; the checkout closures (sales closed, any queue
      // admission refusal) have locale copy, and other locales never see the raw text.
      const localizedRejection = isShowtimeSalesClosedError(err)
        ? showtimeClosedMessage
        : isQueueAccessRejectionError(err)
        ? queueAccessCopy.toast
        : null;
      let uncreatedOrder = false;
      if (!prepareSucceeded && !isResumingPendingPayment && err instanceof Error
        && 'statusCode' in err && [400, 403, 409, 422].includes(Number(err.statusCode))) {
        try {
          // A rejection alone may describe an existing order. Only a successful
          // owner lookup returning null proves this new attempt has no order.
          uncreatedOrder = await apiClient.get(
            `/api/v1/reservations?orderId=${encodeURIComponent(orderId)}&locale=${locale}`,
            { showErrorToast: false },
          ) === null;
        } catch { /* Lookup failure never authorizes another order. */ }
        if (!isCurrentBookingRequest()) {
          if (mountedRef.current) setIsProcessing(false);
          return;
        }
        if (uncreatedOrder) {
          const rejectedUrl = new URL(window.location.href);
          if (rejectedUrl.searchParams.get('resumeOrderId') === orderId) {
            rejectedUrl.searchParams.delete('resumeOrderId');
            window.history.replaceState(null, '', `${rejectedUrl.pathname}${rejectedUrl.search}`);
          }
        }
      }
      if (mountedRef.current) setIsProcessing(false);
      if (isPaymentCheckoutDismissal((err as { code?: unknown } | null)?.code)) {
        if (returnOrderId) void refetchRecovery();
        return;
      }
      if (resumedWithoutPrepare && isQueueAccessRejectionError(err)) {
        // The handoff refused this browser session for the order before any provider
        // checkout; the order stays payable from the session bound to it.
        if (mountedRef.current) setResumeAccessRefused(true);
        toast.error(resumeRefusedCopy.toast);
        if (returnOrderId) void refetchRecovery();
        return;
      }
      if (isPaymentMethodNotAllowedError(err)) {
        // Not a seat failure: keep the seats and let the buyer choose an allowed method.
        setPaymentMethodRejected(true);
        if (returnOrderId) void refetchRecovery();
        return;
      }
      if (uncreatedOrder || isLockFailureMessage(errorMessage)) {
        setLockFailureMessage(localizedRejection
          ?? (isLockFailureMessage(errorMessage)
            ? getLocalizedLockFailureMessage(errorMessage, confirmCopy)
            : locale === 'ko' ? errorMessage : confirmCopy.paymentRequestFailed));
        return;
      }
      toast.error(localizedRejection
        ?? ((locale === 'ko' || isPageLocaleCheckoutError(err)) && errorMessage.trim()
          ? errorMessage
          : confirmCopy.paymentRequestFailed));
      if (returnOrderId) void refetchRecovery();
    }
  }

  // A browser back/BFCache return retains the order context instead of sending
  // the buyer to a generic completion/error screen. Only provider evidence ends it.
  if (returnOrderId && !isProcessing && recovery.reservation &&
    (recovery.state === 'processing' || (recovery.state === 'ended' && recovery.reservation.walletState))) {
    const saved = recovery.reservation;
    return <main className="mx-auto w-full max-w-2xl space-y-6 px-4 py-8 md:px-6">
      <h1 className="text-2xl font-semibold">{checkoutCopy.title}</h1>
      <OrderSummary performanceTitle={saved.performanceTitle} posterUrl={saved.posterUrl}
        showDateTime={saved.showDateTime} venue={saved.venue} seats={saved.seats} />
      <PaymentRecoveryPanel reservation={saved} locale={locale} onCheck={paymentCheck.check}
        checking={paymentCheck.checking} checkedAt={saved.walletState ? paymentCheck.checkedAt : recovery.checkedAt} providerUnavailable={paymentCheck.providerUnavailable}
        onChangeMethod={() => checkoutRestart.restart(saved)}
        onReselect={closeMissing => void checkoutRestart.restart(saved, false, closeMissing)}
        changingMethod={checkoutRestart.restarting} changeError={checkoutRestart.restartError} />
      {(!saved.walletState || saved.walletState === 'checking' || saved.walletState === 'finalizing') && <CheckoutAmountSummary seats={saved.seats} addons={saved.addons ?? []} totalPrice={saved.totalAmount}
        quote={saved.paymentInfo?.providerChargeQuote ?? saved.providerChargeQuote} awaitingResult
        paid={['DONE', 'PARTIAL_CANCELED'].includes(saved.paymentInfo?.status ?? '')} />}
      <Button variant="ghost" onClick={() => router.replace(ticketsPath)}>{checkoutCopy.tickets}</Button>
    </main>;
  }

  const awaitingPreparedSnapshot = recovery.state === 'loading' && preparedReview?.orderId === returnOrderId;
  if (returnOrderId && !isProcessing && !awaitingPreparedSnapshot && recovery.state !== 'ready') {
    const ended = recovery.state === 'ended';
    const checking = recovery.state === 'loading' || recovery.state === 'confirmed' || recovery.state === 'processing';
    return (
      <main className="mx-auto flex min-h-[60vh] w-full max-w-xl flex-col justify-center gap-5 px-6 py-12">
        <section role="status" className="flex flex-col gap-3">
          <h1 className="text-2xl font-bold">{checking ? checkoutCopy.checking : ended ? checkoutCopy.ended : checkoutCopy.unavailable}</h1>
          <p className="text-muted-foreground">{checking ? checkoutCopy.checkingBody : ended ? checkoutCopy.endedBody : checkoutCopy.unavailableBody}</p>
        </section>
        <Button onClick={() => void refetchRecovery()} disabled={recovery.isFetching}>{checkoutCopy.retry}</Button>
        {ended && <Button variant="outline" onClick={() => recovery.reservation
          ? void checkoutRestart.restart(recovery.reservation, false) : void handlePaymentReturnRecovery()}
          disabled={isReselecting || checkoutRestart.restarting}>{checkoutCopy.reselect}</Button>}
        {checkoutRestart.restartError && <p role="alert" className="text-sm text-amber-800">{checkoutRestart.restartError}</p>}
        <Button variant="ghost" onClick={() => router.replace(ticketsPath)}>{checkoutCopy.tickets}</Button>
        <Link className="text-center text-sm text-primary underline" href={getLocalizedPathname('/support', locale)}>{checkoutCopy.support}</Link>
      </main>
    );
  }

  if (!hasSelection) {
    if (paymentReturnError) {
      return (
        <div className="flex min-h-dvh items-center justify-center px-4 py-10">
          <section
            role="alert"
            className="w-full max-w-[420px] rounded-lg border border-red-200 bg-red-50 p-5 text-center"
          >
            <h1 className="text-base font-semibold text-red-800">
              {paymentReturnError.title}
            </h1>
            <p className="mt-2 text-sm text-red-700">
              {paymentReturnError.body}
            </p>
            {paymentReturnError.providerMessage && (
              <p className="mt-3 text-xs text-red-700">
                {paymentReturnError.providerMessage}
              </p>
            )}
            <Button
              type="button"
              className="mt-5 w-full"
              onClick={handlePaymentReturnRecovery}
            >
              {t('paymentRecovery.reselectCta')}
            </Button>
          </section>
        </div>
      );
    }

    return (
      <div className="flex min-h-[50vh] items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  const ctaDisabled = isReselecting || !bookingAvailable
    || lockedMethodMismatch
    || paymentMethodNotAllowed
    || needsCountry
    || (Boolean(returnOrderId) && recovery.state !== 'ready')
    || !!lockFailureMessage
    || showtimeStarted
    || queueAccessClosed
    || resumeRefused
    || !agreed
    || !widgetAgreementAgreed
    || isProcessing
    || !widgetReady
    || Boolean(widgetLoadError)
    || isPaymentDeadlineExpired
    || (requiresOverseasDisclaimer && !overseasDisclaimerAgreed);
  const ctaText = !bookingAvailable
    ? bookingDisabledMessage
    : showtimeStarted
    ? showtimeClosedMessage
    : resumeRefused
    ? resumeRefusedCopy.title
    : queueAccessClosed
    ? queueAccessCopy.title
    : lockFailureMessage
    ? t('paymentRecovery.reselectPrompt')
    : isPaymentDeadlineExpired
    ? t('paymentRecovery.expiredCta')
    : isProcessing
    ? confirmCopy.processing
    : paymentMethodNotAllowed
    ? checkoutCopy.chooseAnotherMethod
    : widgetLoadError
    ? widgetLoadError
    : needsCountry
    ? checkoutCopy.countryRequired
    : requiresOverseasDisclaimer && !overseasDisclaimerAgreed
    ? t('paymentDisclaimer.ctaPending')
    : !agreed
      ? confirmCopy.agreeTerms
      : !widgetAgreementAgreed
      ? confirmCopy.agreePaymentTerms
      : visibleQuote
      ? `${visibleQuote.currency} ${visibleQuote.amountDecimal} ${checkoutCopy.pay}`
      : requiresOverseasDisclaimer
      ? checkoutCopy.reviewCharge
      : t('paymentDisclaimer.payNow');

  return (
    <div className="flex min-h-dvh flex-col bg-background">
      <ConfirmHeader backLabel={holderId ? getTicketAddonCopy(locale).back : undefined} onExpire={handleExpire} onBack={handlePaymentReturnRecovery} disabled={isProcessing || isReselecting} />
      <main className="mx-auto grid w-full max-w-7xl flex-1 items-start gap-6 px-4 py-6 md:px-8 lg:grid-cols-[minmax(0,1fr)_minmax(340px,400px)] lg:gap-8">
        <div className="space-y-6 rounded-2xl border border-border bg-white p-4 sm:p-6">
          <h1 className="text-2xl font-bold tracking-tight md:text-3xl">{holderId ? getTicketAddonCopy(locale).title : checkoutCopy.title}</h1>
          <OrderSummary performanceTitle={performanceTitle ?? ''} posterUrl={posterUrl}
            showDateTime={showDateTime ?? ''} venue={venue ?? ''} seats={selectedSeats} />
          <Separator />
          <BookerInfoSection userName={bookerInfo.name} userPhone={bookerInfo.phone}
            userEmail={user?.email} emailVerified={user?.isEmailVerified} onUpdate={handleBookerUpdate} />
          <Separator />
          <TermsAgreement performanceId={performanceId} onAgreementChange={handleAgreementChange} />
        </div>
        <Card className="gap-5 border-border bg-white shadow-sm lg:sticky lg:top-6">
          <CardHeader className="gap-5 px-4 sm:px-6">
            {(!holderId || paymentDeadlineAt) && <PaymentDeadlineBanner paymentDeadlineAt={paymentDeadlineAt} lockExpiresAt={holderId ? null : lockExpiresAt} />}
            <CheckoutAmountSummary reviewSelection seats={selectedSeats} addons={selectedAddons} totalPrice={totalPrice} quote={visibleQuote ?? undefined} />
          </CardHeader>
          <CardContent className="space-y-5 px-4 sm:px-6">
        {paymentReturnError && (
          <section role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4">
            <p className="text-sm font-semibold text-red-800">
              {paymentReturnError.title}
            </p>
            <p className="mt-1 text-sm text-red-700">
              {paymentReturnError.body}
            </p>
            {paymentReturnError.providerMessage && (
              <p className="mt-2 text-xs text-red-700">
                {paymentReturnError.providerMessage}
              </p>
            )}
          </section>
        )}

        {lockFailureMessage && (
          <section role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4">
            <p className="text-sm font-medium text-red-700">{lockFailureMessage}</p>
            <Button
              type="button"
              variant="outline"
              className="mt-3"
              onClick={handleLockFailureRecovery}
              disabled={isReselecting || isProcessing}
            >
              {t('paymentRecovery.reselectCta')}
            </Button>
          </section>
        )}

        {showtimeStarted && !lockFailureMessage && (
          <section role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4">
            <p className="text-sm font-medium text-red-700">{showtimeClosedMessage}</p>
            <Button
              type="button"
              variant="outline"
              className="mt-3"
              onClick={handlePaymentReturnRecovery}
              disabled={isReselecting || isProcessing}
            >
              {t('paymentRecovery.reselectCta')}
            </Button>
          </section>
        )}

        {queueAccessClosed && !showtimeStarted && (
          <section role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4">
            <p className="text-sm font-semibold text-red-700">{queueAccessCopy.title}</p>
            <p className="mt-1 text-sm text-red-700">{queueAccessCopy.body}</p>
            {/* Rejoining cancels the pending order and releases the seats, so it must
                not run while prepare or the provider handoff is in flight. */}
            <Button
              type="button"
              variant="outline"
              className="mt-3"
              onClick={handlePaymentReturnRecovery}
              disabled={isReselecting || isProcessing}
            >
              {queueAccessCopy.rejoin}
            </Button>
          </section>
        )}

        {resumeRefused && !showtimeStarted && (
          <section role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4">
            <p className="text-sm font-semibold text-red-700">{resumeRefusedCopy.title}</p>
            <p className="mt-1 text-sm text-red-700">{resumeRefusedCopy.body}</p>
            {/* Rejoining cancels this order and releases its seats. */}
            <Button
              type="button"
              variant="outline"
              className="mt-3"
              onClick={handlePaymentReturnRecovery}
              disabled={isReselecting || isProcessing}
            >
              {queueAccessCopy.rejoin}
            </Button>
          </section>
        )}

        {isPaymentDeadlineExpired && !queueAccessClosed && !resumeRefused && !showtimeStarted && (
          <section role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4">
            <p className="text-sm font-semibold text-red-700">
              {t('paymentRecovery.expiredTitle')}
            </p>
            <p className="mt-1 text-sm text-red-700">
              {t('paymentRecovery.expiredBody')}
            </p>
            <Button
              type="button"
              variant="outline"
              className="mt-3"
              onClick={handlePaymentReturnRecovery}
              disabled={isReselecting || isProcessing}
            >
              {t('paymentRecovery.reselectCta')}
            </Button>
          </section>
        )}

        {!bookingAvailable && (
          <section role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-4">
            <p className="text-sm font-semibold text-amber-800">
              {bookingDisabledMessage}
            </p>
          </section>
        )}

        {/* Payment Widget */}
        {restoredMethod && (
          <section role="status" className="flex flex-col gap-2 border-t border-border pt-4">
            <p className="text-sm">{checkoutCopy.savedMethod}: <strong>{getCheckoutMethodLabel(restoredMethod, locale)}</strong></p>
            {lockedMethodMismatch && <p className="text-sm text-muted-foreground">{checkoutCopy.methodLocked}</p>}
          </section>
        )}
        {paymentMethodNotAllowed && (selectionNotPayable || !lockedMethodMismatch) && (
          <section role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4">
            <p className="text-sm font-medium text-red-700">{checkoutCopy.methodNotAllowed}</p>
          </section>
        )}
        {needsCountry && (
          <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
            <p>{checkoutCopy.countryRequired}</p>
            <Link href={countrySettingsHref()} className="text-primary underline">{visibleCopy.mypage.tabs.settings}</Link>
          </div>
        )}
        <section className="space-y-3" inert={isProcessing}>
          <h2 className="text-base font-semibold">{confirmCopy.paymentMethod}</h2>
          {user && bookingAvailable && (
            <TossPaymentWidget
              allowVirtualAccount={performanceMethods?.includes('VIRTUAL_ACCOUNT')}
              ref={paymentWidgetRef}
              orderId={orderId}
              orderName={orderName}
              amount={totalPrice}
              performanceId={performanceId}
              customerKey={user.id}
              customerName={bookerInfo.name}
              customerEmail={user.email}
              customerMobilePhone={bookerInfo.phone}
              customerCountry={user.country}
              selectedSeats={selectedSeats.map(toFloorAwareSeatSelection)}
              initialPaymentMethod={recovery.reservation?.checkoutPaymentMethod ?? undefined}
              onReady={handleWidgetReady}
              onPaymentMethodChange={handlePaymentMethodChange}
              onWidgetAgreementChange={handleWidgetAgreementChange}
              onPaymentDeadlineChange={handlePaymentDeadlineChange}
              onLoadError={setWidgetLoadError}
            />
          )}
          {selectedPaymentMethod?.paymentMethod.method === 'VIRTUAL_ACCOUNT' &&
            <p className="text-sm leading-relaxed text-muted-foreground">{checkoutCopy.virtualAccountRefundNotice}</p>}
          {selectedPaymentMethod?.paymentMethod.provider === 'PAYPAL' && (
            <aside aria-label={checkoutCopy.paypalReturnTitle} className="space-y-1 rounded-lg border border-primary/20 bg-primary/5 p-4">
              <h3 className="text-sm font-semibold">{checkoutCopy.paypalReturnTitle}</h3>
              <p className="text-sm leading-relaxed text-muted-foreground">{checkoutCopy.paypalReturnBody}</p>
            </aside>
          )}
        </section>

        {requiresOverseasDisclaimer && (
          <section className="space-y-2 border-t border-border pt-5">
            <p className="text-sm font-semibold text-foreground">
              {t('paymentDisclaimer.title')}
            </p>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('paymentDisclaimer.description')}
            </p>
            <div className="mt-3 space-y-2 text-sm text-foreground">
              <p>{checkoutCopy.chargeNotice}</p>
              <p>{t('paymentDisclaimer.refundDelay')}</p>
            </div>
            <label className="mt-4 flex items-start gap-3">
              <input
                type="checkbox"
                checked={overseasDisclaimerAgreed}
                onChange={(event) => setOverseasDisclaimerAgreed(event.target.checked)}
                aria-label={confirmCopy.overseasDisclaimerAria}
                className="mt-0.5 size-4 rounded border border-input text-primary focus:ring-primary"
              />
              <span className="text-sm font-medium text-foreground">
                {t('paymentDisclaimer.checkboxLabel')}
              </span>
            </label>
          </section>
        )}

          </CardContent>
          <CardFooter className="flex-col gap-5 px-4 sm:px-6">
            <Button className="hidden min-h-12 w-full whitespace-normal text-base lg:inline-flex" disabled={ctaDisabled} onClick={handlePayment}>
              {isProcessing && <Loader2 className="size-4 animate-spin" />}{ctaText}
            </Button>
            <p className="w-full border-t border-border pt-5 text-center text-sm text-muted-foreground">
              {checkoutCopy.help}{' '}<Link className="text-primary underline underline-offset-4" href={getLocalizedPathname('/support', locale)}>{checkoutCopy.support}</Link>
            </p>
          </CardFooter>
        </Card>
      </main>
      <div className="sticky bottom-0 z-30 space-y-2 border-t border-border bg-background/95 p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] backdrop-blur lg:hidden">
        <p className="flex justify-between gap-3 text-sm"><span className="text-muted-foreground">{visibleQuote ? checkoutCopy.charge : checkoutCopy.orderTotal}</span><strong className="tabular-nums">{visibleQuote ? `${visibleQuote.currency} ${visibleQuote.amountDecimal}` : `KRW ${totalPrice.toLocaleString('en-US')}`}</strong></p>
        <Button className="min-h-12 w-full whitespace-normal text-base" disabled={ctaDisabled} onClick={handlePayment}>
          {isProcessing && <Loader2 className="size-4 animate-spin" />}{ctaText}
        </Button>
      </div>
    </div>
  );
}

export default function ConfirmPage() {
  return (
    <AuthGuard>
      <ConfirmPageContent />
    </AuthGuard>
  );
}

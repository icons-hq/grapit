'use client';

import { useState } from 'react';
import Link from 'next/link';
import { getWalletRecoveryCopy, type ReservationDetail, type SupportedLocale } from '@grabit/shared';
import { getPaymentRecoveryCopy } from '@/lib/booking/payment-recovery-copy';
import { getCheckoutCopy } from '@/lib/booking/checkout-copy';
import { parseServerDeadline } from '@/lib/booking/queue-access';
import { useServerTimeReached } from '@/hooks/use-server-clock';
import { apiClient } from '@/lib/api-client';
import { getLocalizedPathname } from '@/components/i18n/locale-switcher';
import { Button } from '@/components/ui/button';

type Props = {
  reservation: Pick<ReservationDetail, 'walletState' | 'walletReview' | 'tossOrderId' | 'addonTicketItemId'> &
    Partial<Pick<ReservationDetail, 'showDateTime' | 'paymentDeadlineAt'>>;
  locale: SupportedLocale;
  onCheck?: () => void | Promise<unknown>;
  checking?: boolean;
  checkedAt?: number;
  providerUnavailable?: boolean;
  onReselect?: (closeMissing?: true) => void;
  changingMethod?: boolean;
  changeError?: string | null;
};

export function WalletRecoveryPanel({ reservation, locale, onCheck, checking, checkedAt, providerUnavailable,
  onReselect, changingMethod, changeError }: Props) {
  const [report, setReport] = useState<'idle' | 'sending' | 'received' | 'error'>('idle');
  const copy = getWalletRecoveryCopy(locale);
  const recovery = getPaymentRecoveryCopy(locale);
  const state = reservation.walletState!;
  const review = reservation.walletReview;
  const reported = review?.chargeReported || report === 'received';
  const lastCheck = Math.max(checkedAt ?? 0, Date.parse(review?.checkedAt ?? '') || 0);
  const date = (value: string | number) => new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));
  const showtime = parseServerDeadline(reservation.showDateTime);
  const showStarted = useServerTimeReached(showtime);
  const deadlinePassed = useServerTimeReached(parseServerDeadline(reservation.paymentDeadlineAt));
  const futureShow = !reservation.showDateTime || (showtime !== null && !showStarted);
  const canRebook = futureShow && (state === 'expired' || state === 'ended' || state === 'buyer_closed' || state === 'refunded') && onReselect;
  const canClose = futureShow && state === 'checking' && review?.canCloseAndRebook && !reported && !providerUnavailable && onReselect;

  async function reportCharge() {
    setReport('sending');
    try {
      await apiClient.post('/api/v1/payments/wallet/charge-report', { orderId: reservation.tossOrderId }, { showErrorToast: false });
      setReport('received');
    } catch { setReport('error'); }
  }

  return <section aria-label={copy[state]} className="space-y-3 rounded-xl border border-primary/20 bg-primary/5 p-5">
    <h2 className="text-lg font-semibold">{copy[state]}</h2>
    {(state === 'checking' || state === 'finalizing') && <>
      <p>{copy.tracking}</p>
      {deadlinePassed && <p className="text-sm">{reservation.addonTicketItemId ? recovery.addonDeadlinePassed : recovery.deadlinePassed}</p>}
      {lastCheck > 0 && <p className="text-sm">{recovery.lastChecked} · {date(lastCheck)}</p>}
      {review?.nextCheckAt && <p className="text-sm">{copy.next} · {date(review.nextCheckAt)}</p>}
      {(reported || review?.supportOpened) && <p role="status">{reported ? copy.reported : copy.opened}</p>}
      {providerUnavailable && <p role="alert">{recovery.providerUnavailable}</p>}
      {report === 'error' && <p role="alert">{copy.reportError}</p>}
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => void onCheck?.()} disabled={!onCheck || checking}>{checking ? recovery.checking : recovery.check}</Button>
      </div>
    </>}
    {canClose && <p>{copy.missing}</p>}
    {canClose && reservation.addonTicketItemId && <p>{copy.addonRetryWindow}</p>}
    {(canClose || state === 'buyer_closed') && <p className="text-sm">{copy.lateCharge}</p>}
    {(state === 'checking' || state === 'buyer_closed') && !reported && <Button variant="outline"
      disabled={!reservation.tossOrderId || report === 'sending' || changingMethod} onClick={() => void reportCharge()}>{copy.report}</Button>}
    {state === 'buyer_closed' && reported && <p role="status">{copy.reported}</p>}
    {state === 'buyer_closed' && report === 'error' && <p role="alert">{copy.reportError}</p>}
    {canClose && <Button onClick={() => onReselect?.(true)} disabled={changingMethod || checking || report === 'sending'}>{reservation.addonTicketItemId ? copy.closeAddon : copy.closeMissing}</Button>}
    {canRebook && reservation.addonTicketItemId && <p>{copy.addonAvailability}</p>}
    {canRebook && <Button onClick={() => onReselect?.()} disabled={changingMethod}>
      {reservation.addonTicketItemId ? copy.retryAddon : copy.rebook}
    </Button>}
    {changeError && <p role="alert">{changeError}</p>}
    <Link className="block text-sm text-primary underline" href={getLocalizedPathname('/support', locale)}>{getCheckoutCopy(locale).support}</Link>
  </section>;
}

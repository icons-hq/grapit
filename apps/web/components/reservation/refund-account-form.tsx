'use client';

import { useId, useState, type FormEvent } from 'react';
import { TOSS_BANKS, refundAccountCorrectionSchema, type RefundTimeline, type SupportedLocale } from '@grabit/shared';
import { apiClient, ApiClientError } from '@/lib/api-client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent } from '@/components/ui/card';

import { refundAccountCopy } from '@/lib/booking/refund-account-copy';

export function RefundAccountForm({ reservationId, reservationNumber, performanceTitle, correction, locale, refresh }: {
  reservationId: string; reservationNumber: string; performanceTitle: string; correction: NonNullable<RefundTimeline['accountCorrection']>;
  locale: SupportedLocale; refresh: () => Promise<unknown>;
}) {
  const labels = refundAccountCopy[locale];
  const id = useId();
  const [status, setStatus] = useState<'idle' | 'submitting' | 'accepted'>('idle');
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (status !== 'idle') return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const input = refundAccountCorrectionSchema.safeParse({ requestId: correction.requestId, bank: fields.get('bank'),
      holderName: fields.get('holderName'), accountNumber: fields.get('accountNumber') });
    if (!input.success) { setError(labels.invalid); return; }
    if (input.data.accountNumber !== String(fields.get('confirm')).replace(/[\s-]/g, '')) { setError(labels.mismatch); return; }
    setError(''); setStatus('submitting');
    try {
      await apiClient.post(`/api/v1/reservations/${reservationId}/refund/account`, input.data, { showErrorToast: false });
      form.reset(); setStatus('accepted');
    } catch (cause) {
      setStatus('idle');
      const http = cause instanceof ApiClientError ? cause.statusCode : null;
      setError(http === 422 ? labels.owner : http === 400 ? labels.duplicate : labels.retry);
    }
    await refresh();
  }
  return <Card data-analytics-private className="my-4 border-primary/25 py-5"><CardContent className="space-y-4">
    <div className="space-y-1"><h2 className="text-lg font-semibold">{labels.title}</h2>
      <p className="break-words text-sm text-muted-foreground">{performanceTitle} · {reservationNumber}</p></div>
    {status === 'accepted' ? <p role="status">{labels.done}</p> : <>
      <p className="text-sm text-muted-foreground">{labels.info}</p>
      <p className="text-sm">{labels.amount} <strong>{new Intl.NumberFormat(locale, { style: 'currency', currency: 'KRW' }).format(correction.refundableAmount)}</strong></p>
      <form autoComplete="off" onSubmit={submit} className="grid gap-4 sm:grid-cols-2">
        <label className="grid gap-1 text-sm font-medium">{labels.bank}
          <select name="bank" required defaultValue="" className="h-10 rounded-md border bg-background px-3">
            <option value="" disabled>{labels.choose}</option>
            {Object.entries(TOSS_BANKS).sort(([,a],[,b]) => a[locale === 'ko' ? 0 : 1].localeCompare(b[locale === 'ko' ? 0 : 1], locale))
              .map(([code, names]) => <option key={code} value={code}>{names[locale === 'ko' ? 0 : 1]}</option>)}
          </select></label>
        <label className="grid gap-1 text-sm font-medium">{labels.holder}<Input name="holderName" required maxLength={60} autoComplete="off" /></label>
        <label className="grid gap-1 text-sm font-medium">{labels.number}<Input name="accountNumber" required inputMode="numeric" maxLength={40} autoComplete="off" /></label>
        <label className="grid gap-1 text-sm font-medium">{labels.repeat}<Input name="confirm" required inputMode="numeric" maxLength={40} autoComplete="off" /></label>
        {error && <p id={id} role="alert" className="text-sm text-destructive sm:col-span-2">{error}</p>}
        <Button type="submit" disabled={status === 'submitting'} aria-describedby={error ? id : undefined} className="sm:col-span-2">
          {status === 'submitting' ? labels.sending : labels.submit}</Button>
      </form>
    </>}
  </CardContent></Card>;
}

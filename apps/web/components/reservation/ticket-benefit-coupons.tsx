'use client';

import { useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Gift, Loader2 } from 'lucide-react';
import { BENEFIT_NOT_OPEN, buyerBenefitOpensAt } from '@grabit/shared';
import { useServerTimeReached } from '@/hooks/use-server-clock';
import type { BenefitEntitlement, BenefitRedemptionRequest, BenefitRedemptionResponse, TicketItem } from '@grabit/shared';
import { Button } from '@/components/ui/button';
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { useBuyerBenefitRedeem } from '@/hooks/use-buyer-benefit-redeem';
import { getVisibleCopy } from '@/lib/i18n/visible-copy';
import { useAuthStore } from '@/stores/use-auth-store';

type Locale = keyof BenefitEntitlement['displayCopy'];
type State = 'available' | 'used' | 'inactive';

const CORRECTED_NOTICE = {
  ko: '이전 사용 기록이 미지급으로 정정됐습니다. 최신 쿠폰 상태를 확인해 주세요.',
  en: 'The earlier redemption was corrected because the benefit was not handed over. Check the current coupon status.',
  th: 'บันทึกการใช้สิทธิ์ก่อนหน้าได้รับการแก้ไขแล้วเนื่องจากยังไม่ได้รับสิทธิ์ กรุณาตรวจสอบสถานะคูปองล่าสุด',
  'zh-CN': '此前的核销记录已更正为未发放。请查看券的最新状态。',
} as const;

const OPENING_NOTICE = {
  ko: '공연 당일 0시(한국시간)부터 현장 직원이 사용할 수 있습니다.',
  en: 'On-site staff can redeem this benefit from midnight on the show date (Korea time).',
  th: 'เจ้าหน้าที่หน้างานสามารถใช้สิทธิ์นี้ได้ตั้งแต่เวลา 00:00 น. ของวันแสดง ตามเวลาเกาหลี',
  'zh-CN': '演出当天韩国时间零点起，可由现场工作人员核销。',
} as const;

// Every warning is shown together, regardless of the app's current language.
export const BENEFIT_USE_WARNINGS = [
  { lang: 'ko', label: '한국어', text: '현장 직원만 눌러주세요. 고객님은 직접 누르지 마세요. 사용 처리하면 이 베네핏 1개가 즉시 사용되며 취소하거나 다시 사용할 수 없습니다.' },
  { lang: 'en', label: 'English', text: 'For on-site staff only. Customers must not tap this button. Confirming immediately uses one benefit. It cannot be undone or used again.' },
  { lang: 'zh-CN', label: '中文', text: '仅限现场工作人员操作。顾客请勿自行点击。确认后将立即核销 1 份权益，无法撤销或再次使用。' },
  { lang: 'th', label: 'ภาษาไทย', text: 'สำหรับเจ้าหน้าที่หน้างานเท่านั้น ลูกค้าห้ามกดด้วยตนเอง เมื่อยืนยันจะใช้สิทธิ์ 1 รายการทันที ไม่สามารถยกเลิกหรือใช้ซ้ำได้' },
] as const;

export const BENEFIT_DUPLICATE_WARNINGS = [
  { lang: 'ko', text: '이미 사용된 베네핏입니다. 다시 제공하지 마세요.' },
  { lang: 'en', text: 'This benefit has already been used. Do not provide it again.' },
  { lang: 'zh-CN', text: '此权益已使用，请勿重复提供。' },
  { lang: 'th', text: 'สิทธิ์นี้ถูกใช้แล้ว ห้ามมอบสิทธิ์ซ้ำ' },
] as const;

export const BENEFIT_UNCERTAIN_WARNINGS = [
  { lang: 'ko', text: '사용 결과를 아직 확인하지 못했습니다. 확인될 때까지 베네핏을 제공하지 마세요. 같은 시도의 결과를 다시 확인해주세요.' },
  { lang: 'en', text: 'The result of this attempt is not yet confirmed. Do not provide the benefit until it is confirmed. Check the same attempt again.' },
  { lang: 'zh-CN', text: '本次操作的结果尚未确认。确认前请勿提供权益。请再次查询同一次操作的结果。' },
  { lang: 'th', text: 'ยังยืนยันผลของรายการนี้ไม่ได้ ห้ามมอบสิทธิ์จนกว่าจะยืนยันผล โปรดตรวจสอบผลของรายการเดิมอีกครั้ง' },
] as const;

const RECOVERY_COPY = {
  ko: { title: '사용 결과 확인이 필요합니다', retry: '같은 시도의 결과 다시 확인' },
  en: { title: 'Confirm this attempt’s result', retry: 'Check the same attempt again' },
  'zh-CN': { title: '请确认本次操作结果', retry: '再次查询同一次操作的结果' },
  th: { title: 'ต้องยืนยันผลของรายการนี้', retry: 'ตรวจสอบผลของรายการเดิมอีกครั้ง' },
} as const;

const DUPLICATE_COPY = {
  ko: { title: '이미 사용된 베네핏', previousUse: '이전 사용 시각' },
  en: { title: 'Benefit already used', previousUse: 'Previously used at' },
  'zh-CN': { title: '此权益已使用', previousUse: '上次使用时间' },
  th: { title: 'สิทธิ์นี้ถูกใช้แล้ว', previousUse: 'เวลาที่ใช้สิทธิ์ก่อนหน้า' },
} as const;

const COPY = {
  ko: { paid: '추가 구매', open: '현장 사용', title: '베네핏을 사용 처리할까요?', cancel: '취소', confirm: '직원이 확인하고 1개 사용 처리', used: '사용 완료', close: '닫기', error: '사용 결과를 확인하지 못했습니다. 지급하기 전에 같은 버튼으로 다시 확인해주세요.', inactive: '현재 사용할 수 없는 베네핏입니다.', missing: '티켓 정보를 새로고침한 뒤 다시 시도해주세요.' },
  en: { paid: 'Purchased', open: 'Use at venue', title: 'Use this benefit?', cancel: 'Cancel', confirm: 'Staff: confirm and use one', used: 'Used', close: 'Close', error: 'The result could not be confirmed. Retry the same button before handing over the benefit.', inactive: 'This benefit is not available for use.', missing: 'Refresh your ticket details and try again.' },
  'zh-CN': { paid: '加购', open: '现场使用', title: '确认核销此权益？', cancel: '取消', confirm: '工作人员确认并核销 1 份', used: '已使用', close: '关闭', error: '暂时无法确认结果。请在发放权益前再次点击同一按钮确认。', inactive: '此权益当前无法使用。', missing: '请刷新票券信息后重试。' },
  th: { paid: 'ซื้อเพิ่มเติม', open: 'ใช้ที่งาน', title: 'ยืนยันใช้สิทธิ์นี้หรือไม่?', cancel: 'ยกเลิก', confirm: 'เจ้าหน้าที่ยืนยันและใช้ 1 สิทธิ์', used: 'ใช้แล้ว', close: 'ปิด', error: 'ยังยืนยันผลไม่ได้ โปรดกดปุ่มเดิมเพื่อตรวจสอบอีกครั้งก่อนมอบสิทธิ์', inactive: 'ยังไม่สามารถใช้สิทธิ์นี้ได้', missing: 'โปรดรีเฟรชข้อมูลบัตรแล้วลองอีกครั้ง' },
} as const;

function stateOf(benefit: BenefitEntitlement, status: TicketItem['status']): State {
  if (benefit.state === 'redeemed') return 'used';
  return status === 'ACTIVE' && benefit.state === 'active' ? 'available' : 'inactive';
}

function usedAt(value: string, locale: Locale) {
  return new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Seoul' }).format(new Date(value)) + ' KST';
}

interface TicketBenefitCouponsProps {
  reservationId: string;
  ticketItemId: string;
  showDateTime: string;
  benefits: BenefitEntitlement[];
  ticketStatus: TicketItem['status'];
  token: string | null;
  seatLabel: string;
  locale: Locale;
}

export function TicketBenefitCoupons(props: TicketBenefitCouponsProps) {
  const userId = useAuthStore((state) => state.user?.id);
  // A pending receipt belongs to one authenticated owner and ticket. Never
  // carry an old account's request into a newly selected account/reservation.
  return <TicketBenefitCouponList key={`${userId ?? ''}:${props.reservationId}:${props.ticketItemId}`} {...props} />;
}

function TicketBenefitCouponList({ reservationId, ticketItemId, showDateTime, benefits, ticketStatus, token, seatLabel, locale }: TicketBenefitCouponsProps) {
  const copy = COPY[locale];
  const labels = getVisibleCopy(locale).bookingExtra.completeCard.benefits;
  const mutation = useBuyerBenefitRedeem(reservationId);
  const redemptionOpen = useServerTimeReached(buyerBenefitOpensAt(showDateTime));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, BenefitRedemptionResponse>>({});
  const [error, setError] = useState<string | null>(null);
  const attempts = useRef(new Map<string, BenefitRedemptionRequest>());
  const [unresolvedAttempts, setUnresolvedAttempts] = useState<Record<string, BenefitRedemptionRequest>>({});
  const submitting = useRef(false);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const currentBenefits = benefits.map((benefit) => {
    const result = results[benefit.id];
    if (result?.outcome === 'duplicate') return {
      ...(result.benefitEntitlement ?? benefit), state: 'redeemed' as const,
      redeemedAt: result.priorRedemption.redeemedAt,
    };
    return result?.benefitEntitlement ?? benefit;
  });
  const selected = currentBenefits.find((benefit) => benefit.id === selectedId);
  const selectedState = selected ? stateOf(selected, ticketStatus) : 'inactive';
  const unresolvedAttempt = selectedId ? unresolvedAttempts[selectedId] : undefined;
  // Only this device's successful receipt proves a new handover. A refresh may
  // discover that another device already used the coupon while this dialog was
  // open; that state must never look like a newly successful confirmation.
  const confirmedHere = selectedId !== null && results[selectedId]?.outcome === 'redeemed';
  const showAlreadyUsed = selectedState === 'used' && !confirmedHere && !unresolvedAttempt;
  const kindLabel = (benefit: BenefitEntitlement) => benefit.kind === 'paid' ? copy.paid : benefit.kind === 'included' ? labels.included : labels.limited;
  const stateLabel = (state: State) => state === 'used' ? labels.used : state === 'inactive' ? labels.inactive :
    redemptionOpen ? labels.available : { ko: '미사용', en: 'Unused', th: 'ยังไม่ได้ใช้', 'zh-CN': '未使用' }[locale];

  async function confirmUse() {
    if (!selected || submitting.current) return;
    let request = attempts.current.get(selected.id);
    if (!request) {
      if (!redemptionOpen || selectedState !== 'available') return;
      if (!token) { setError(copy.missing); return; }
      request = { token, showtimeId: selected.showtimeId, benefitEntitlementId: selected.id, deviceAttemptId: crypto.randomUUID(), confirmed: true };
      attempts.current.set(selected.id, request);
      setUnresolvedAttempts((previous) => ({ ...previous, [selected.id]: request! }));
    }
    submitting.current = true;
    setError(null);
    try {
      // Preserve the entire original request: a refetch can rotate/remove the
      // QR token after an accepted request, but replay is bound to its token too.
      const result = await mutation.mutateAsync(request);
      attempts.current.delete(selected.id);
      setUnresolvedAttempts((previous) => { const next = { ...previous }; delete next[selected.id]; return next; });
      if (result.outcome === 'redeemed' || result.outcome === 'duplicate') {
        setResults((previous) => ({ ...previous, [selected.id]: result }));
      } else {
        setError(result.rejectionReason === BENEFIT_NOT_OPEN ? OPENING_NOTICE[locale] :
          result.rejectionReason === 'BENEFIT_REDEMPTION_CORRECTED' ? CORRECTED_NOTICE[locale] : copy.inactive);
      }
    } catch {
      // Keep this attempt id on all retries, including closing/reopening after
      // a lost response, so one confirmation never becomes a second use.
      setError(copy.error);
    } finally {
      submitting.current = false;
    }
  }

  return <div data-testid={`ticket-benefits-${ticketItemId}`} className="mt-4 border-t border-border pt-4">
    <h4 className="flex items-center gap-2 text-sm font-semibold text-foreground"><Gift className="h-4 w-4" aria-hidden="true" />{labels.title}</h4>
    {!redemptionOpen && currentBenefits.some(b => stateOf(b, ticketStatus) === 'available') &&
      <p className="mt-2 text-sm text-muted-foreground">{OPENING_NOTICE[locale]}</p>}
    {currentBenefits.length === 0 ? <p className="mt-2 text-sm text-muted-foreground">{labels.empty}</p> : <ul className="mt-3 flex flex-col gap-2">
      {currentBenefits.map((benefit) => {
        const state = stateOf(benefit, ticketStatus);
        const same = currentBenefits.filter((candidate) => candidate.benefitIdentity === benefit.benefitIdentity && candidate.kind === benefit.kind);
        const unit = same.length > 1 ? ` ${same.findIndex((candidate) => candidate.id === benefit.id) + 1}/${same.length}` : '';
        const name = benefit.displayCopy[locale].name;
        return <li key={benefit.id} data-testid={`benefit-coupon-${benefit.id}`} className="rounded-xl border border-border bg-muted/40 p-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <p className="min-w-0 flex-1 break-words text-sm font-semibold text-foreground">{name}{unit}</p>
            <div className="flex flex-wrap gap-1 text-xs"><Badge variant="outline">{kindLabel(benefit)}</Badge><Badge variant={state === 'available' ? 'default' : state === 'used' ? 'secondary' : 'outline'}>{stateLabel(state)}</Badge></div>
          </div>
          {state === 'used' && benefit.redeemedAt && <p className="mt-2 text-xs text-muted-foreground">{labels.redeemedAt.replace('{date}', usedAt(benefit.redeemedAt, locale))}</p>}
          {((state === 'available' && redemptionOpen) || unresolvedAttempts[benefit.id]) && <Button type="button" variant="outline" size="sm" className="mt-3 min-h-11 w-full" disabled={!token && !unresolvedAttempts[benefit.id]}
            aria-label={`${name}${unit} ${unresolvedAttempts[benefit.id] ? RECOVERY_COPY[locale].retry : copy.open}`} onClick={() => { setError(null); setSelectedId(benefit.id); }}>{unresolvedAttempts[benefit.id] ? RECOVERY_COPY[locale].retry : copy.open}</Button>}
        </li>;
      })}
    </ul>}
    <AlertDialog open={Boolean(selectedId)} onOpenChange={(open) => { if (!open && !submitting.current) setSelectedId(null); }}>
      <AlertDialogContent className="max-h-[92dvh] max-w-[calc(100%-2rem)] overflow-y-auto rounded-2xl p-5 sm:max-w-lg" onOpenAutoFocus={(event) => { event.preventDefault(); cancelButton.current?.focus(); }}>
        <AlertDialogHeader>
          <AlertDialogTitle className="pr-5 leading-7">{unresolvedAttempt ? RECOVERY_COPY[locale].title : showAlreadyUsed ? DUPLICATE_COPY[locale].title : selectedState === 'used' ? copy.used : copy.title}</AlertDialogTitle>
          <AlertDialogDescription className="break-words text-left">{selected?.displayCopy[locale].name} · {seatLabel}</AlertDialogDescription>
        </AlertDialogHeader>
        {unresolvedAttempt ? <div role="alert" data-testid="benefit-uncertain-warning" className="flex flex-col gap-3 rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-foreground">
          <AlertTriangle className="h-7 w-7 text-destructive" aria-hidden="true" />
          {BENEFIT_UNCERTAIN_WARNINGS.map((warning) => <p key={warning.lang} lang={warning.lang} className="text-sm font-semibold leading-relaxed">{warning.text}</p>)}
        </div> : showAlreadyUsed ? <div role="alert" data-testid="benefit-duplicate-warning" className="flex flex-col gap-3 rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-foreground">
          <AlertTriangle className="h-7 w-7 text-destructive" aria-hidden="true" />
          {BENEFIT_DUPLICATE_WARNINGS.map((warning) => <p key={warning.lang} lang={warning.lang} className="text-sm font-semibold leading-relaxed">{warning.text}</p>)}
          {selected?.redeemedAt && <p className="text-sm">{DUPLICATE_COPY[locale].previousUse}: {usedAt(selected.redeemedAt, locale)}</p>}
        </div> : selectedState === 'used' ? <div role="status" className="flex flex-col gap-3 rounded-xl bg-primary/5 p-4 text-primary">
          <CheckCircle2 className="h-7 w-7" aria-hidden="true" />
          <p className="font-semibold">사용 완료 · Used · 已使用 · ใช้แล้ว</p>
          {selected?.redeemedAt && <p className="text-sm">{usedAt(selected.redeemedAt, locale)}</p>}
        </div> : <div className="flex flex-col gap-3 rounded-xl border border-destructive/30 bg-destructive/5 p-4" data-testid="benefit-use-warning">
          {BENEFIT_USE_WARNINGS.map((warning) => <p key={warning.lang} lang={warning.lang} className="text-sm leading-relaxed text-foreground"><strong className="mb-0.5 block text-xs">{warning.label}</strong>{warning.text}</p>)}
        </div>}
        {error && selectedState !== 'used' && !unresolvedAttempt && <p role="alert" className="text-sm font-semibold text-destructive">{error}</p>}
        {selectedState === 'inactive' && !error && !unresolvedAttempt && <p role="alert" className="text-sm text-muted-foreground">{copy.inactive}</p>}
        <AlertDialogFooter className="sticky -bottom-5 -mx-5 -mb-5 gap-2 border-t bg-background p-5 sm:flex-col">
          {selectedState === 'used' && !unresolvedAttempt ? <AlertDialogCancel ref={cancelButton} className="min-h-11 w-full">{copy.close}</AlertDialogCancel> : <>
            <Button type="button" className="min-h-12 w-full whitespace-normal" disabled={mutation.isPending || (!unresolvedAttempt && (selectedState !== 'available' || !token || !redemptionOpen))} onClick={() => { void confirmUse(); }}>
              {mutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}{unresolvedAttempt ? RECOVERY_COPY[locale].retry : copy.confirm}
            </Button>
            <AlertDialogCancel ref={cancelButton} className="min-h-11 w-full" disabled={mutation.isPending}>{copy.cancel}</AlertDialogCancel>
          </>}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>;
}

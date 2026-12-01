import type { VisibleCopy } from '@/lib/i18n/visible-copy';

// Older payments retain the method name returned by Toss.
function normalizeMethod(method: string | null | undefined) {
  switch (method) {
    case '카드': return 'CARD';
    case '가상계좌': return 'VIRTUAL_ACCOUNT';
    case '계좌이체': return 'TRANSFER';
    default: return method;
  }
}

export function refundPostingNotice(
  method: string | null | undefined,
  currency: string | null | undefined,
  copy: VisibleCopy['reservation']['cancel'],
): string | null {
  if (currency !== 'KRW') return null;
  switch (normalizeMethod(method)) {
    case 'CARD': return copy.cardRefundTimingNotice;
    case 'VIRTUAL_ACCOUNT': return copy.virtualAccountRefundTimingNotice;
    case 'TRANSFER': return copy.transferRefundTimingNotice;
    default: return null;
  }
}

export function formatPaymentMethodLabel(
  method: string | null | undefined,
  labels: VisibleCopy['reservation']['detail']['paymentMethods'],
): string {
  const normalized = normalizeMethod(method);
  switch (normalized) {
    case 'CARD': return labels.card;
    case 'VIRTUAL_ACCOUNT': return labels.virtualAccount;
    case 'TRANSFER': return labels.transfer;
    case 'MOBILE_PHONE': return labels.mobilePhone;
    case 'FOREIGN_EASY_PAY': return labels.foreignEasyPay;
    case 'SIMPLE_PAY': return labels.simplePay;
    case null:
    case undefined:
    case '': return labels.unselected;
    default: return normalized;
  }
}

import type { VisibleCopy } from '@/lib/i18n/visible-copy';

// Historical payment records can contain the Korean method value from the Toss API.
export function isCardPaymentMethod(method: string | null | undefined): boolean {
  return method === 'CARD' || method === '카드';
}

export function formatPaymentMethodLabel(
  method: string | null | undefined,
  labels: VisibleCopy['reservation']['detail']['paymentMethods'],
): string {
  if (isCardPaymentMethod(method)) return labels.card;
  switch (method) {
    case 'VIRTUAL_ACCOUNT': return labels.virtualAccount;
    case 'TRANSFER': return labels.transfer;
    case 'MOBILE_PHONE': return labels.mobilePhone;
    case 'FOREIGN_EASY_PAY': return labels.foreignEasyPay;
    case 'SIMPLE_PAY': return labels.simplePay;
    case null:
    case undefined:
    case '': return labels.unselected;
    default: return method;
  }
}

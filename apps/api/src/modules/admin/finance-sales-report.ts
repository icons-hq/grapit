import type { FinancePaymentRow, FinanceSalesFigures, FinanceSalesReport } from '@grabit/shared';

type Money = number | null;

export function addKnown(left: Money, right: Money): Money {
  return left === null || right === null ? null : left + right;
}

export function subtractKnown(left: Money, right: Money): Money {
  return left === null || right === null ? null : left - right;
}

export function salesFigures(paid: Money, refunded: Money, opening: Money, closing: Money): FinanceSalesFigures {
  return { opening, paid, refunded, net: subtractKnown(paid, refunded), closing };
}

function emptyFigures(): FinanceSalesFigures {
  return salesFigures(0, 0, 0, 0);
}

function accumulate(total: FinanceSalesFigures, row: FinanceSalesFigures) {
  for (const key of ['opening', 'paid', 'refunded', 'net', 'closing'] as const) {
    total[key] = addKnown(total[key], row[key]);
  }
}

export function summarizeSales(rows: FinancePaymentRow[], asOf: string): FinanceSalesReport {
  const orderKrw = emptyFigures();
  const groups = new Map<string | null, FinanceSalesReport['byCurrency'][number]>();
  let compositionDifferenceKrw: Money = 0;
  for (const row of rows) {
    accumulate(orderKrw, row.sales.orderKrw);
    compositionDifferenceKrw = addKnown(compositionDifferenceKrw, row.compositionDifferenceKrw);
    const currency = row.chargeCurrency;
    let group = groups.get(currency);
    if (!group) {
      group = { currency, paymentCount: 0, orderKrw: emptyFigures(), chargedMinor: emptyFigures(), pendingCancelMinor: 0, expectedSettlementMinor: 0 };
      groups.set(currency, group);
    }
    group.paymentCount++;
    group.pendingCancelMinor = addKnown(group.pendingCancelMinor, row.pendingCancelMinor);
    group.expectedSettlementMinor = addKnown(group.expectedSettlementMinor, row.expectedSettlementMinor);
    accumulate(group.orderKrw, row.sales.orderKrw);
    accumulate(group.chargedMinor, row.sales.chargedMinor);
  }
  return { asOf, orderKrw, compositionDifferenceKrw,
    byCurrency: [...groups.values()].sort((a, b) => (a.currency ?? 'ZZZ').localeCompare(b.currency ?? 'ZZZ')) };
}

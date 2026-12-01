import { financeSalesLabels as labels, type FinanceLedger, type FinanceLedgerExportRequest } from '@grabit/shared';

const dateTime = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', dateStyle: 'short', timeStyle: 'medium' });
const kst = (value: string | null) => value ? dateTime.format(new Date(value)) : '';
const major = (minor: number | null, currency: string | null) =>
  minor === null || !currency ? null : minor / (currency === 'USD' ? 100 : 1);
const stateLabels = { active: '유효', cancellation_pending: '환불 처리 중', cancelled: '취소 완료', expired: '만료', unknown: '확인 필요' };
const providerStates = { not_queried: '미조회', ready: '조회 완료', empty: '조회 완료 0건', partial: '일부 조회 실패', failed: '조회 실패' };

export function salesCsvRows(ledger: FinanceLedger, dataset: FinanceLedgerExportRequest['dataset']) {
  const { query, provider } = ledger;
  const activity = query.dateBasis === 'activity';
  const net = activity ? labels.change : labels.net;
  const context = {
    '행 종류': '조회 조건', '공연': ledger.performanceTitle, '공연 ID': query.eventId,
    '회차 범위': query.showtimeId ?? '전체 회차', '조회 기준': activity ? labels.activity : labels.event_total,
    '판매 집계 시작일': activity ? query.dateFrom : '판매 시작부터', '판매 집계 종료 기준 시각(KST)': kst(ledger.sales.asOf),
    '요청 기준 시각(KST)': kst(query.asOf), '파일 생성 시각(KST)': kst(ledger.generatedAt),
    '결제사 기간 기준': query.providerDateBasis === 'soldDate' ? '정산 매출일' : '정산 지급일',
    '결제사 시작일': query.dateFrom, '결제사 종료일': query.dateTo, '결제사 조회 상태': providerStates[provider.status],
    '결제사 조회 시각(KST)': kst(provider.observedAt), '통장 입금 확인': '미확인',
  };
  let entries: Array<Record<string, unknown>>;
  if (dataset === 'payments') {
    entries = ledger.rows.map((row) => {
      const { orderKrw, chargedMinor } = row.sales;
      return {
        '행 종류': '결제', '예매 번호': row.reservationNumber, '결제 ID': row.paymentId, '주문 ID': row.orderId,
        '회차 ID': row.showtimeId, '공연 일시(KST)': kst(row.showtimeAt), '결제 일시(KST)': kst(row.paidAt),
        '구매 종류': row.addonTicketItemId ? '추가상품 별도 결제' : '티켓 주문', '연결 티켓 ID': row.addonTicketItemId,
        [`${labels.order}(원)`]: row.originalOrderKrw, [`${labels.paid}(원)`]: orderKrw.paid,
        [`${labels.refunded}(원)`]: orderKrw.refunded, [`${net}(원)`]: orderKrw.net,
        [`${labels.expected}(원·토스 수수료 차감 전)`]: row.expectedSettlementKrw,
        ...(activity ? { [`${labels.opening}(원)`]: orderKrw.opening, [`${labels.closing}(원)`]: orderKrw.closing } : {}),
        [`${labels.pending}(원)`]: row.pendingRefundKrw, [`${labels.active}(원)`]: row.remainingTicketKrw,
        [`유지 중인 예매 중 ${labels.ticketPrice}(원)`]: row.activeTicketPriceKrw,
        [`유지 중인 예매 중 ${labels.addonPrice}(원)`]: row.activeAddonKrw,
        [`유지 중인 예매 중 ${labels.bookingFee}(원)`]: row.activeBookingFeeKrw,
        [`${labels.pendingExcluded}(원)`]: row.pendingExcludedKrw, [`${labels.expired}(원)`]: row.expiredTicketKrw,
        [`${labels.cancelFee}(원)`]: row.retainedCancellationFeeKrw, [`${labels.serviceFee}(원)`]: row.retainedServiceFeeKrw,
        [`${labels.difference}(원)`]: row.compositionDifferenceKrw, '결제 통화': row.chargeCurrency ?? '확인 필요',
        [`${labels.paid}(결제 통화)`]: major(chargedMinor.paid, row.chargeCurrency),
        [`${labels.refunded}(결제 통화)`]: major(chargedMinor.refunded, row.chargeCurrency),
        [`${net}(결제 통화)`]: major(chargedMinor.net, row.chargeCurrency),
        ...(activity ? { [`${labels.opening}(결제 통화)`]: major(chargedMinor.opening, row.chargeCurrency),
          [`${labels.closing}(결제 통화)`]: major(chargedMinor.closing, row.chargeCurrency) } : {}),
        [`${labels.pending}(결제 통화)`]: major(row.pendingCancelMinor, row.chargeCurrency),
        [`${labels.expected}(결제 통화·토스 수수료 차감 전)`]: major(row.expectedSettlementMinor, row.chargeCurrency),
        '확인 사항': row.warnings.join(' / '),
      };
    });
  } else if (dataset === 'tickets') {
    entries = ledger.rows.flatMap((row) => row.tickets.map((ticket) => ({
      '행 종류': '티켓', '예매 번호': row.reservationNumber, '결제 ID': row.paymentId, '회차 ID': row.showtimeId,
      '티켓 ID': ticket.id, '좌석': ticket.seat, '티켓 상태': stateLabels[ticket.state], '티켓 가격(원)': ticket.priceKrw,
      '함께 구매한 추가상품(원)': ticket.addonKrw ?? 0, '예매 수수료(원)': ticket.serviceFeeKrw,
      '티켓 환불액(원·상태 기준)': ticket.refundKrw, '취소 수수료(원·상태 기준)': ticket.cancellationFeeKrw,
      '환불 대상 예매 수수료(원)': ticket.serviceFeeRefundKrw, '환불 요청 일시(KST)': kst(ticket.requestedAt),
      '환불 완료 일시(KST)': kst(ticket.completedAt), '입장 일시(KST)': kst(ticket.enteredAt), '확인 사항': row.warnings.join(' / '),
    })));
  } else {
    entries = provider.rows.map((row) => ({
      '행 종류': '결제사 정산', '예매 번호': row.reservationNumber, '결제 ID': row.paymentId, '결제사 거래 번호': row.transactionKey,
      '정산 통화': row.currency, '정산 대상 금액': major(row.amountMinor, row.currency), [labels.deduction]: major(row.feeMinor, row.currency),
      [labels.payout]: major(row.payoutMinor, row.currency), '정산 매출일': row.soldDate, '정산 지급일': row.paidOutDate,
    }));
  }
  return { context, entries };
}

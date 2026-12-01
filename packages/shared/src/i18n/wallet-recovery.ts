import type { SupportedLocale } from '../types/i18n.types';

const messages = {
  ko: {
    finalizing: '결제 승인 · 발권 확인 중', ended: '결제 종료',
    checking: '결제 결과 확인 중', paid: '결제 완료', expired: '결제 만료',
    refund_pending: '미발권 결제 취소 처리 중', refunded: '미발권 결제 취소 완료',
    tracking: '이 화면을 닫아도 Grabit이 다시 확인합니다. 인증된 이메일이 있으면 결과를 알려드립니다.',
    next: '다음 자동 확인 예정', report: '금액이 차감됐어요',
    opened: '운영팀에 확인 요청이 접수됐습니다.', reported: '차감 신고가 접수됐습니다.',
    reportError: '접수 여부를 확인할 수 없습니다. 다시 시도해 주세요.',
    rebook: '같은 회차 다시 예매', retryAddon: '추가 구매 다시 보기',
    notice: '예매 상세에서 최신 상태와 가능한 조치를 확인해 주세요.',
  },
  en: {
    finalizing: 'Payment approved · confirming booking', ended: 'Payment ended',
    checking: 'Checking payment result', paid: 'Payment complete', expired: 'Payment expired',
    refund_pending: 'Reversing unissued payment', refunded: 'Unissued payment reversed',
    tracking: 'Grabit will keep checking after you close this page. We’ll send updates to your verified email.',
    next: 'Next scheduled check', report: 'My wallet was charged',
    opened: 'Our support team has received this case.', reported: 'Your charge report was received.',
    reportError: 'We could not confirm your report. Please try again.',
    rebook: 'Book this showtime again', retryAddon: 'View add-ons again',
    notice: 'Open your booking for its current status and available actions.',
  },
  'zh-CN': {
    finalizing: '支付已批准，正在确认订单', ended: '支付已结束',
    checking: '正在核实支付结果', paid: '支付成功', expired: '支付已过期',
    refund_pending: '未出票款项正在撤销', refunded: '未出票款项已撤销',
    tracking: '关闭页面后，Grabit 仍会继续核实。如有已验证的邮箱，我们会通过邮件通知您。',
    next: '预计下次自动查询时间', report: '我的钱包已扣款',
    opened: '客服已收到核查请求。', reported: '已收到您的扣款反馈。',
    reportError: '暂时无法确认是否提交成功，请重试。',
    rebook: '重新预订同一场次', retryAddon: '重新查看加购项目',
    notice: '请打开订单详情，查看最新状态和可执行的操作。',
  },
  th: {
    finalizing: 'อนุมัติการชำระเงินแล้ว กำลังยืนยันการจอง', ended: 'การชำระเงินสิ้นสุดแล้ว',
    checking: 'กำลังตรวจสอบผลการชำระเงิน', paid: 'ชำระเงินสำเร็จ', expired: 'การชำระเงินหมดอายุ',
    refund_pending: 'กำลังยกเลิกยอดที่ยังไม่ได้ออกบัตร', refunded: 'ยกเลิกยอดที่ยังไม่ได้ออกบัตรแล้ว',
    tracking: 'Grabit จะตรวจสอบต่อแม้ปิดหน้านี้ และแจ้งผลทางอีเมลที่ยืนยันแล้ว',
    next: 'กำหนดตรวจสอบอัตโนมัติครั้งถัดไป', report: 'เงินถูกหักจากกระเป๋าแล้ว',
    opened: 'ทีมงานได้รับคำขอตรวจสอบแล้ว', reported: 'ได้รับแจ้งการหักเงินแล้ว',
    reportError: 'ไม่สามารถยืนยันว่าได้รับแจ้งแล้ว กรุณาลองอีกครั้ง',
    rebook: 'จองรอบนี้อีกครั้ง', retryAddon: 'ดูรายการเสริมอีกครั้ง',
    notice: 'เปิดรายละเอียดการจองเพื่อดูสถานะล่าสุดและขั้นตอนถัดไป',
  },
} satisfies Record<SupportedLocale, Record<string, string>>;

export function getWalletRecoveryCopy(locale: SupportedLocale) { return messages[locale]; }

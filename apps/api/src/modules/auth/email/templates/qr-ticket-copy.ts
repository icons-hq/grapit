import type { SupportedLocale } from '@grabit/shared';

interface QrEmailCopy {
  title: string;
  introduction: (escapedTitle: string) => string;
  reservation: string;
  date: string;
  venue: string;
  link: string;
  seats: string;
  paid: string;
}

export const qrEmailCopy: Record<SupportedLocale, QrEmailCopy> = {
  ko: {
    title: '예매 확인', introduction: title => `<strong>${title}</strong> 예매가 확정되었습니다.`,
    reservation: '예매번호', date: '공연일시', venue: '장소', seats: '좌석', paid: '결제금액', link: '내 예매 및 QR 티켓 보기',
  },
  en: {
    title: 'Booking confirmation', introduction: title => `Your booking for <strong>${title}</strong> is confirmed.`,
    reservation: 'Booking number', date: 'Show time', venue: 'Venue', seats: 'Seats', paid: 'Amount paid', link: 'View my booking and QR tickets',
  },
  th: {
    title: 'ยืนยันการจอง', introduction: title => `ยืนยันการจอง <strong>${title}</strong> ของคุณแล้ว`,
    reservation: 'หมายเลขการจอง', date: 'วันและเวลาแสดง', venue: 'สถานที่', seats: 'ที่นั่ง', paid: 'ยอดชำระ', link: 'ดูการจองและบัตร QR ของฉัน',
  },
  'zh-CN': {
    title: '预订确认', introduction: title => `您已成功预订 <strong>${title}</strong>。`,
    reservation: '订单号', date: '演出时间', venue: '场馆', seats: '座位', paid: '实付金额', link: '查看我的订单和二维码门票',
  },
};

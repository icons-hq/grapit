import { z } from 'zod';

/** Toss two-digit bank codes used in virtual-account responses and refund requests. */
export const TOSS_BANKS: Readonly<Record<string, readonly [string, string]>> = {
  '02': ['KDB산업은행', 'KDB'], '03': ['IBK기업은행', 'IBK'], '06': ['KB국민은행', 'KB Kookmin'],
  '07': ['Sh수협은행', 'Suhyup'], '11': ['NH농협은행', 'NH Nonghyup'], '12': ['지역농축협', 'Local Nonghyup'],
  '20': ['우리은행', 'Woori'], '23': ['SC제일은행', 'Standard Chartered'], '27': ['씨티은행', 'Citibank'],
  '30': ['수협중앙회', 'National Federation of Fisheries Cooperatives'], '31': ['iM뱅크', 'iM Bank'],
  '32': ['부산은행', 'Busan Bank'], '34': ['광주은행', 'Gwangju Bank'], '35': ['제주은행', 'Jeju Bank'],
  '37': ['전북은행', 'Jeonbuk Bank'], '39': ['경남은행', 'Kyongnam Bank'], '45': ['새마을금고', 'MG'],
  '48': ['신협', 'Credit Union'], '50': ['저축은행', 'Savings Bank'], '54': ['홍콩상하이은행', 'HSBC'],
  '60': ['뱅크오브아메리카', 'Bank of America'], '64': ['산림조합', 'Forestry Cooperative'],
  '71': ['우체국', 'Korea Post'], '81': ['하나은행', 'Hana'], '88': ['신한은행', 'Shinhan'],
  '89': ['케이뱅크', 'Kbank'], '90': ['카카오뱅크', 'KakaoBank'], '92': ['토스뱅크', 'Toss Bank'],
};

export const refundAccountCorrectionSchema = z.object({
  requestId: z.string().uuid(),
  bank: z.string().regex(/^\d{2}$/).refine(value => Object.hasOwn(TOSS_BANKS, value)),
  accountNumber: z.string().max(40).transform(value => value.replace(/[\s-]/g, '')).pipe(z.string().regex(/^\d{6,20}$/)),
  holderName: z.string().trim().min(1).max(60).regex(/^[^\p{Cc}<>]+$/u),
}).strict();
export type RefundAccountCorrectionInput = z.infer<typeof refundAccountCorrectionSchema>;

/** Customer-device redemption opens at midnight in Korea on this performance date. */
export function buyerBenefitOpensAt(showtimeAt: string): number | null {
  const timestamp = Date.parse(showtimeAt);
  if (!Number.isFinite(timestamp)) return null;
  const dayMs = 24 * 60 * 60 * 1000;
  const koreaOffsetMs = 9 * 60 * 60 * 1000;
  return Math.floor((timestamp + koreaOffsetMs) / dayMs) * dayMs - koreaOffsetMs;
}

export const BENEFIT_NOT_OPEN = 'BENEFIT_NOT_OPEN';

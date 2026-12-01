import { DEFAULT_PERFORMANCE_BOOKING_POLICY } from '@grabit/shared';
import { sql } from 'drizzle-orm';
import type { DrizzleDB } from './drizzle.provider.js';

export const BUYER_RETRYING_WALLET_ADDONS = '구매자가 결제 정보 미확인 추가 구매를 종료하고 기존 티켓으로 재결제를 선택함';

// h is the original receipt line and r is its add-on order. Only a closure that
// explicitly retained inventory can own stock, regardless of a legacy receipt’s timestamps.
export const walletAddonRetryHold = sql`(
  r.status = 'CANCELLED' AND r.cancel_reason = ${BUYER_RETRYING_WALLET_ADDONS}
  AND r.addon_ticket_item_id IS NOT NULL AND h.expires_at > r.cancelled_at
  AND h.expires_at > clock_timestamp()
  AND EXISTS (SELECT 1 FROM ticket_items parent_ticket JOIN reservations parent_order ON parent_order.id = parent_ticket.reservation_id
    WHERE parent_ticket.id = r.addon_ticket_item_id AND parent_ticket.status = 'active'
      AND parent_ticket.admission_state = 'not_entered' AND parent_order.status = 'CONFIRMED')
)`;

/** Run only on the first successful pending-to-closed transition, in that transaction. */
export async function retainWalletAddonStock(db: Pick<DrizzleDB, 'execute'>, reservationId: string) {
  await db.execute(sql`UPDATE booking_addon_holds h SET expires_at = least(s.date_time,
    clock_timestamp() + make_interval(mins => coalesce(bp.payment_window_minutes, ${DEFAULT_PERFORMANCE_BOOKING_POLICY.paymentWindowMinutes})))
    FROM reservations r JOIN showtimes s ON s.id = r.showtime_id
    LEFT JOIN booking_policies bp ON bp.performance_id = s.performance_id
    WHERE r.id = ${reservationId} AND r.addon_ticket_item_id IS NOT NULL AND h.reservation_id = r.id`);
}

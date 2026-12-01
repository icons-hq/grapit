import { inArray, sql } from 'drizzle-orm';
import type { WalletRecoveryState } from '@grabit/shared';
import { payments, reservations } from '../../database/schema/index.js';
import { ASYNC_APPROVAL_FOREIGN_EASY_PAY_PROVIDERS } from './payment-handoff-policy.js';
import { BUYER_RETRYING_WALLET_ADDONS } from '../../database/wallet-addon-retry.js';

export const BUYER_CLOSED_MISSING_WALLET = '구매자가 결제 정보 미확인 주문을 종료하고 재예매를 선택함';
const buyerClosureReasons = [BUYER_CLOSED_MISSING_WALLET, BUYER_RETRYING_WALLET_ADDONS];
export const buyerClosedWalletReason = inArray(reservations.cancelReason, buyerClosureReasons);
export function isBuyerClosedWalletReason(reason: string | null | undefined) {
  return typeof reason === 'string' && buyerClosureReasons.includes(reason);
}

export const asyncWalletCheckout = sql`(
  ${reservations.checkoutStartedAt} is not null
  and ${reservations.checkoutPaymentMethod}->>'method' = 'FOREIGN_EASY_PAY'
  and ${reservations.checkoutPaymentMethod}->>'provider' in (
    ${sql.join(ASYNC_APPROVAL_FOREIGN_EASY_PAY_PROVIDERS.map(p => sql`${p}`), sql`, `)}
  )
)`;

// The submit path must also get a fresh 404 from the individual MID and a complete empty ledger.
export const canCloseMissingWallet = sql<boolean>`coalesce((
  ${asyncWalletCheckout} and ${reservations.status} = 'PENDING_PAYMENT'
  and ${reservations.checkoutStartedAt} <= now() - interval '30 minutes'
  and ${reservations.paymentDeadlineAt} <= now()
  and ${reservations.walletMissingSince} <= now() - interval '5 minutes'
  and ${reservations.walletChargeReportedAt} is null
  and not exists (select 1 from payments p where p.reservation_id = reservations.id or p.toss_order_id = reservations.toss_order_id)
  and not exists (select 1 from payment_webhook_events w where w.toss_order_id = reservations.toss_order_id or w.reservation_id = reservations.id
    or (w.toss_order_id is null and w.received_at >= reservations.checkout_started_at - interval '1 minute'
      and coalesce(w.payload->'data'->>'orderId', w.payload->>'orderId') = reservations.toss_order_id))
  and not exists (select 1 from ticket_items ti where ti.reservation_id = reservations.id)
  and not exists (select 1 from tickets qr where qr.reservation_id = reservations.id)
  and not exists (select 1 from booking_addon_holds h join ticket_benefit_entitlements e on e.booking_addon_hold_id = h.id where h.reservation_id = reservations.id)
  and not exists (select 1 from support_threads t where t.reservation_id = reservations.id and t.category = 'payment_error'
    and t.status not in ('resolved','closed') and (t.id is distinct from reservations.wallet_support_thread_id
      or t.assignee_user_id is not null or t.message_count > 1 or t.escalation_state <> 'auto_escalated'))
), false)`;

// One projection for list, detail and notifications. A returned cancellation
// request is still pending until the provider confirms the cancellation.
export const walletRecoveryState = sql<WalletRecoveryState | null>`case
  when not coalesce(${asyncWalletCheckout}, false) then null
  when (${reservations.status} in ('PENDING_PAYMENT','FAILED') or
    ${payments.providerMetadata}#>>'{asyncDoneCompensation,kind}' = 'cancelled_checkout') and ${payments.asyncStatus} = 'cancel_pending' then 'refund_pending'
  when (${reservations.status} in ('PENDING_PAYMENT','FAILED') or
    ${payments.providerMetadata}#>>'{asyncDoneCompensation,kind}' = 'cancelled_checkout') and ${payments.status} = 'CANCELED' and
    (${payments.asyncStatus} = 'compensation_cancelled' or ${payments.providerMetadata} ? 'asyncDoneCompensation')
    then 'refunded'
  when ${reservations.status} = 'CONFIRMED' and ${payments.status} = 'DONE' then 'paid'
  when ${reservations.status} = 'FAILED' and ${payments.status} = 'EXPIRED' then 'expired'
  when ${reservations.status} = 'FAILED' and ${payments.status} in ('CANCELED','ABORTED') then 'ended'
  when ${reservations.status} = 'PENDING_PAYMENT' and ${payments.status} = 'DONE' then 'finalizing'
  when ${reservations.status} = 'CANCELLED' and ${buyerClosedWalletReason} then 'buyer_closed'
  when ${reservations.status} = 'PENDING_PAYMENT' then 'checking'
  else null end`;

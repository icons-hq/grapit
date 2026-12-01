import { sql } from 'drizzle-orm';
import type { WalletRecoveryState } from '@grabit/shared';
import { payments, reservations } from '../../database/schema/index.js';
import { ASYNC_APPROVAL_FOREIGN_EASY_PAY_PROVIDERS } from './payment-handoff-policy.js';

export const asyncWalletCheckout = sql`(
  ${reservations.checkoutStartedAt} is not null
  and ${reservations.checkoutPaymentMethod}->>'method' = 'FOREIGN_EASY_PAY'
  and ${reservations.checkoutPaymentMethod}->>'provider' in (
    ${sql.join(ASYNC_APPROVAL_FOREIGN_EASY_PAY_PROVIDERS.map(p => sql`${p}`), sql`, `)}
  )
)`;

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
  when ${reservations.status} = 'PENDING_PAYMENT' then 'checking'
  else null end`;

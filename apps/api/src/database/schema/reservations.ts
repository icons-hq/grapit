import { sql } from 'drizzle-orm';
import { pgTable, uuid, varchar, integer, timestamp, pgEnum, index, jsonb, boolean, type AnyPgColumn } from 'drizzle-orm/pg-core';
import type { PaymentMethod } from '@grabit/shared';
import { users } from './users.js';
import { ticketItems } from './ticket-items.js';
import { supportThreads } from './support-threads.js';
import { showtimes } from './showtimes.js';

export const reservationStatusEnum = pgEnum('reservation_status', [
  'PENDING_PAYMENT', 'CONFIRMED', 'CANCELLED', 'FAILED',
]);

export const reservations = pgTable('reservations', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id),
  showtimeId: uuid('showtime_id').notNull().references(() => showtimes.id),
  // A supplemental payment belongs to an already issued ticket and owns no seats.
  addonTicketItemId: uuid('addon_ticket_item_id').references((): AnyPgColumn => ticketItems.id),
  reservationNumber: varchar('reservation_number', { length: 30 }).notNull().unique(),
  tossOrderId: varchar('toss_order_id', { length: 200 }).unique(),
  queueSessionId: varchar('queue_session_id', { length: 200 }),
  // Deprecated: admission tokens are cookie-only and never persisted. Migration 0039 replaced
  // historical raw values with 'sha256:<hex>' digests.
  admissionToken: varchar('admission_token', { length: 500 }),
  refreshFamilyId: varchar('refresh_family_id', { length: 200 }),
  deviceSlotKey: varchar('device_slot_key', { length: 200 }),
  admittedAt: timestamp('admitted_at', { withTimezone: true }),
  admissionActiveUntilAt: timestamp('admission_active_until_at', { withTimezone: true }),
  reentryGraceUntilAt: timestamp('reentry_grace_until_at', { withTimezone: true }),
  paymentDeadlineAt: timestamp('payment_deadline_at', { withTimezone: true }),
  status: reservationStatusEnum('status').notNull().default('PENDING_PAYMENT'),
  totalAmount: integer('total_amount').notNull(),
  addonAmount: integer('addon_amount').notNull().default(0),
  checkoutPaymentMethod: jsonb('checkout_payment_method').$type<PaymentMethod>(),
  checkoutStartedAt: timestamp('checkout_started_at', { withTimezone: true }),
  walletNextCheckAt: timestamp('wallet_next_check_at', { withTimezone: true }),
  walletClientExit: varchar('wallet_client_exit', { length: 32 }),
  walletCheckedAt: timestamp('wallet_checked_at', { withTimezone: true }),
  walletMissingSince: timestamp('wallet_missing_since', { withTimezone: true }),
  walletSupportThreadId: uuid('wallet_support_thread_id').references((): AnyPgColumn => supportThreads.id, { onDelete: 'set null' }),
  walletChargeReportedAt: timestamp('wallet_charge_reported_at', { withTimezone: true }),
  walletRetryAt: timestamp('wallet_retry_at', { withTimezone: true }),
  walletNotifiedState: varchar('wallet_notified_state', { length: 24 }),
  walletNoticeAfter: timestamp('wallet_notice_after', { withTimezone: true }),
  providerChargeCurrency: varchar('provider_charge_currency', { length: 10 }),
  providerChargeAmountMinor: integer('provider_charge_amount_minor'),
  providerChargeRate: varchar('provider_charge_rate', { length: 50 }),
  providerChargeQuotedAt: timestamp('provider_charge_quoted_at', { withTimezone: true }),
  // Set on checkout creation. Existing orders retain the terms shown when checkout began.
  fixedCancellationFee: boolean('fixed_cancellation_fee').notNull().default(false),
  cancelDeadline: timestamp('cancel_deadline', { withTimezone: true }).notNull(),
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  cancelReason: varchar('cancel_reason', { length: 200 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('idx_reservations_wallet_due').on(table.walletNextCheckAt, table.id).where(sql`${table.walletNextCheckAt} is not null`),
  index('idx_reservations_addon_ticket').on(table.addonTicketItemId).where(sql`${table.addonTicketItemId} is not null`),
  index('idx_reservations_user_id').on(table.userId),
  index('idx_reservations_showtime_id').on(table.showtimeId),
  index('idx_reservations_status').on(table.status),
  index('idx_reservations_reservation_number').on(table.reservationNumber),
  index('idx_reservations_toss_order_id').on(table.tossOrderId),
  index('idx_reservations_queue_session_id').on(table.queueSessionId),
  index('idx_reservations_payment_deadline_at').on(table.paymentDeadlineAt),
]);

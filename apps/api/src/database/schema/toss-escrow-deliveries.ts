import { integer, pgTable, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import { payments } from './payments.js';

/** One delivery decision per payment. A new deposit on a reversed account starts a new check. */
export const tossEscrowDeliveries = pgTable('toss_escrow_deliveries', {
  paymentId: uuid('payment_id').primaryKey().references(() => payments.id, { onDelete: 'cascade' }),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true }).notNull(),
  outcome: varchar('outcome', { length: 32 }).notNull(),
  reason: varchar('reason', { length: 100 }),
  deliveryId: varchar('delivery_id', { length: 64 }),
  requestHash: varchar('request_hash', { length: 64 }),
  claimToken: uuid('claim_token'),
  // While claimed this is the lease expiry. NULL after a definitive outcome.
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(1),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

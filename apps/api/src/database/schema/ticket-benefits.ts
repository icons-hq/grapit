import { desc, sql } from 'drizzle-orm';
import {
  foreignKey,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

import { adminAuditLogs } from './admin-audit-logs.js';
import { showtimes } from './showtimes.js';
import { ticketItems } from './ticket-items.js';
import { users } from './users.js';
import { bookingAddonHolds } from './booking-addons.js';

type JsonRecord = Record<string, unknown>;
type BenefitDisplayCopy = Record<string, { name: string; description: string }>;

export const ticketBenefitKindEnum = pgEnum('ticket_benefit_kind', [
  'included',
  'limited',
  'paid',
]);

export const ticketBenefitConfigurationChangeActionEnum = pgEnum(
  'ticket_benefit_configuration_change_action',
  ['created', 'updated', 'activated', 'deactivated', 'rolled_back'],
);

export const ticketBenefitRunModeEnum = pgEnum('ticket_benefit_run_mode', [
  'live',
  'test',
]);

export const ticketBenefitRunStatusEnum = pgEnum(
  'ticket_benefit_run_status',
  ['running', 'completed', 'failed'],
);

export const ticketBenefitEntitlementSourceEnum = pgEnum(
  'ticket_benefit_entitlement_source',
  ['configuration', 'live_run', 'test_run', 'rollback', 'purchase'],
);

export const ticketBenefitEntitlementStateEnum = pgEnum(
  'ticket_benefit_entitlement_state',
  ['active', 'inactive', 'redeemed'],
);

export const ticketBenefitRedemptionResultEnum = pgEnum(
  'ticket_benefit_redemption_result',
  [
    'redeemed',
    'duplicate',
    'not_eligible',
    'inactive',
    'tampered',
    'wrong_showtime',
  ],
);

export const ticketBenefitConfigurations = pgTable(
  'ticket_benefit_configurations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    showtimeId: uuid('showtime_id')
      .notNull()
      .references(() => showtimes.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    updatedByUserId: uuid('updated_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_ticket_benefit_configurations_showtime_id').on(table.showtimeId),
    uniqueIndex('idx_ticket_benefit_configurations_showtime_version_unique').on(
      table.showtimeId,
      table.version,
    ),
  ],
);

export const ticketBenefitConfigurationChanges = pgTable(
  'ticket_benefit_configuration_changes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    showtimeId: uuid('showtime_id').notNull(),
    configurationId: uuid('configuration_id'),
    action: ticketBenefitConfigurationChangeActionEnum('action').notNull(),
    actorUserId: uuid('actor_user_id').notNull(),
    reason: text('reason'),
    beforeSnapshot: jsonb('before_snapshot').$type<JsonRecord>(),
    afterSnapshot: jsonb('after_snapshot').$type<JsonRecord>(),
    changedAt: timestamp('changed_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  // Migration 0029 names these FKs explicitly; keep the names so drizzle-kit diffs match.
  (table) => [
    foreignKey({
      name: 'tbc_changes_showtime_id_fk',
      columns: [table.showtimeId],
      foreignColumns: [showtimes.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'tbc_changes_configuration_id_fk',
      columns: [table.configurationId],
      foreignColumns: [ticketBenefitConfigurations.id],
    }).onDelete('set null'),
    foreignKey({
      name: 'tbc_changes_actor_user_id_fk',
      columns: [table.actorUserId],
      foreignColumns: [users.id],
    }).onDelete('restrict'),
  ],
);

export const ticketBenefits = pgTable(
  'ticket_benefits',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    configurationId: uuid('configuration_id')
      .notNull()
      .references(() => ticketBenefitConfigurations.id, {
        onDelete: 'cascade',
      }),
    identity: varchar('identity', { length: 120 }).notNull(),
    kind: ticketBenefitKindEnum('kind').notNull(),
    displayCopy: jsonb('display_copy').$type<BenefitDisplayCopy>().notNull(),
    eligibleTierNames: jsonb('eligible_tier_names')
      .$type<string[]>()
      .notNull(),
    quantity: integer('quantity'),
    selectionPriority: integer('selection_priority'),
    // Comma-joined limited benefit identities (each up to 120 chars). text since 0040.
    mutualExclusionGroup: text('mutual_exclusion_group'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_ticket_benefits_configuration_id').on(table.configurationId),
    uniqueIndex('idx_ticket_benefits_configuration_identity_unique').on(
      table.configurationId,
      table.identity,
    ),
  ],
);

export const ticketBenefitRuns = pgTable(
  'ticket_benefit_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    showtimeId: uuid('showtime_id')
      .notNull()
      .references(() => showtimes.id, { onDelete: 'cascade' }),
    mode: ticketBenefitRunModeEnum('mode').notNull(),
    status: ticketBenefitRunStatusEnum('status')
      .notNull()
      .default('running'),
    configurationSnapshot: jsonb('configuration_snapshot')
      .$type<JsonRecord>()
      .notNull(),
    seedRef: varchar('seed_ref', { length: 160 }).notNull(),
    randomSeedInternal: varchar('random_seed_internal', {
      length: 256,
    }).notNull(),
    resultSummary: jsonb('result_summary')
      .$type<JsonRecord>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    actorUserId: uuid('actor_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_ticket_benefit_runs_showtime_created').on(
      table.showtimeId,
      desc(table.createdAt),
    ),
  ],
);

export const ticketBenefitEntitlements = pgTable(
  'ticket_benefit_entitlements',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    showtimeId: uuid('showtime_id')
      .notNull()
      .references(() => showtimes.id, { onDelete: 'restrict' }),
    ticketItemId: uuid('ticket_item_id')
      .notNull()
      .references(() => ticketItems.id, { onDelete: 'restrict' }),
    benefitIdentity: varchar('benefit_identity', { length: 120 }).notNull(),
    bookingAddonHoldId: uuid('booking_addon_hold_id').references(() => bookingAddonHolds.id),
    benefitKind: ticketBenefitKindEnum('benefit_kind').notNull(),
    displayCopySnapshot: jsonb('display_copy_snapshot')
      .$type<BenefitDisplayCopy>()
      .notNull(),
    source: ticketBenefitEntitlementSourceEnum('source').notNull(),
    runId: uuid('run_id').references(() => ticketBenefitRuns.id, {
      onDelete: 'set null',
    }),
    state: ticketBenefitEntitlementStateEnum('state')
      .notNull()
      .default('active'),
    inactiveReason: text('inactive_reason'),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }),
    redeemedByUserId: uuid('redeemed_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    // Set only by the included-benefit-repair CLI. NULL means regular issuance.
    repairAuditLogId: uuid('repair_audit_log_id'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'tbe_repair_audit_log_fk',
      columns: [table.repairAuditLogId],
      foreignColumns: [adminAuditLogs.id],
    }).onDelete('restrict'),
    index('idx_ticket_benefit_entitlements_showtime_ticket_item').on(
      table.showtimeId,
      table.ticketItemId,
    ),
    uniqueIndex('idx_tbe_booking_addon_hold').on(table.bookingAddonHoldId),
    uniqueIndex('idx_ticket_benefit_entitlements_active_limited_ticket_item')
      .on(table.ticketItemId)
      .where(sql`${table.benefitKind} = 'limited' AND ${table.state} = 'active'`),
    uniqueIndex('idx_tbe_active_config_included_item_identity')
      .on(table.ticketItemId, table.benefitIdentity)
      .where(sql`${table.source} = 'configuration' AND ${table.benefitKind} = 'included' AND ${table.state} IN ('active', 'redeemed')`),
  ],
);

export const ticketBenefitRedemptionRecords = pgTable(
  'ticket_benefit_redemption_records',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    showtimeId: uuid('showtime_id').notNull(),
    requestedShowtimeId: uuid('requested_showtime_id'),
    ticketItemId: uuid('ticket_item_id').notNull(),
    benefitEntitlementId: uuid('benefit_entitlement_id').notNull(),
    scannerUserId: uuid('scanner_user_id').notNull(),
    // The actor is a verified scanner only for scanner_qr. buyer_device records
    // the authenticated reservation owner; physical staff presence is not proven.
    redemptionChannel: varchar('redemption_channel', { length: 24 })
      .$type<'scanner_qr' | 'buyer_device'>()
      .notNull()
      .default('scanner_qr'),
    deviceAttemptId: varchar('device_attempt_id', { length: 120 }).notNull(),
    redactedTokenRef: varchar('redacted_token_ref', { length: 160 }).notNull(),
    result: ticketBenefitRedemptionResultEnum('result').notNull(),
    rejectionReason: text('rejection_reason'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  // Migration 0029 names these FKs explicitly; keep the names so drizzle-kit diffs match.
  (table) => [
    check('tbrr_redemption_channel_check', sql`${table.redemptionChannel} IN ('scanner_qr', 'buyer_device')`),
    foreignKey({
      name: 'tbrr_showtime_id_fk',
      columns: [table.showtimeId],
      foreignColumns: [showtimes.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'tbrr_ticket_item_id_fk',
      columns: [table.ticketItemId],
      foreignColumns: [ticketItems.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'tbrr_benefit_entitlement_id_fk',
      columns: [table.benefitEntitlementId],
      foreignColumns: [ticketBenefitEntitlements.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'tbrr_scanner_user_id_fk',
      columns: [table.scannerUserId],
      foreignColumns: [users.id],
    }).onDelete('restrict'),
    index('idx_tbrr_showtime_entitlement_created').on(
      table.showtimeId,
      table.benefitEntitlementId,
      desc(table.createdAt),
    ),
    uniqueIndex('idx_ticket_benefit_redemption_records_device_attempt_unique').on(
      table.deviceAttemptId,
    ),
  ],
);

// One immutable correction per original handover. The original unit and receipt keep their identities.
export const ticketBenefitRedemptionCorrections = pgTable('ticket_benefit_redemption_corrections', {
  redemptionRecordId: uuid('redemption_record_id').primaryKey(),
  operatorUserId: uuid('operator_user_id').notNull(),
  reason: text('reason').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  foreignKey({ name: 'tbrc_redemption_record_fk', columns: [t.redemptionRecordId], foreignColumns: [ticketBenefitRedemptionRecords.id] }).onDelete('restrict'),
  foreignKey({ name: 'tbrc_operator_fk', columns: [t.operatorUserId], foreignColumns: [users.id] }).onDelete('restrict'),
]);

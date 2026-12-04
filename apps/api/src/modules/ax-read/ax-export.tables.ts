/*
 * Allowlist of the tables and columns the AX read route (GET/POST /api/v1/internal/ax/data) exports.
 * AX is the company's internal work platform: it pulls a read-only copy every 10 minutes.
 *
 * - A table missing from AX_EXPORT never leaves. Every new table must be added to AX_EXPORT or to
 *   AX_WITHHELD (ax-export.tables.spec.ts fails otherwise).
 * - omit: columns that are never exported (free-text written by buyers, provider payloads, QR ids).
 * - personal: personal-data columns. Exported only when AX_SYNC_PERSONAL=on (off until the legal
 *   basis is confirmed; AX stores them apart and shows them to a named list only).
 * - derive: computed columns exported instead of a body (a character count). The SQL is fixed here
 *   and never comes from a request.
 * - cursor: change-time column for append-only tables that have neither updated_at nor created_at.
 * - Only columns declared in the drizzle schema are selected, so a column that exists in the
 *   database alone (performances.search_vector) is never exported.
 * - Columns whose name looks like a secret (AX_SECRET_COLUMN) are blocked whatever the list says.
 */

export interface AxTableRule {
  omit?: readonly string[];
  personal?: readonly string[];
  derive?: Readonly<Record<string, { sql: string; type: string }>>;
  cursor?: string;
}

/** Blocked by name alone: tokens, passwords, hashes, payment and provider keys. */
export const AX_SECRET_COLUMN =
  /(^|_)(token|secret|password|passwd|nonce|salt|signature|credential|credentials|digest|hash|encrypted|otp|jti|seed)(_|$)|(^|_)(payment_key|refund_key|bill_key|api_key|private_key)$/;

const CHAR_COUNT = (column: string) => ({
  char_count: { sql: `char_length("${column}")`, type: 'integer' },
});

export const AX_EXPORT: Readonly<Record<string, AxTableRule>> = {
  // Accounts. Name, contact and birth data are personal.
  users: {
    personal: ['email', 'name', 'phone', 'gender', 'birth_date', 'withdrawal_reason'],
  },
  social_accounts: { personal: ['provider_id', 'provider_email'] },
  terms_agreements: { cursor: 'agreed_at' },
  consent_items: {},
  consent_audit_logs: { personal: ['ip_address', 'user_agent'], cursor: 'agreed_at' },
  legal_content: {},

  // Catalog
  venues: {},
  venue_layouts: {},
  venue_layout_floors: {},
  venue_layout_sections: {},
  venue_layout_seats: {},
  seat_maps: {},
  performances: {},
  showtimes: {},
  price_tiers: {},
  castings: {},
  performance_seat_tiers: {},
  performance_seat_assignments: {},
  performance_favorites: {},
  banners: {},
  booking_policies: {},
  booking_addons: {},
  booking_addon_holds: {},
  translation_sources: {},
  translation_drafts: {},

  // Booking, tickets and money. Queue and device session ids stay behind.
  reservations: {
    omit: ['queue_session_id', 'refresh_family_id', 'device_slot_key'],
  },
  reservation_seats: {},
  ticket_items: {},
  tickets: {},
  payments: { omit: ['pending_url', 'disclaimer_snapshot', 'provider_metadata'] },
  refunds: { omit: ['provider_metadata'] },
  reservation_payment_failure_diagnostics: {},
  toss_escrow_deliveries: { omit: ['delivery_id'] },
  qr_reminder_deliveries: { omit: ['provider_message_id'] },
  seat_inventories: {},
  seat_operation_history: {},
  booking_operation_audit_logs: {},
  ticket_scan_events: { omit: ['metadata'] },

  // Benefits
  ticket_benefit_configurations: {},
  ticket_benefit_configuration_changes: {},
  ticket_benefits: {},
  ticket_benefit_runs: { omit: ['random_seed_internal'] },
  ticket_benefit_entitlements: {},
  ticket_benefit_redemption_records: {},
  ticket_benefit_redemption_corrections: {},

  // Support. Published content is exported; what a buyer wrote is counted, not copied.
  support_faqs: {},
  support_notices: {},
  support_threads: { omit: ['title', 'summary'] },
  support_messages: { omit: ['body'], derive: CHAR_COUNT('body') },

  // Operations
  admin_audit_logs: { personal: ['ip_address', 'user_agent'] },

  // Interest tags of performances and aggregate traffic (no member-level or visitor-level rows)
  audience_tags: {},
  audience_performance_tags: {},
  analytics_rollups: {},
  analytics_counters: {},
  analytics_traffic_history: {},
  analytics_settings: {},
};

/** Tables that are not exported, and why. */
export const AX_WITHHELD: Readonly<Record<string, string>> = {
  refresh_tokens: 'login sessions (token hashes)',
  email_verification_tokens: 'verification codes',
  payment_webhook_events: 'raw provider payloads',
  account_merge_batches: 'account merge operations',
  account_merge_row_changes: 'raw row snapshots of merged accounts',
  admin_access_allowlist: 'admin network allowlist',
  performance_drafts: 'unpublished drafts',
  audience_user_tags: 'member interest profile (interests-v1 consent, 90-day retention)',
  audience_preferences: 'member interest profile (interests-v1 consent, 90-day retention)',
  audience_consent_events: 'member interest consent history',
  analytics_sessions: 'visitor-level analytics (deleted after retention)',
  analytics_events: 'visitor-level analytics (deleted after retention)',
  analytics_replay_chunks: 'visitor session replays',
  analytics_attribution: 'visitor-level analytics',
  analytics_opt_outs: 'visitor hashes',
  ax_read_log: 'access record of this route',
};

/** Whether personal-data columns are exported. Off until the legal basis is confirmed. */
export function axPersonalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['AX_SYNC_PERSONAL'] === 'on';
}

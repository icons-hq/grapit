import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { resolveAdminCapabilitySnapshot, type AdminCapabilityUser } from '@grabit/shared';
import type { DrizzleDB } from '../../database/drizzle.provider.js';
import { ticketBenefitRedemptionCorrections, ticketBenefitEntitlements, users } from '../../database/schema/index.js';

const entry = z.object({ redemptionEventId: z.string().uuid(), entitlementId: z.string().uuid(),
  ticketItemId: z.string().uuid(), ownerUserId: z.string().uuid() }).strict();
export const correctionManifest = z.object({ showtimeId: z.string().uuid(), actorUserId: z.string().uuid(),
  reason: z.string().trim().min(10).max(500), entries: z.array(entry).min(1).max(4) }).strict();
type Manifest = z.infer<typeof correctionManifest>;

export class BenefitRedemptionCorrectionService {
  constructor(private readonly db: DrizzleDB) {}

  async preview(input: Manifest) {
    const { corrected, alreadyCorrected } = await this.run(input, false);
    return { eligible: corrected, alreadyCorrected };
  }

  correct(input: Manifest) { return this.run(input, true); }

  private async run(input: Manifest, apply: boolean) {
    const parsed = correctionManifest.safeParse(input);
    if (!parsed.success) throw new Error('BENEFIT_CORRECTION_INVALID_MANIFEST');
    const { showtimeId, actorUserId, reason, entries } = parsed.data;
    if (new Set(entries.map(item => item.entitlementId)).size !== entries.length) throw new Error('BENEFIT_CORRECTION_DUPLICATE_UNIT');
    return this.db.transaction(async tx => {
      await tx.execute(sql`SELECT set_config('lock_timeout','2s',true), set_config('statement_timeout','10s',true)`);
      let actorQuery = tx.select({ id: users.id, role: users.role, accountStatus: users.accountStatus, adminCapabilityBundle: users.adminCapabilityBundle,
        adminCapabilities: users.adminCapabilities }).from(users).where(eq(users.id, actorUserId)).$dynamic();
      if (apply) actorQuery = actorQuery.for('share');
      const [actor] = await actorQuery;
      if (!actor || actor.role !== 'admin' || actor.accountStatus !== 'active') throw new Error('BENEFIT_CORRECTION_OPERATOR_NOT_ALLOWED');
      const access = resolveAdminCapabilitySnapshot(actor as AdminCapabilityUser);
      if (!access.superuser && !access.capabilities.includes('benefits.manage')) throw new Error('BENEFIT_CORRECTION_OPERATOR_NOT_ALLOWED');
      if (apply) {
        // Original-attempt replays normally skip the showtime lock. Serialize with their
        // advisory locks first, using the same order as the redemption service.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('benefit:' || device_attempt_id,0))
          FROM ticket_benefit_redemption_records WHERE id IN ${entries.map(item => item.redemptionEventId)} ORDER BY id`);
        await tx.execute(sql`SELECT id FROM showtimes WHERE id=${showtimeId} FOR NO KEY UPDATE`);
      }
      let corrected = 0;
      let alreadyCorrected = 0;
      for (const item of [...entries].sort((a, b) => a.ticketItemId.localeCompare(b.ticketItemId))) {
        const { rows } = await tx.execute<{ already: boolean; eligible: boolean }>(sql`
          SELECT EXISTS (SELECT 1 FROM ticket_benefit_redemption_corrections c WHERE c.redemption_record_id=rec.id) AS already,
            (e.state='redeemed' AND e.redeemed_by_user_id=r.user_id AND e.redeemed_at < date_trunc('day', s.date_time, 'Asia/Seoul')
              AND now() < date_trunc('day',s.date_time,'Asia/Seoul')
              AND ti.status='active' AND ti.admission_state='not_entered'
              AND r.status='CONFIRMED' AND p.status='DONE' AND buyer.account_status='active'
              AND NOT EXISTS (SELECT 1 FROM refunds f WHERE f.reservation_id=r.id)
              AND NOT EXISTS (SELECT 1 FROM ticket_benefit_redemption_records another
                WHERE another.benefit_entitlement_id=e.id AND another.id<>rec.id)
              AND NOT EXISTS (SELECT 1 FROM ticket_benefit_entitlements sibling
                WHERE sibling.ticket_item_id=ti.id AND sibling.id<>e.id AND sibling.state='redeemed')) AS eligible
          FROM ticket_benefit_redemption_records rec
          JOIN ticket_benefit_entitlements e ON e.id=rec.benefit_entitlement_id AND e.showtime_id=rec.showtime_id
          JOIN ticket_items ti ON ti.id=e.ticket_item_id AND ti.id=rec.ticket_item_id AND ti.showtime_id=e.showtime_id
          JOIN showtimes s ON s.id=ti.showtime_id
          JOIN reservations r ON r.id=ti.reservation_id AND r.showtime_id=s.id
          JOIN payments p ON p.id=ti.payment_id AND p.reservation_id=r.id
          JOIN users buyer ON buyer.id=r.user_id
          WHERE rec.id=${item.redemptionEventId} AND e.id=${item.entitlementId} AND s.id=${showtimeId}
            AND ti.id=${item.ticketItemId} AND r.user_id=${item.ownerUserId} AND rec.scanner_user_id=r.user_id
            AND rec.result='redeemed' AND rec.redemption_channel='buyer_device'
            AND rec.created_at < date_trunc('day',s.date_time,'Asia/Seoul') AND e.source='configuration' AND e.benefit_kind='included'
          ${apply ? sql`FOR UPDATE OF r,p,ti,e` : sql``}`);
        if (!rows.length) throw new Error('BENEFIT_CORRECTION_TARGET_CHANGED');
        if (rows[0]!.already) { alreadyCorrected++; continue; }
        if (!rows[0]!.eligible) throw new Error('BENEFIT_CORRECTION_NOT_ELIGIBLE');
        if (apply) {
          await tx.insert(ticketBenefitRedemptionCorrections).values({ redemptionRecordId: item.redemptionEventId, operatorUserId: actorUserId, reason });
          await tx.update(ticketBenefitEntitlements).set({ state: 'active', redeemedAt: null, redeemedByUserId: null, updatedAt: new Date() })
            .where(eq(ticketBenefitEntitlements.id, item.entitlementId));
        }
        corrected++;
      }
      return { corrected, alreadyCorrected };
    }, apply ? {} : { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }
}

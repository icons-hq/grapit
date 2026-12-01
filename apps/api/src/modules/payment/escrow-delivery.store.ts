import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { DrizzleDB } from '../../database/drizzle.provider.js';
import { tossEscrowDeliveries } from '../../database/schema/index.js';

// Only the domestic Toss MID can own these orders. Legacy deposits predate useEscrow metadata.
const domesticPayment = sql`p.currency = 'KRW' AND p.provider = 'CARD'
  AND p.method IN ('CARD', '카드', 'TRANSFER', '계좌이체', 'VIRTUAL_ACCOUNT', '가상계좌')
  AND coalesce(p.provider_charge_currency, 'KRW') = 'KRW'
  AND coalesce(p.provider_metadata->>'secretKeyScope', 'default') = 'default'
  AND coalesce(p.provider_metadata->>'requestedProvider', '') <> 'OVERSEAS_CARD'`;

const restoredAt = sql`(p.provider_metadata->>'escrowRightsRestoredAt')::timestamptz`;
const confirmationTime = sql`greatest(p.paid_at, ${restoredAt})`;
const receiptTime = sql`greatest(qr.received_at, ${restoredAt})`;

export type EscrowDeliveryResult = {
  outcome: 'ready' | 'registered' | 'already_registered' | 'ineligible' | 'closed' | 'waiting' | 'review' | 'retry' | 'busy';
  reason?: string;
  deliveryId?: string;
  useEscrow?: boolean;
};

interface TicketDeliveryOrder extends Record<string, unknown> {
  paymentId: string;
  paymentKey: string;
  orderId: string;
  method: string;
  amount: number;
  confirmedAt: string | Date | null;
  receiverName: string;
  receivedAt: string | Date | null;
  hold: string | null;
}

export class EscrowDeliveryStore {
  constructor(private readonly db: DrizzleDB) {}

  async duePayments(limit: number) {
    const { rows } = await this.db.execute<{ id: string }>(sql`
      SELECT p.id FROM payments p JOIN reservations r ON r.id = p.reservation_id
      LEFT JOIN toss_escrow_deliveries d ON d.payment_id = p.id
      WHERE ${domesticPayment} AND r.status = 'CONFIRMED' AND p.status = 'DONE' AND p.paid_at IS NOT NULL
        AND (p.provider_metadata->>'useEscrow') IS DISTINCT FROM 'false'
        AND (d.payment_id IS NULL OR d.confirmed_at < date_trunc('milliseconds', ${confirmationTime}) OR d.next_attempt_at <= now())
      ORDER BY (p.method IN ('VIRTUAL_ACCOUNT','가상계좌')) DESC, coalesce(d.next_attempt_at, p.paid_at), p.id
      LIMIT ${limit}`);
    return rows.map(row => row.id);
  }

  async virtualAccountsOnDate(kstDate: string) {
    const { rows } = await this.db.execute<{ id: string; reservationNumber: string }>(sql`
      SELECT p.id, r.reservation_number AS "reservationNumber"
      FROM payments p JOIN reservations r ON r.id = p.reservation_id
      WHERE ${domesticPayment} AND p.method IN ('VIRTUAL_ACCOUNT','가상계좌')
        AND r.created_at >= (${kstDate}::date::timestamp AT TIME ZONE 'Asia/Seoul')
        AND r.created_at < ((${kstDate}::date + 1)::timestamp AT TIME ZONE 'Asia/Seoul')
      ORDER BY r.created_at, p.id`);
    return rows;
  }

  async readOrder(paymentId: string, db: Pick<DrizzleDB, 'execute'> = this.db) {
    const { rows } = await db.execute<TicketDeliveryOrder>(sql`
      SELECT p.id AS "paymentId", p.payment_key AS "paymentKey", p.toss_order_id AS "orderId",
        p.method, p.amount, ${confirmationTime} AS "confirmedAt", btrim(u.name) AS "receiverName", ${receiptTime} AS "receivedAt",
        CASE
          WHEN r.status <> 'CONFIRMED' OR p.status <> 'DONE' OR p.paid_at IS NULL THEN 'PAYMENT_NOT_COMPLETE'
          WHEN p.toss_order_id IS DISTINCT FROM r.toss_order_id OR p.amount <> r.total_amount THEN 'LOCAL_PAYMENT_MISMATCH'
          WHEN p.provider_metadata->>'useEscrow' = 'false' THEN 'NOT_ESCROW'
          WHEN EXISTS (SELECT 1 FROM refunds f WHERE f.payment_id = p.id) THEN 'REFUND_HISTORY'
          WHEN r.addon_ticket_item_id IS NOT NULL OR r.addon_amount <> 0
            OR EXISTS (SELECT 1 FROM booking_addon_holds h WHERE h.reservation_id = r.id) THEN 'ONSITE_ADDON'
          WHEN u.account_status <> 'active' OR length(btrim(u.name)) NOT BETWEEN 1 AND 50 THEN 'RECEIVER_UNVERIFIED'
          WHEN qr.seats = 0 OR qr.issued <> qr.seats THEN 'QR_NOT_ISSUED'
          WHEN ${receiptTime} < p.paid_at THEN 'QR_PREDATES_DEPOSIT'
          ELSE NULL
        END AS hold
      FROM payments p JOIN reservations r ON r.id = p.reservation_id JOIN users u ON u.id = r.user_id
      CROSS JOIN LATERAL (
        SELECT count(*) AS seats, count(credential.issued_at) AS issued, max(credential.issued_at) AS received_at
        FROM reservation_seats rs
        LEFT JOIN LATERAL (
          SELECT max(t.issued_at) AS issued_at FROM ticket_items i JOIN tickets t ON t.ticket_item_id = i.id
          WHERE i.reservation_id = r.id AND i.payment_id = p.id AND i.showtime_id = r.showtime_id
            AND i.status = 'active' AND i.seat_key = rs.seat_id
            AND t.payment_id = p.id AND t.reservation_id = r.id AND t.showtime_id = r.showtime_id
            AND t.status IN ('active', 'used')
        ) credential ON true
        WHERE rs.reservation_id = r.id
      ) qr
      WHERE p.id = ${paymentId} AND ${domesticPayment}`);
    const row = rows[0];
    return row && { ...row, confirmedAt: row.confirmedAt ? new Date(row.confirmedAt) : null,
      receivedAt: row.receivedAt ? new Date(row.receivedAt) : null };
  }

  async claim(paymentId: string, confirmedAt: Date, justIssued: boolean, operatorRetry: boolean) {
    const claimToken = randomUUID();
    const values = { confirmedAt, outcome: 'checking', reason: null, deliveryId: null, claimToken,
      nextAttemptAt: sql`now() + interval '2 minutes'`, updatedAt: sql`now()` };
    const table = tossEscrowDeliveries;
    const [claim] = await this.db.insert(table).values({ paymentId, ...values }).onConflictDoUpdate({
      target: table.paymentId,
      set: { ...values, attempts: sql`${table.attempts} + 1`,
        requestHash: sql`CASE WHEN ${table.confirmedAt} = excluded.confirmed_at THEN ${table.requestHash} END` },
      setWhere: sql`excluded.confirmed_at >= ${table.confirmedAt} AND (${table.nextAttemptAt} <= now() OR ${table.confirmedAt} < excluded.confirmed_at
        OR (${justIssued} AND ${table.outcome} = 'waiting' AND ${table.reason} = 'QR_NOT_ISSUED')
        OR (${operatorRetry} AND ${table.outcome} IN ('review', 'retry', 'waiting')))`,
    }).returning({ attempts: table.attempts });
    return claim && { claimToken, attempts: claim.attempts };
  }

  /** Freeze the first submission without copying a recipient name into the ledger. */
  async beginSubmission(paymentId: string, claimToken: string, requestHash: string) {
    const table = tossEscrowDeliveries;
    const [claim] = await this.db.update(table).set({ requestHash: sql`coalesce(${table.requestHash}, ${requestHash})` })
      .where(and(eq(table.paymentId, paymentId), eq(table.claimToken, claimToken), sql`${table.nextAttemptAt} > now()`))
      .returning({ hash: table.requestHash });
    if (!claim) return 'lost';
    return claim.hash === requestHash ? 'ready' : 'changed';
  }

  async submitUnderOrderLock(
    paymentId: string,
    claimToken: string,
    submit: (order: NonNullable<Awaited<ReturnType<EscrowDeliveryStore['readOrder']>>>) => Promise<EscrowDeliveryResult>,
  ): Promise<EscrowDeliveryResult> {
    return this.db.transaction(async tx => {
      // Bound the lock on the server too, in case Cloud Run suspends the API after the receipt response.
      await tx.execute(sql`SET LOCAL idle_in_transaction_session_timeout = '5s'`);
      const locked = await tx.execute(sql`
        SELECT r.id FROM reservations r JOIN payments p ON p.reservation_id = r.id
        JOIN toss_escrow_deliveries d ON d.payment_id = p.id
        WHERE p.id = ${paymentId} AND d.claim_token = ${claimToken} AND d.next_attempt_at > clock_timestamp()
        FOR SHARE OF r, p, d SKIP LOCKED`);
      if (!locked.rows.length) return { outcome: 'retry', reason: 'ORDER_OR_CLAIM_BUSY' };
      // A separate READ COMMITTED statement sees a cancellation that committed just before we took the lock.
      const order = await this.readOrder(paymentId, tx);
      if (!order) return { outcome: 'retry', reason: 'PAYMENT_CHANGED' };
      return submit(order);
    });
  }

  async previousResult(paymentId: string): Promise<EscrowDeliveryResult> {
    const [row] = await this.db.select().from(tossEscrowDeliveries).where(eq(tossEscrowDeliveries.paymentId, paymentId));
    if (row && (row.outcome === 'registered' || row.outcome === 'already_registered'
      || row.outcome === 'closed' || row.outcome === 'ineligible')) {
      return { outcome: row.outcome, ...(row.reason && { reason: row.reason }), ...(row.deliveryId && { deliveryId: row.deliveryId }) };
    }
    return { outcome: 'busy', reason: 'ALREADY_CLAIMED_OR_DEFERRED' };
  }

  async finish(paymentId: string, claimToken: string, attempts: number, result: EscrowDeliveryResult) {
    const delayMinutes = result.outcome === 'waiting' ? 5
      : result.outcome === 'retry' ? Math.min(360, 2 ** Math.min(attempts - 1, 9)) : null;
    const table = tossEscrowDeliveries;
    await this.db.update(table).set({
      outcome: result.outcome, reason: result.reason ?? null, deliveryId: result.deliveryId ?? null,
      claimToken: null, updatedAt: sql`now()`,
      nextAttemptAt: delayMinutes === null ? null : sql`now() + ${delayMinutes} * interval '1 minute'`,
    }).where(and(eq(table.paymentId, paymentId), eq(table.claimToken, claimToken)));
  }
}

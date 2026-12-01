import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '../database/schema/index.js';
import { EscrowDeliveryService } from '../modules/payment/escrow-delivery.service.js';
import { EscrowDeliveryStore } from '../modules/payment/escrow-delivery.store.js';
import { TossPaymentsClient } from '../modules/payment/toss-payments.client.js';

async function main() {
  const [date, mode, ...extra] = process.argv.slice(2);
  const midnight = new Date(date + 'T00:00:00Z');
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(midnight.getTime())
    || midnight.toISOString().slice(0, 10) !== date || (mode !== undefined && mode !== '--apply') || extra.length) {
    throw new Error('Usage: escrow-delivery YYYY-MM-DD [--apply]');
  }
  if (!process.env.DATABASE_URL || !process.env.TOSS_SECRET_KEY) throw new Error('ESCROW_CONNECTION_SETTINGS_REQUIRED');
  const apply = mode === '--apply';
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 5000,
    statement_timeout: 15000, ...(!apply && { options: '-c default_transaction_read_only=on' }) });
  try {
    const db = drizzle(pool, { schema });
    const config = new ConfigService({ TOSS_ESCROW_DELIVERY_ENABLED: String(apply) });
    const service = new EscrowDeliveryService(db, new TossPaymentsClient(config), config);
    const candidates = await new EscrowDeliveryStore(db).virtualAccountsOnDate(date);
    const orders = [];
    let escrowPayments = 0;
    const counts: Record<string, number> = {};
    for (const candidate of candidates) {
      const { outcome, reason, useEscrow } = apply ? await service.process(candidate.id, 'operator') : await service.preview(candidate.id);
      if (useEscrow === true) escrowPayments++;
      orders.push({ reservationNumber: candidate.reservationNumber, outcome, reason, useEscrow });
      counts[outcome] = (counts[outcome] ?? 0) + 1;
    }
    process.stdout.write(JSON.stringify({ date, mode: apply ? 'apply' : 'preview', ...(!apply && { escrowPayments }), counts, orders }, null, 2) + '\n');
  } finally { await pool.end(); }
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : '';
  process.stderr.write((message.startsWith('Usage:') || message === 'ESCROW_CONNECTION_SETTINGS_REQUIRED'
    ? message : 'ESCROW_DELIVERY_FAILED') + '\n');
  process.exitCode = 1;
});

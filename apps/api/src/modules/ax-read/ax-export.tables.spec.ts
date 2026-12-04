import { is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import * as schema from '../../database/schema/index.js';
import { AX_EXPORT, AX_SECRET_COLUMN, AX_WITHHELD, axPersonalEnabled } from './ax-export.tables.js';
import { axTables } from './ax-read.service.js';

const configs = Object.values(schema).flatMap((value) => (is(value, PgTable) ? [getTableConfig(value)] : []));
const columnsOf = (table: string) => configs.find((c) => c.name === table)!.columns.map((c) => c.name);

describe('AX export allowlist', () => {
  it('lists every table of the schema exactly once, as exported or withheld', () => {
    const listed = [...Object.keys(AX_EXPORT), ...Object.keys(AX_WITHHELD)];
    expect(new Set(listed).size).toBe(listed.length);
    expect([...listed].sort()).toEqual(configs.map((c) => c.name).sort());
  });

  it('names only columns that exist', () => {
    for (const [table, rule] of Object.entries(AX_EXPORT)) {
      const existing = columnsOf(table);
      for (const column of [...(rule.omit ?? []), ...(rule.personal ?? []), ...(rule.cursor ? [rule.cursor] : [])]) {
        expect(existing, `${table}.${column}`).toContain(column);
      }
      for (const derived of Object.keys(rule.derive ?? {})) {
        expect(existing, `${table}.${derived}`).not.toContain(derived);
      }
    }
  });

  it('exports every allowed table with its primary key', () => {
    const exported = axTables(true).map((t) => t.name);
    expect(exported).toEqual(Object.keys(AX_EXPORT).map((name) => `public.${name}`).sort());
    for (const table of axTables(false)) {
      expect(table.key.length, table.name).toBeGreaterThan(0);
      expect(table.columns.map((c) => c.name), table.name).toEqual(expect.arrayContaining(table.key));
    }
  });

  it('never exports secrets, provider payloads or what a buyer wrote', () => {
    const exported = new Map(axTables(true).map((t) => [t.name, t.columns.map((c) => c.name)]));
    for (const [table, columns] of exported) {
      for (const column of columns) expect(AX_SECRET_COLUMN.test(column), `${table}.${column}`).toBe(false);
    }
    expect(exported.get('public.users')).not.toContain('password_hash');
    expect(exported.get('public.payments')).not.toEqual(expect.arrayContaining(['payment_key', 'provider_metadata']));
    expect(exported.get('public.refunds')).not.toContain('provider_refund_key');
    expect(exported.get('public.tickets')).not.toEqual(expect.arrayContaining(['qr_token_jti', 'secret_version']));
    expect(exported.get('public.reservations')).not.toEqual(expect.arrayContaining(['admission_token', 'queue_session_id']));
    expect(exported.get('public.support_messages')).not.toContain('body');
    expect(exported.get('public.support_messages')).toContain('char_count');
    for (const withheld of Object.keys(AX_WITHHELD)) expect(exported.has(`public.${withheld}`)).toBe(false);
  });

  it('exports personal columns only when AX_SYNC_PERSONAL is on', () => {
    expect(axPersonalEnabled({})).toBe(false);
    expect(axPersonalEnabled({ AX_SYNC_PERSONAL: 'true' })).toBe(false);
    expect(axPersonalEnabled({ AX_SYNC_PERSONAL: 'on' })).toBe(true);
    const off = new Map(axTables(false).map((t) => [t.name, t.columns.map((c) => c.name)]));
    const on = new Map(axTables(true).map((t) => [t.name, t.columns.map((c) => c.name)]));
    for (const [table, rule] of Object.entries(AX_EXPORT)) {
      for (const column of rule.personal ?? []) {
        expect(off.get(`public.${table}`), `${table}.${column}`).not.toContain(column);
        expect(on.get(`public.${table}`), `${table}.${column}`).toContain(column);
      }
    }
    expect(off.get('public.users')).toEqual(expect.arrayContaining(['id', 'country', 'role', 'created_at']));
  });

  it('orders by updated_at, then created_at, then the rule cursor', () => {
    const cursor = new Map(axTables(false).map((t) => [t.name, t.cursor]));
    expect(cursor.get('public.reservations')).toBe('updated_at');
    expect(cursor.get('public.payments')).toBe('created_at');
    expect(cursor.get('public.consent_audit_logs')).toBe('agreed_at');
    expect(cursor.get('public.reservation_seats')).toBeNull();
  });
});

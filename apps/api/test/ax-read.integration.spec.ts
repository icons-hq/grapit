import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import type { StartedTestContainer } from 'testcontainers';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import * as schema from '../src/database/schema/index.js';
import { AxReadInvalid, AxReadService, type AxPage } from '../src/modules/ax-read/ax-read.service.js';
import { startPostgresContainer, type StartedPostgres } from './helpers/postgres-container.js';
import { createPostgresPoolCleanup } from './helpers/postgres-pool-cleanup.js';

const read = (table: string, more: Partial<Parameters<AxReadService['read']>[0]> = {}) => ({
  table, columns: null, after: null, where: null, limit: 500, settled: null, ...more,
});

// Real Postgres: keyset paging over microsecond timestamps, the safety horizon against a
// transaction in flight, and the pg_read_all_stats requirement cannot be shown on a mock.
describe('AX read route on Postgres', () => {
  let postgres: StartedPostgres;
  let container: StartedTestContainer;
  let pool: Pool;
  let closePool: (() => Promise<void>) | undefined;
  let service: AxReadService;
  const venueIds: string[] = [];
  const buyer = randomUUID();

  async function readAll(table: string, more: Partial<Parameters<AxReadService['read']>[0]> = {}) {
    const rows: Record<string, unknown>[] = [];
    let after: AxPage['next'] = null;
    for (let i = 0; i < 100; i += 1) {
      const page = await service.read(read(table, { ...more, after }));
      rows.push(...page.rows);
      if (!page.next) return rows;
      after = page.next;
    }
    throw new Error('paging did not end');
  }

  beforeAll(async () => {
    postgres = await startPostgresContainer({ database: 'ax_read_test' });
    container = postgres.container;
    pool = new Pool({ connectionString: postgres.connectionString });
    closePool = createPostgresPoolCleanup(pool);
    await migrate(drizzle(pool), { migrationsFolder: 'src/database/migrations' });
    service = new AxReadService(drizzle(pool, { schema }));

    // 25 venues, 5 per microsecond step, all older than the safety horizon.
    for (let i = 0; i < 25; i += 1) {
      const id = randomUUID();
      venueIds.push(id);
      await pool.query(
        `INSERT INTO venues (id, name, created_at, updated_at)
         VALUES ($1, $2, now() - interval '1 hour', now() - interval '1 hour' + ($3 || ' microseconds')::interval)`,
        [id, `Venue ${i}`, String(Math.floor(i / 5))],
      );
    }
    await pool.query(
      `INSERT INTO users (id,email,password_hash,name,phone,gender,birth_date,country,created_at,updated_at)
       VALUES ($1,'ax-buyer@example.test','hash','Buyer','+821012345678','unspecified','1990-01-01','KR',
               now() - interval '1 hour', now() - interval '1 hour')`,
      [buyer],
    );
  }, 180000);

  afterEach(() => {
    delete process.env['AX_SYNC_PERSONAL'];
  });

  afterAll(async () => {
    await closePool?.();
    await container?.stop();
  });

  it('lists exported tables only and records the catalog read', async () => {
    const { tables } = await service.catalog();
    const names = tables.map((t) => t.name);
    expect(names).toContain('public.reservations');
    expect(names).not.toContain('public.refresh_tokens');
    expect(names).not.toContain('public.ax_read_log');
    const users = tables.find((t) => t.name === 'public.users')!;
    expect(users).toMatchObject({ key: ['id'], cursor: 'updated_at' });
    expect(users.columns.map((c) => c.name)).not.toEqual(expect.arrayContaining(['password_hash', 'email', 'phone']));
    const logged = await pool.query(`SELECT outcome, table_name FROM ax_read_log ORDER BY created_at DESC LIMIT 1`);
    expect(logged.rows[0]).toEqual({ outcome: 'ok', table_name: null });
  });

  it('pages every row once across equal microsecond timestamps', async () => {
    const first = await service.read(read('public.venues', { limit: 7 }));
    expect(first.rows).toHaveLength(7);
    expect(first.next).not.toBeNull();
    expect(String(first.next!.at)).toMatch(/T\d\d:\d\d:\d\d(\.\d{1,6})?\+00:00$/);
    const rows = await readAll('public.venues', { limit: 7 });
    expect(rows.map((r) => r['id']).sort()).toEqual([...venueIds].sort());
    expect(new Set(rows.map((r) => r['id'])).size).toBe(25);
  });

  it('returns only the asked columns plus the order columns', async () => {
    const page = await service.read(read('public.venues', { columns: ['name'], limit: 1 }));
    expect(Object.keys(page.rows[0]!).sort()).toEqual(['id', 'name', 'updated_at']);
  });

  it('filters by values and treats a value of the wrong shape as a bad request', async () => {
    const page = await service.read(read('public.venues', { where: { id: venueIds.slice(0, 3) } }));
    expect(page.rows).toHaveLength(3);
    expect(page.settled_before).toBeNull();
    await expect(service.read(read('public.venues', { where: { id: ['not-a-uuid'] } }))).rejects.toBeInstanceOf(AxReadInvalid);
    await expect(service.read(read('public.venues', { where: { nope: ['x'] } }))).rejects.toBeInstanceOf(AxReadInvalid);
    await expect(service.read(read('public.venues', { after: { at: 'x', key: 'y' } }))).rejects.toBeInstanceOf(AxReadInvalid);
    await expect(service.read(read('public.refresh_tokens'))).rejects.toBeInstanceOf(AxReadInvalid);
    await expect(service.read(read('public.users', { where: { email: ['ax-buyer@example.test'] } }))).rejects.toBeInstanceOf(AxReadInvalid);
  });

  it('keeps personal columns back until AX_SYNC_PERSONAL is on, and never the password hash', async () => {
    const [hidden] = (await service.read(read('public.users', { where: { id: [buyer] } }))).rows;
    expect(hidden).toMatchObject({ id: buyer, country: 'KR' });
    expect(hidden).not.toHaveProperty('email');
    expect(hidden).not.toHaveProperty('phone');
    expect(hidden).not.toHaveProperty('password_hash');

    process.env['AX_SYNC_PERSONAL'] = 'on';
    const [shown] = (await service.read(read('public.users', { where: { id: [buyer] } }))).rows;
    expect(shown).toMatchObject({ email: 'ax-buyer@example.test', phone: '+821012345678' });
    expect(shown).not.toHaveProperty('password_hash');
  });

  it('exports a character count instead of what a buyer wrote', async () => {
    const thread = randomUUID();
    await pool.query(
      `INSERT INTO support_threads (id, source, category, title, user_id, sla_due_at) VALUES ($1, 'qna', 'booking', 'Private title', $2, now())`,
      [thread, buyer],
    );
    await pool.query(
      `INSERT INTO support_messages (thread_id, author_type, author_user_id, locale, body, created_at)
       VALUES ($1, 'customer', $2, 'ko', '열 글자짜리 문의 본문', now() - interval '1 hour')`,
      [thread, buyer],
    );
    const [message] = (await service.read(read('public.support_messages', { where: { thread_id: [thread] } }))).rows;
    expect(message).toMatchObject({ thread_id: thread, char_count: 12 });
    expect(message).not.toHaveProperty('body');
    const [exported] = (await service.read(read('public.support_threads', { where: { id: [thread] } }))).rows;
    expect(exported).not.toHaveProperty('title');
  });

  it('holds back rows newer than a transaction in flight until the full reconciliation', async () => {
    const early = randomUUID();
    const late = randomUUID();
    await pool.query(`INSERT INTO venues (id, name, updated_at) VALUES ($1, 'Early', now() - interval '10 minutes')`, [early]);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT 1`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await pool.query(`INSERT INTO venues (id, name) VALUES ($1, 'Late')`, [late]);

      const page = await service.read(read('public.venues', { where: null, limit: 1000 }));
      const ids = page.rows.map((r) => r['id']);
      expect(ids).toContain(early);
      expect(ids).not.toContain(late);
      expect(new Date(page.settled_before!).getTime()).toBeLessThan(Date.now() - 55_000);

      const sweep = await service.read(read('public.venues', { settled: false, limit: 1000 }));
      expect(sweep.settled_before).toBeNull();
      expect(sweep.rows.map((r) => r['id'])).toContain(late);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('fails closed when the role cannot see other sessions', async () => {
    await pool.query(`CREATE ROLE ax_plain LOGIN PASSWORD 'plain'`);
    await pool.query(`GRANT USAGE ON SCHEMA public TO ax_plain`);
    await pool.query(`GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA public TO ax_plain`);
    const plainPool = new Pool({ host: postgres.host, port: postgres.port, database: postgres.database, user: 'ax_plain', password: 'plain' });
    const closePlain = createPostgresPoolCleanup(plainPool);
    try {
      const plain = new AxReadService(drizzle(plainPool, { schema }));
      await expect(plain.read(read('public.venues'))).rejects.toThrow('ax_read_horizon_unavailable');
      await pool.query(`GRANT pg_read_all_stats TO ax_plain`);
      const page = await plain.read(read('public.venues', { limit: 5 }));
      expect(page.rows).toHaveLength(5);
    } finally {
      await closePlain();
    }
  });

  it('records table and column names and a row count, never values', async () => {
    await pool.query(`DELETE FROM ax_read_log`);
    await service.read(read('public.venues', { columns: ['name'], where: { id: [venueIds[0]!] } }));
    await service.read(read('public.castings'));
    await service.note('rejected', { table: 'public.venues', where: { id: ['secret-value'] }, columns: ['name', 'bad name'] });
    await service.note('failed', 'not an object');
    const { rows } = await pool.query(
      `SELECT outcome, table_name, column_names, filter_columns, row_count FROM ax_read_log ORDER BY created_at, outcome`,
    );
    expect(rows).toEqual([
      { outcome: 'ok', table_name: 'public.venues', column_names: ['name'], filter_columns: ['id'], row_count: 1 },
      { outcome: 'rejected', table_name: 'public.venues', column_names: ['name'], filter_columns: ['id'], row_count: 0 },
      { outcome: 'failed', table_name: null, column_names: null, filter_columns: null, row_count: 0 },
    ]);
    expect(JSON.stringify(rows)).not.toContain('secret-value');
  });

  it('deletes access records older than two years when the catalog is read', async () => {
    await pool.query(`INSERT INTO ax_read_log (outcome, created_at) VALUES ('ok', now() - interval '731 days'), ('ok', now() - interval '729 days')`);
    await service.catalog();
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ax_read_log WHERE created_at < now() - interval '700 days'`);
    expect(rows[0].n).toBe(1);
  });
});

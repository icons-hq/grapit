import { Inject, Injectable } from '@nestjs/common';
import { is, sql, type SQL } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { DRIZZLE, type DrizzleDB } from '../../database/drizzle.provider.js';
import * as schema from '../../database/schema/index.js';
import { axReadLog } from '../../database/schema/index.js';
import { AX_EXPORT, AX_SECRET_COLUMN, axPersonalEnabled } from './ax-export.tables.js';

/*
 * The AX read route: the company's internal work platform (AX) pulls a read-only copy of Grabit's
 * business tables every 10 minutes. The contract is shared with the other services AX mirrors.
 *
 * - No table: the catalog of readable tables and columns. With a table: one page of its rows.
 * - Rows are ordered by (change-time column, primary key). Pass the response's `next` back as
 *   `after` to continue; `next: null` means the end.
 * - The change-time column (cursor) is updated_at, else created_at, else the rule's own cursor,
 *   else none (the reader then copies the table whole once a day).
 * - Continuation only returns rows older than the safety horizon (`settled_before`), so a row
 *   committed late by a transaction still in flight cannot land behind a position already passed.
 *   `settled: false` turns the horizon off for the reader's daily full reconciliation.
 * - A response stops at 2MB, so a short page can still carry a `next`.
 * - What leaves is decided by ax-export.tables.ts. Table and column names from a request reach
 *   SQL only when they are in that list.
 */

export interface AxColumn {
  name: string;
  type: string;
}

export interface AxTable {
  name: string;
  key: string[];
  cursor: string | null;
  columns: AxColumn[];
}

export interface AxReadRequest {
  table: string;
  columns: string[] | null;
  after: { at?: unknown; key?: unknown } | null;
  where: Record<string, unknown[]> | null;
  limit: number;
  settled: boolean | null;
}

export interface AxPage {
  table: string;
  key: string[];
  cursor: string | null;
  rows: Record<string, unknown>[];
  settled_before: string | null;
  next: { at: unknown; key: Record<string, unknown> } | null;
}

/** The request is wrong (400). Every other error is a failed read (502). */
export class AxReadInvalid extends Error {}

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_WHERE_VALUES = 1000;
/**
 * Margin of the safety horizon. updated_at is often stamped by the API clock before the statement
 * reaches the database, so the horizon sits this far before the oldest transaction in flight.
 * What still slips through is repaired by the reader's daily full reconciliation.
 */
const SETTLE_MARGIN_SECONDS = 60;
export const AX_LOG_RETENTION_DAYS = 730;
export const AX_TABLE_PATTERN = /^public\.[a-z_][a-z0-9_]{0,62}$/;
export const AX_COLUMN_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;

type Source = AxTable & { table: string; exprs: Record<string, string> };
type TableConfig = ReturnType<typeof getTableConfig>;
type ReadLog = typeof axReadLog.$inferInsert;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isScalar = (value: unknown): value is string | number | boolean =>
  ['string', 'number', 'boolean'].includes(typeof value);
const castType = (type: string) =>
  type === 'serial' ? 'integer' : type === 'bigserial' ? 'bigint' : type;

function cursorOf(config: TableConfig, exported: Set<string>, own?: string): string | null {
  const stamp = (name: string) =>
    exported.has(name)
    && config.columns.some(
      (c) => c.name === name && c.notNull && c.getSQLType().includes('with time zone'),
    );
  return ['updated_at', 'created_at', ...(own ? [own] : [])].find(stamp) ?? null;
}

function sourceOf(config: TableConfig, personal: boolean): Source | null {
  const rule = AX_EXPORT[config.name];
  if (!rule || (config.schema ?? 'public') !== 'public') return null;
  const hidden = new Set([...(rule.omit ?? []), ...(personal ? [] : (rule.personal ?? []))]);
  const columns = config.columns
    .filter((c) => !hidden.has(c.name) && !AX_SECRET_COLUMN.test(c.name))
    .map((c) => ({ name: c.name, type: castType(c.getSQLType()) }));
  const single = config.columns.filter((c) => c.primary).map((c) => c.name);
  const key = single.length
    ? single
    : (config.primaryKeys[0]?.columns.map((c) => c.name) ?? []);
  const names = new Set(columns.map((c) => c.name));
  // A table without a primary key, or whose key is hidden, cannot be mirrored row by row.
  if (!key.length || !key.every((k) => names.has(k))) return null;
  const derived = Object.entries(rule.derive ?? {});
  return {
    name: `public.${config.name}`,
    table: config.name,
    key,
    cursor: cursorOf(config, names, rule.cursor),
    columns: [...columns, ...derived.map(([name, d]) => ({ name, type: d.type }))],
    exprs: Object.fromEntries(derived.map(([name, d]) => [name, d.sql])),
  };
}

function sources(personal: boolean): Source[] {
  return Object.values(schema)
    .flatMap((value) => (is(value, PgTable) ? [sourceOf(getTableConfig(value), personal)] : []))
    .filter((s): s is Source => s !== null)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Exported tables and columns: the allowlist applied to the schema. */
export function axTables(personal: boolean = axPersonalEnabled()): AxTable[] {
  return sources(personal).map(({ name, key, cursor, columns }) => ({ name, key, cursor, columns }));
}

/** PostgreSQL error code; drizzle wraps the driver error in `cause`. */
function pgCode(error: unknown): string {
  const own = (error as { code?: unknown } | null)?.code;
  const inner = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return String(own ?? inner ?? '');
}

const typed = (value: string | number | boolean, type: string) =>
  sql`${String(value)}::${sql.raw(type)}`;

/** Rows after the given position: (change time, primary key...) > (after). */
function afterCondition(source: Source, order: string[], after: NonNullable<AxReadRequest['after']>): SQL {
  const key = isObject(after.key) ? after.key : null;
  const values = order.map((col) => (col === source.cursor ? after.at : key?.[col]));
  if (!key || !values.every(isScalar)) throw new AxReadInvalid('invalid_cursor');
  const types = new Map(source.columns.map((c) => [c.name, c.type]));
  const left = sql.join(order.map((col) => sql.identifier(col)), sql`, `);
  const right = sql.join(
    order.map((col, i) => typed(values[i] as string, types.get(col)!)),
    sql`, `,
  );
  return sql`(${left}) > (${right})`;
}

/** Filter by column values: {column: [value...]}. */
function whereConditions(source: Source, where: Record<string, unknown[]>): SQL[] {
  return Object.entries(where).map(([col, values]) => {
    const column = source.columns.find((c) => c.name === col && !(col in source.exprs));
    if (!column || values.length > MAX_WHERE_VALUES || !values.every(isScalar)) {
      throw new AxReadInvalid('invalid_where');
    }
    const list = JSON.stringify(values.map(String));
    return sql`${sql.identifier(col)} = any(array(select jsonb_array_elements_text(${list}::jsonb))::${sql.raw(column.type)}[])`;
  });
}

/** Keeps what fits in one response. A row over the limit becomes a placeholder with its order columns. */
function trimRows(rows: Record<string, unknown>[], order: string[]): Record<string, unknown>[] {
  const kept: Record<string, unknown>[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (bytes >= MAX_BYTES) break;
    const size = Buffer.byteLength(JSON.stringify(row));
    const placeholder = {
      ...Object.fromEntries(order.map((k) => [k, row[k]])),
      _ax_read_omitted: 'oversize_row',
    };
    kept.push(size > MAX_BYTES ? placeholder : row);
    bytes += Math.min(size, MAX_BYTES);
  }
  return kept;
}

const names = (value: unknown): string[] | null =>
  Array.isArray(value)
    ? value.filter((c): c is string => typeof c === 'string' && AX_COLUMN_PATTERN.test(c)).slice(0, 200)
    : null;

@Injectable()
export class AxReadService {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  /** Catalog: primary key, change-time column, estimated row count and columns of each table. */
  async catalog(): Promise<{ tables: Array<AxTable & { rows: number | null }> }> {
    const estimates = await this.rows<{ name: string; rows: string | number | null }>(sql`
      select c.relname as name, nullif(greatest(c.reltuples, -1)::bigint, -1) as rows
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r'`);
    const count = new Map(estimates.map((e) => [e.name, e.rows === null ? null : Number(e.rows)]));
    const tables = sources(axPersonalEnabled()).map((s) => ({
      name: s.name,
      key: s.key,
      cursor: s.cursor,
      rows: count.get(s.table) ?? null,
      columns: s.columns,
    }));
    await this.log({ outcome: 'ok' });
    await this.prune().catch(() => undefined);
    return { tables };
  }

  /** One page of a table. */
  async read(read: AxReadRequest): Promise<AxPage> {
    const source = sources(axPersonalEnabled()).find((s) => s.name === read.table);
    if (!source) throw new AxReadInvalid('unknown_table');
    const order = source.cursor ? [source.cursor, ...source.key] : source.key;
    const wanted = source.columns.filter(
      (c) => !read.columns || read.columns.includes(c.name) || order.includes(c.name),
    );
    const conditions: SQL[] = [];
    if (read.after) conditions.push(afterCondition(source, order, read.after));
    if (read.where) conditions.push(...whereConditions(source, read.where));
    // A filtered re-read returns what is visible now; only continuation uses the horizon.
    const settled =
      source.cursor && (read.settled ?? read.where === null) ? await this.settledBefore() : null;
    if (settled) conditions.push(sql`${sql.identifier(source.cursor!)} < ${settled}::timestamptz`);

    const found = await this.select(source, wanted, conditions, order, read.limit);
    const rows = trimRows(found, order);
    const last = rows.at(-1);
    const done = found.length < read.limit && rows.length === found.length;
    if (rows.length > 0 || read.where) {
      await this.log({
        outcome: 'ok',
        tableName: source.name,
        columnNames: read.columns,
        filterColumns: read.where ? Object.keys(read.where).sort() : null,
        rowCount: rows.length,
      });
    }
    return {
      table: source.name,
      key: source.key,
      cursor: source.cursor,
      rows,
      settled_before: settled,
      next: done || !last ? null : this.position(source, last),
    };
  }

  /** Record of a request that returned no rows (rejected or failed). Names only; never changes the response. */
  async note(outcome: 'rejected' | 'failed', input: unknown): Promise<void> {
    const body = isObject(input) ? input : {};
    const table = typeof body['table'] === 'string' && AX_TABLE_PATTERN.test(body['table']) ? body['table'] : null;
    const filters = isObject(body['where']) ? names(Object.keys(body['where'])) : null;
    await this.log({
      outcome,
      tableName: table,
      columnNames: names(body['columns']),
      filterColumns: filters,
    }).catch(() => undefined);
  }

  private position(source: Source, last: Record<string, unknown>): NonNullable<AxPage['next']> {
    return {
      at: source.cursor ? last[source.cursor] : null,
      key: Object.fromEntries(source.key.map((k) => [k, last[k]])),
    };
  }

  private async select(
    source: Source,
    wanted: AxColumn[],
    conditions: SQL[],
    order: string[],
    limit: number,
  ): Promise<Record<string, unknown>[]> {
    const columns = sql.join(
      wanted.map((c) =>
        c.name in source.exprs
          ? sql`(${sql.raw(source.exprs[c.name]!)}) as ${sql.identifier(c.name)}`
          : sql.identifier(c.name),
      ),
      sql`, `,
    );
    const filter = conditions.length ? sql`where ${sql.join(conditions, sql` and `)}` : sql``;
    const by = sql.join(order.map((col) => sql.identifier(col)), sql`, `);
    try {
      const found = await this.rows<{ doc: Record<string, unknown> }>(
        sql`select to_jsonb(r) as doc from (select ${columns} from ${sql.identifier(source.table)} ${filter} order by ${by} limit ${sql.raw(String(limit))}) r`,
      );
      return found.map((r) => r.doc);
    } catch (error) {
      // A value of the wrong shape (other text in a uuid column) is a bad request.
      if (pgCode(error).startsWith('22')) throw new AxReadInvalid('invalid_value');
      throw error;
    }
  }

  /**
   * The time before which no transaction in flight can still insert: the oldest transaction start
   * in pg_stat_activity minus the margin. Other sessions' start times are visible only with
   * pg_read_all_stats (or superuser); without it the horizon cannot be trusted, so the read fails.
   * A transaction held for over an hour stops holding the horizon back.
   */
  private async settledBefore(): Promise<string> {
    const margin = sql.raw(`interval '${SETTLE_MARGIN_SECONDS} seconds'`);
    const [row] = await this.rows<{ at: string | null; visible: boolean | null }>(sql`
      select to_jsonb(greatest(min(a.xact_start), clock_timestamp() - interval '1 hour') - ${margin}) #>> '{}' as at,
             (select r.rolsuper or pg_has_role(current_user, 'pg_read_all_stats', 'member')
                from pg_roles r where r.rolname = current_user) as visible
        from pg_stat_activity a
       where a.datname = current_database() and a.xact_start is not null
         and a.backend_type <> 'autovacuum worker'`);
    if (!row?.visible || !row.at) throw new Error('ax_read_horizon_unavailable');
    return row.at;
  }

  private async prune(): Promise<void> {
    await this.db.execute(
      sql`delete from ax_read_log where created_at < now() - make_interval(days => ${AX_LOG_RETENTION_DAYS})`,
    );
  }

  private async log(values: ReadLog): Promise<void> {
    await this.db.insert(axReadLog).values(values);
  }

  private async rows<T extends Record<string, unknown>>(query: SQL): Promise<T[]> {
    const result = await this.db.execute(query);
    return result.rows as T[];
  }
}

import { index, integer, jsonb, pgTable, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';

/**
 * Access record of the AX read route (modules/ax-read). One row per catalog
 * read, per page that returned rows, per filtered read and per rejected or
 * failed request. It holds table and column names and a row count, never row
 * values. Rows older than two years are deleted when the catalog is read.
 */
export const axReadLog = pgTable(
  'ax_read_log',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    outcome: varchar('outcome', { length: 16 }).notNull(),
    tableName: varchar('table_name', { length: 80 }),
    columnNames: jsonb('column_names').$type<string[]>(),
    filterColumns: jsonb('filter_columns').$type<string[]>(),
    rowCount: integer('row_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_ax_read_log_created_at').on(table.createdAt)],
);

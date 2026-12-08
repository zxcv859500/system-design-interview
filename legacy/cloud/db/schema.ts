import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';

// A bounded session aggregate makes each user/AI transition one atomic CAS.
export const interviews = sqliteTable('interviews', {
  id: text('id').primaryKey(),
  owner: text('owner').notNull(),
  version: integer('version').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  payload: text('payload').notNull(),
}, table => [index('interviews_owner_updated').on(table.owner, table.updatedAt)]);

// Usage survives interview deletion; the token only authorizes this transaction's insert.
export const dailyUsage = sqliteTable('daily_usage', {
  ownerDay: text('owner_day').primaryKey(),
  count: integer('count').notNull().default(0),
  token: text('token'),
});

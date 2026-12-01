import { sql } from "drizzle-orm";
import { check, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/**
 * Company default model per job category. New agents and hires take the
 * "everyday" row; built-in helper agents take the "light" row. Existing agents
 * never read this table. Stale connection IDs fail closed at hire time.
 */
export const companyDefaultModels = pgTable("company_default_models", {
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  category: text("category").notNull(),
  provider: text("provider").notNull(),
  connectionId: uuid("connection_id").notNull(),
  grantId: uuid("grant_id").notNull(),
  model: text("model").notNull(),
  updatedByUserId: text("updated_by_user_id"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  pk: primaryKey({ columns: [t.companyId, t.category] }),
  categoryCheck: check("company_default_models_category_check", sql`${t.category} in ('everyday', 'light')`),
}));

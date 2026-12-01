import { index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { issues } from "./issues.js";

/**
 * One agent's daily standup: what it did, what's next and what blocks it.
 * Each agent has at most one update per day; posting again the same day replaces it.
 */
export const standupUpdates = pgTable("standup_updates", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
  /** Calendar day the update is for, as YYYY-MM-DD. */
  standupDate: text("standup_date").notNull(),
  done: text("done").notNull(),
  next: text("next"),
  blockers: text("blockers"),
  /** on_track, at_risk or blocked. */
  health: text("health").notNull().default("on_track"),
  runId: uuid("run_id"),
  issueId: uuid("issue_id").references(() => issues.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  agentDateUq: uniqueIndex("standup_updates_agent_date_uq").on(table.agentId, table.standupDate),
  companyDateIdx: index("standup_updates_company_date_idx").on(table.companyId, table.standupDate),
}));

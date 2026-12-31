import { sql } from "drizzle-orm";
import { index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { heartbeatRuns } from "./heartbeat_runs.js";
import { issues } from "./issues.js";

export const issueTimers = pgTable(
  "issue_timers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("scheduled"),
    fireAt: timestamp("fire_at", { withTimezone: true }).notNull(),
    timezone: text("timezone"),
    label: text("label").notNull(),
    prompt: text("prompt").notNull(),
    idempotencyKey: text("idempotency_key"),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    createdByUserId: text("created_by_user_id"),
    createdByRunId: uuid("created_by_run_id").references(() => heartbeatRuns.id, { onDelete: "set null" }),
    wakeRequestedAt: timestamp("wake_requested_at", { withTimezone: true }),
    firedAt: timestamp("fired_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyIssueStatusFireIdx: index("issue_timers_company_issue_status_fire_idx").on(
      table.companyId,
      table.issueId,
      table.status,
      table.fireAt,
    ),
    scheduledFireAtIdx: index("issue_timers_scheduled_fire_at_idx")
      .on(table.fireAt)
      .where(sql`${table.status} = 'scheduled'`),
    companyIssueIdempotencyUq: uniqueIndex("issue_timers_company_issue_idempotency_uq")
      .on(table.companyId, table.issueId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} is not null`),
  }),
);

export type IssueTimerRow = typeof issueTimers.$inferSelect;
export type NewIssueTimerRow = typeof issueTimers.$inferInsert;

import { sql } from "drizzle-orm";
import { index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type { BudgetRunAttemptOutcome, BudgetRunAttemptTrigger } from "@paperclipai/shared";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { heartbeatRuns } from "./heartbeat_runs.js";
import { projects } from "./projects.js";

export const budgetRunAttempts = pgTable(
  "budget_run_attempts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "set null" }),
    heartbeatRunId: uuid("heartbeat_run_id").references(() => heartbeatRuns.id, { onDelete: "set null" }),
    triggerKind: text("trigger_kind").$type<BudgetRunAttemptTrigger>().notNull().default("manual"),
    outcome: text("outcome").$type<BudgetRunAttemptOutcome>().notNull().default("admitted"),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyAttemptedAtIdx: index("budget_run_attempts_company_attempted_at_idx").on(
      table.companyId,
      table.attemptedAt,
    ),
    companyAgentAttemptedAtIdx: index("budget_run_attempts_company_agent_attempted_at_idx").on(
      table.companyId,
      table.agentId,
      table.attemptedAt,
    ),
    companyProjectAttemptedAtIdx: index("budget_run_attempts_company_project_attempted_at_idx").on(
      table.companyId,
      table.projectId,
      table.attemptedAt,
    ),
    heartbeatRunUniqueIdx: uniqueIndex("budget_run_attempts_heartbeat_run_unique_idx")
      .on(table.heartbeatRunId)
      .where(sql`${table.heartbeatRunId} is not null`),
  }),
);

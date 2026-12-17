import { pgTable, uuid, text, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { issues } from "./issues.js";

/**
 * One row per task in a person's sidebar Recents for a company. The server
 * keeps the list so every browser and device shows the same Recents.
 */
export const userRecentTasks = pgTable(
  "user_recent_tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyUserRecordedIdx: index("user_recent_tasks_company_user_recorded_idx").on(
      table.companyId,
      table.userId,
      table.recordedAt,
    ),
    issueIdx: index("user_recent_tasks_issue_idx").on(table.issueId),
    companyUserIssueUq: uniqueIndex("user_recent_tasks_company_user_issue_uq").on(
      table.companyId,
      table.userId,
      table.issueId,
    ),
  }),
);

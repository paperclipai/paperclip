import { sql } from "drizzle-orm";
import { pgTable, uuid, text, timestamp, jsonb, index, uniqueIndex, check } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { projects } from "./projects.js";
import { issues } from "./issues.js";
import { issueComments } from "./issue_comments.js";

/**
 * Linear project bridge: one Paperclip project linked by hand to one Linear
 * project. Linear is the record; the bridge keeps one task per Linear issue.
 * Unlinking sets `unlinked_at` instead of deleting the row.
 */
export const linearProjectLinks = pgTable(
  "linear_project_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    linearProjectId: text("linear_project_id").notNull(),
    linearProjectName: text("linear_project_name").notNull(),
    linearProjectUrl: text("linear_project_url"),
    linearTeamId: text("linear_team_id").notNull(),
    linearTeamKey: text("linear_team_key").notNull(),
    linkedByUserId: text("linked_by_user_id"),
    linkedAt: timestamp("linked_at", { withTimezone: true }).notNull().defaultNow(),
    unlinkedAt: timestamp("unlinked_at", { withTimezone: true }),
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    lastSyncStatus: text("last_sync_status"),
    lastSyncErrors: jsonb("last_sync_errors").$type<string[]>(),
    lastSyncSummary: jsonb("last_sync_summary").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    projectUq: uniqueIndex("linear_project_links_project_uq").on(table.projectId),
    companyIdx: index("linear_project_links_company_idx").on(table.companyId),
    statusCheck: check(
      "linear_project_links_status_check",
      sql`${table.lastSyncStatus} is null or ${table.lastSyncStatus} in ('ok', 'partial', 'error')`,
    ),
  }),
);

/** Per-task sync state: which Linear issue a task mirrors and the last values both sides agreed on. */
export const linearIssueSyncs = pgTable(
  "linear_issue_syncs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
    linearIssueId: text("linear_issue_id").notNull(),
    linearIdentifier: text("linear_identifier").notNull(),
    linearUrl: text("linear_url").notNull(),
    base: jsonb("base").$type<Record<string, unknown>>().notNull(),
    commentBaselineAt: timestamp("comment_baseline_at", { withTimezone: true }).notNull().defaultNow(),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }).notNull().defaultNow(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    issueUq: uniqueIndex("linear_issue_syncs_issue_uq").on(table.issueId),
    projectLinearIssueUq: uniqueIndex("linear_issue_syncs_project_linear_issue_uq").on(table.projectId, table.linearIssueId),
    companyIdx: index("linear_issue_syncs_company_idx").on(table.companyId),
  }),
);

/** Comments the bridge copied, both ways. A comment listed here is never copied again. */
export const linearCommentSyncs = pgTable(
  "linear_comment_syncs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
    linearIssueId: text("linear_issue_id").notNull(),
    linearCommentId: text("linear_comment_id").notNull(),
    paperclipCommentId: uuid("paperclip_comment_id").notNull().references(() => issueComments.id, { onDelete: "cascade" }),
    direction: text("direction").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    linearCommentUq: uniqueIndex("linear_comment_syncs_linear_comment_uq").on(table.linearCommentId),
    paperclipCommentUq: uniqueIndex("linear_comment_syncs_paperclip_comment_uq").on(table.paperclipCommentId),
    issueIdx: index("linear_comment_syncs_issue_idx").on(table.issueId),
    directionCheck: check(
      "linear_comment_syncs_direction_check",
      sql`${table.direction} in ('from_linear', 'to_linear')`,
    ),
  }),
);

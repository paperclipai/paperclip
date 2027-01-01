import { pgTable, uuid, timestamp, boolean, index, uniqueIndex } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { issues } from "./issues.js";
import { assets } from "./assets.js";
import { issueComments } from "./issue_comments.js";
import { heartbeatRuns } from "./heartbeat_runs.js";

export const issueAttachments = pgTable(
  "issue_attachments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
    assetId: uuid("asset_id").notNull().references(() => assets.id, { onDelete: "cascade" }),
    issueCommentId: uuid("issue_comment_id").references(() => issueComments.id, { onDelete: "set null" }),
    originatingRunId: uuid("originating_run_id").references(() => heartbeatRuns.id, {
      onDelete: "set null",
    }),
    // True only for files a person attached to the task itself (new-task files,
    // the task attachment picker, or the description editor). Comment-composer
    // uploads stay false until they are bound to their comment.
    issueLevel: boolean("issue_level").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyIssueIdx: index("issue_attachments_company_issue_idx").on(table.companyId, table.issueId),
    issueCommentIdx: index("issue_attachments_issue_comment_idx").on(table.issueCommentId),
    originatingRunIdx: index("issue_attachments_originating_run_idx").on(
      table.originatingRunId,
    ),
    assetUq: uniqueIndex("issue_attachments_asset_uq").on(table.assetId),
  }),
);

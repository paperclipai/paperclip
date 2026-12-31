import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { heartbeatRuns } from "./heartbeat_runs.js";
import { issueComments } from "./issue_comments.js";
import { issues } from "./issues.js";

export const issueCommentReactions = pgTable("issue_comment_reactions", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
  commentId: uuid("comment_id").notNull().references(() => issueComments.id, { onDelete: "cascade" }),
  emoji: text("emoji").notNull(),
  userId: text("user_id"),
  agentId: uuid("agent_id").references(() => agents.id, { onDelete: "cascade" }),
  createdByRunId: uuid("created_by_run_id").references(() => heartbeatRuns.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  userUq: uniqueIndex("issue_comment_reactions_user_uq").on(t.commentId, t.emoji, t.userId).where(sql`${t.userId} IS NOT NULL`),
  agentUq: uniqueIndex("issue_comment_reactions_agent_uq").on(t.commentId, t.emoji, t.agentId).where(sql`${t.agentId} IS NOT NULL`),
  issueIdx: index("issue_comment_reactions_issue_idx").on(t.companyId, t.issueId),
  oneActor: check("issue_comment_reactions_one_actor", sql`(${t.userId} IS NULL) <> (${t.agentId} IS NULL)`),
}));

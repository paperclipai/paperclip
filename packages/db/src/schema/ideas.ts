import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { IdeaKind, IdeaStatus } from "@paperclipai/shared";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { issues } from "./issues.js";

/**
 * Ideas: suggestions agents make for the company (work to do, agents to add,
 * workflow changes). A person turns one into a task or dismisses it.
 */
export const ideas = pgTable(
  "ideas",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    authorAgentId: uuid("author_agent_id").references(() => agents.id, { onDelete: "set null" }),
    authorUserId: text("author_user_id"),
    runId: uuid("run_id"),
    kind: text("kind").$type<IdeaKind>().notNull(),
    title: text("title").notNull(),
    why: text("why").notNull(),
    impact: text("impact"),
    score: integer("score").notNull().default(50),
    status: text("status").$type<IdeaStatus>().notNull().default("open"),
    comment: text("comment"),
    issueId: uuid("issue_id").references(() => issues.id, { onDelete: "set null" }),
    resolvedByUserId: text("resolved_by_user_id"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyStatusScoreIdx: index("ideas_company_status_score_idx").on(
      table.companyId,
      table.status,
      table.score,
      table.createdAt,
    ),
    kindCheck: check("ideas_kind_check", sql`${table.kind} in ('work', 'agent', 'workflow', 'other')`),
    statusCheck: check("ideas_status_check", sql`${table.status} in ('open', 'accepted', 'dismissed')`),
    scoreCheck: check("ideas_score_check", sql`${table.score} between 0 and 100`),
  }),
);

/** One per company: what the board tells agents to look for when they suggest ideas. */
export const ideaGuidance = pgTable("idea_guidance", {
  companyId: uuid("company_id")
    .primaryKey()
    .references(() => companies.id, { onDelete: "cascade" }),
  prompt: text("prompt").notNull(),
  updatedByUserId: text("updated_by_user_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

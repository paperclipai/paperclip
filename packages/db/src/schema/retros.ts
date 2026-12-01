import { sql } from "drizzle-orm";
import { foreignKey, index, integer, jsonb, pgTable, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type { RetroAgentStats, RetroDecision, RetroSeverity, RetroState } from "@paperclipai/shared";
import { companies } from "./companies.js";

export const retroPrompts = pgTable("retro_prompts", {
  companyId: uuid("company_id").primaryKey().references(() => companies.id, { onDelete: "cascade" }),
  prompt: text("prompt").notNull(),
});

export const retros = pgTable("retros", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  sinceAt: timestamp("since_at", { withTimezone: true }).notNull(),
  untilAt: timestamp("until_at", { withTimezone: true }).notNull(),
  status: text("status").$type<RetroState>().notNull().default("running"),
  error: text("error"),
  runCount: integer("run_count").notNull().default(0),
  issueCount: integer("issue_count").notNull().default(0),
  agents: jsonb("agents").$type<RetroAgentStats[]>().notNull().default([]),
  generationIssueId: uuid("generation_issue_id"),
  reviewerId: uuid("reviewer_id"),
  inputs: jsonb("inputs").$type<{ agentIds: string[]; eligibleSkillIds: string[] }>(),
}, (table) => ({
  scopedId: unique("retros_company_id_id_uq").on(table.companyId, table.id),
  history: index("retros_history_idx").on(table.companyId, table.untilAt.desc()),
  active: uniqueIndex("retros_active_uq").on(table.companyId).where(sql`${table.status} = 'running'`),
}));

export const retroChangeBatches = pgTable("retro_change_batches", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull(),
  retroId: uuid("retro_id").notNull(),
  title: text("title").notNull(),
  status: text("status").$type<RetroState>().notNull(),
  error: text("error"),
  issueId: uuid("issue_id"),
  diff: text("diff").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  parent: foreignKey({ name: "retro_change_batches_retro_fk", columns: [table.companyId, table.retroId], foreignColumns: [retros.companyId, retros.id] }).onDelete("cascade"),
  scopedId: unique("retro_change_batches_scope_id_uq").on(table.companyId, table.retroId, table.id),
}));

export const retroSuggestions = pgTable("retro_suggestions", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull(),
  retroId: uuid("retro_id").notNull(),
  agentId: uuid("agent_id").notNull(),
  skillId: uuid("skill_id"),
  kind: text("kind").$type<"prompt" | "skill">().notNull(),
  targetPath: text("target_path").notNull(),
  title: text("title").notNull(),
  why: text("why").notNull(),
  severity: text("severity").$type<RetroSeverity>().notNull(),
  occurrences: integer("occurrences").notNull(),
  diff: text("diff").notNull(),
  baseRef: text("base_ref").notNull(),
  baseHash: text("base_hash"),
  replacement: text("replacement").notNull(),
  decision: text("decision").$type<RetroDecision>().notNull().default("pending"),
  batchId: uuid("batch_id"),
}, (table) => ({
  parent: foreignKey({ name: "retro_suggestions_retro_fk", columns: [table.companyId, table.retroId], foreignColumns: [retros.companyId, retros.id] }).onDelete("cascade"),
  batch: foreignKey({
    name: "retro_suggestions_batch_fk",
    columns: [table.companyId, table.retroId, table.batchId],
    foreignColumns: [retroChangeBatches.companyId, retroChangeBatches.retroId, retroChangeBatches.id],
  }),
  review: index("retro_suggestions_review_idx").on(table.companyId, table.decision, table.retroId),
}));

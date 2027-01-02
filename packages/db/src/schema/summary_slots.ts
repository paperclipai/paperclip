import { index, pgTable, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { documents } from "./documents.js";
import { issues } from "./issues.js";

type LegacySummarySlotScopeKind = "project" | "workspaces_overview" | "project_workspace" | "execution_workspace";
type LegacySummarySlotKey = "header";
type LegacySummarySlotStatus = "idle" | "generating" | "failed";

export const summarySlots = pgTable(
  "summary_slots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    scopeKind: text("scope_kind").$type<LegacySummarySlotScopeKind>().notNull(),
    scopeId: uuid("scope_id"),
    slotKey: text("slot_key").$type<LegacySummarySlotKey>().notNull(),
    documentId: uuid("document_id").references(() => documents.id, { onDelete: "set null" }),
    status: text("status").$type<LegacySummarySlotStatus>().notNull().default("idle"),
    failureReason: text("failure_reason"),
    generatingIssueId: uuid("generating_issue_id").references(() => issues.id, { onDelete: "set null" }),
    lastGeneratedAt: timestamp("last_generated_at", { withTimezone: true }),
    lastGeneratedByAgentId: uuid("last_generated_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    lastModel: text("last_model"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyScopeSlotUq: unique("summary_slots_company_scope_slot_uq")
      .on(table.companyId, table.scopeKind, table.scopeId, table.slotKey)
      .nullsNotDistinct(),
    documentUq: uniqueIndex("summary_slots_document_uq").on(table.documentId),
    companyScopeIdx: index("summary_slots_company_scope_idx").on(table.companyId, table.scopeKind, table.scopeId),
    companyGeneratingIssueIdx: index("summary_slots_company_generating_issue_idx").on(
      table.companyId,
      table.generatingIssueId,
    ),
    companyUpdatedIdx: index("summary_slots_company_updated_idx").on(table.companyId, table.updatedAt),
  }),
);

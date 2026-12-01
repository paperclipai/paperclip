import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type {
  AcceptanceCheck,
  CompletionReceiptEvidence,
  CompletionReceiptReason,
  CompletionReceiptStatus,
  SubmitCompletionReceipt,
  TaskContractStatus,
} from "@paperclipai/shared";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { heartbeatRuns } from "./heartbeat_runs.js";
import { issues } from "./issues.js";

/**
 * One contract per task: the accountable owner, what done means, how the
 * server checks it, the deadline and the retry allowance. `revision` goes up
 * on every change so a receipt for an older revision no longer counts.
 */
export const issueTaskContracts = pgTable(
  "issue_task_contracts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
    ownerAgentId: uuid("owner_agent_id").references(() => agents.id, { onDelete: "set null" }),
    ownerUserId: text("owner_user_id"),
    definitionOfDone: text("definition_of_done").notNull(),
    acceptanceCheck: jsonb("acceptance_check").$type<AcceptanceCheck>().notNull(),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }).notNull(),
    retryAllowance: integer("retry_allowance").notNull().default(2),
    retriesUsed: integer("retries_used").notNull().default(0),
    revision: integer("revision").notNull().default(1),
    status: text("status").$type<TaskContractStatus>().notNull().default("open"),
    lastDeadlineActionAt: timestamp("last_deadline_action_at", { withTimezone: true }),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyIssueUq: uniqueIndex("issue_task_contracts_company_issue_uq").on(table.companyId, table.issueId),
    openDeadlineIdx: index("issue_task_contracts_open_deadline_idx")
      .on(table.deadlineAt)
      .where(sql`${table.status} in ('open', 'overdue')`),
    statusCheck: check(
      "issue_task_contracts_status_check",
      sql`${table.status} in ('open', 'satisfied', 'overdue', 'exhausted')`,
    ),
    retryCheck: check(
      "issue_task_contracts_retry_check",
      sql`${table.retryAllowance} between 0 and 10 and ${table.retriesUsed} >= 0`,
    ),
  }),
);

/**
 * Proof submitted against a contract revision, with what the server observed
 * when it checked it. Receipts are append-only; a reviewer decision fills the
 * review columns of a `pending_review` receipt once.
 */
export const issueCompletionReceipts = pgTable(
  "issue_completion_receipts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
    contractId: uuid("contract_id").notNull().references(() => issueTaskContracts.id, { onDelete: "cascade" }),
    contractRevision: integer("contract_revision").notNull(),
    status: text("status").$type<CompletionReceiptStatus>().notNull(),
    reasons: jsonb("reasons").$type<CompletionReceiptReason[]>().notNull().default(sql`'[]'::jsonb`),
    submission: jsonb("submission").$type<SubmitCompletionReceipt>().notNull(),
    evidence: jsonb("evidence").$type<CompletionReceiptEvidence>().notNull(),
    submittedByAgentId: uuid("submitted_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    submittedByUserId: text("submitted_by_user_id"),
    submittedByRunId: uuid("submitted_by_run_id").references(() => heartbeatRuns.id, { onDelete: "set null" }),
    reviewedByAgentId: uuid("reviewed_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    reviewedByUserId: text("reviewed_by_user_id"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    issueCreatedIdx: index("issue_completion_receipts_issue_created_idx").on(
      table.companyId,
      table.issueId,
      table.createdAt,
    ),
    contractIdx: index("issue_completion_receipts_contract_idx").on(table.contractId, table.contractRevision),
    statusCheck: check(
      "issue_completion_receipts_status_check",
      sql`${table.status} in ('verified', 'rejected', 'pending_review')`,
    ),
  }),
);

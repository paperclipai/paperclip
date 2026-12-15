import type {
  IssueThreadInteractionCanonicalResolverPolicy,
  IssueThreadInteractionEffectiveResolverPolicySource,
  IssueThreadInteractionPayload,
  IssueThreadInteractionResolverPolicyProvenance,
  IssueThreadInteractionResult,
} from "@paperclipai/shared";
import { sql, type SQL } from "drizzle-orm";
import { boolean, pgTable, uuid, text, timestamp, jsonb, index, uniqueIndex } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { heartbeatRuns } from "./heartbeat_runs.js";
import { issueComments } from "./issue_comments.js";
import { issues } from "./issues.js";
import { inSupportSessionScope } from "../support-session-scope.js";

export const issueThreadInteractions = pgTable(
  "issue_thread_interactions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    status: text("status").notNull().default("pending"),
    continuationPolicy: text("continuation_policy").notNull().default("wake_assignee"),
    requestedResolverPolicy: text("requested_resolver_policy")
      .$type<IssueThreadInteractionCanonicalResolverPolicy>()
      .notNull()
      .default("anyone"),
    effectiveResolverPolicy: text("effective_resolver_policy")
      .$type<IssueThreadInteractionCanonicalResolverPolicy>()
      .notNull()
      .default("anyone"),
    resolverPolicyProvenance: text("resolver_policy_provenance")
      .$type<IssueThreadInteractionResolverPolicyProvenance>()
      .notNull()
      .default("inherited"),
    effectiveResolverPolicySource: text("effective_resolver_policy_source")
      .$type<IssueThreadInteractionEffectiveResolverPolicySource>()
      .notNull()
      .default("requested"),
    idempotencyKey: text("idempotency_key"),
    originCommentIds: jsonb("origin_comment_ids").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    sourceCommentId: uuid("source_comment_id").references(() => issueComments.id, { onDelete: "set null" }),
    sourceIdentityContextId: uuid("source_identity_context_id"),
    sourceRunId: uuid("source_run_id").references(() => heartbeatRuns.id, { onDelete: "set null" }),
    title: text("title"),
    summary: text("summary"),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id),
    addresseeAgentId: uuid("addressee_agent_id").references(() => agents.id, { onDelete: "set null" }),
    addresseeUserId: text("addressee_user_id"),
    createdByUserId: text("created_by_user_id"),
    resolvedByAgentId: uuid("resolved_by_agent_id").references(() => agents.id),
    resolvedByRunId: uuid("resolved_by_run_id").references(() => heartbeatRuns.id, { onDelete: "set null" }),
    resolvedByUserId: text("resolved_by_user_id"),
    /**
     * Answered from a Paperclip support session. Every answer path updates a
     * pending row, so the flag follows the update that answers it and stays
     * fixed afterwards, whoever delivers the answer.
     */
    supportSession: boolean("support_session").notNull().default(false).$defaultFn(inSupportSessionScope)
      .$onUpdateFn((): SQL => sql`case when ${issueThreadInteractions.status} = 'pending' then ${inSupportSessionScope()}::boolean else ${issueThreadInteractions.supportSession} end`),
    payload: jsonb("payload").$type<IssueThreadInteractionPayload>().notNull(),
    result: jsonb("result").$type<IssueThreadInteractionResult>(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
    dismissedByUserId: text("dismissed_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    issueIdx: index("issue_thread_interactions_issue_idx").on(table.issueId),
    companyIssueCreatedAtIdx: index("issue_thread_interactions_company_issue_created_at_idx").on(
      table.companyId,
      table.issueId,
      table.createdAt,
    ),
    companyIssueStatusIdx: index("issue_thread_interactions_company_issue_status_idx").on(
      table.companyId,
      table.issueId,
      table.status,
    ),
    companyIssueIdempotencyUq: uniqueIndex("issue_thread_interactions_company_issue_idempotency_uq")
      .on(table.companyId, table.issueId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL`),
    sourceCommentIdx: index("issue_thread_interactions_source_comment_idx").on(table.sourceCommentId),
    addresseeAgentIdx: index("issue_thread_interactions_addressee_agent_idx").on(table.addresseeAgentId),
    addresseeUserIdx: index("issue_thread_interactions_addressee_user_idx").on(table.addresseeUserId),
    companyResolvedAtIdx: index("issue_thread_interactions_company_resolved_at_idx")
      .on(
        table.companyId,
        sql`date_trunc('milliseconds', ${table.resolvedAt}, 'UTC') desc`,
        sql`${table.id} desc`,
      )
      .where(sql`${table.status} <> 'pending' AND ${table.resolvedAt} IS NOT NULL`)
      .concurrently(),
  }),
);

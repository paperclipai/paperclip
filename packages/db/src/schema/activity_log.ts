import { sql } from "drizzle-orm";
import { pgTable, uuid, text, timestamp, jsonb, index } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { agents } from "./agents.js";
import { heartbeatRuns } from "./heartbeat_runs.js";

export const activityLog = pgTable(
  "activity_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    actorType: text("actor_type").notNull().default("system"),
    actorId: text("actor_id").notNull(),
    action: text("action").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    agentId: uuid("agent_id").references(() => agents.id),
    runId: uuid("run_id").references(() => heartbeatRuns.id),
    responsibleUserId: text("responsible_user_id"),
    details: jsonb("details").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyCreatedIdx: index("activity_log_company_created_idx").on(table.companyId, table.createdAt),
    companyAgentCreatedIdx: index("activity_log_company_agent_created_idx").on(
      table.companyId,
      table.agentId,
      table.createdAt,
    ),
    companyResponsibleUserCreatedIdx: index("activity_log_company_responsible_user_created_idx").on(
      table.companyId,
      table.responsibleUserId,
      table.createdAt,
    ),
    runIdIdx: index("activity_log_run_id_idx").on(table.runId),
    entityIdx: index("activity_log_entity_type_id_idx").on(table.entityType, table.entityId),
    companyEntityCreatedIdx: index("activity_log_company_entity_created_idx").on(
      table.companyId,
      table.entityType,
      table.entityId,
      table.createdAt,
    ),
    companyUserIssueActorIdx: index("activity_log_company_user_issue_actor_idx")
      .on(table.companyId, table.actorId, table.entityId)
      .where(sql`${table.actorType} = 'user' AND ${table.entityType} = 'issue'`),
    // Receipts for the person a card was for (PAP-749 plan §6): the For you
    // feed reads the last 7 days of entries that name `handledForUserId`.
    companyHandledForCreatedIdx: index("activity_log_company_handled_for_created_idx")
      .on(table.companyId, sql`(${table.details} ->> 'handledForUserId')`, table.createdAt)
      .where(sql`(${table.details} ->> 'handledForUserId') IS NOT NULL`),
    companyIssueBriefIdx: index("activity_log_company_issue_brief_idx")
      .on(table.companyId, table.entityId, table.createdAt.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`${table.entityType} = 'issue' AND ${table.action} = 'issue.updated' AND (${table.details}->'_previous') ? 'description'`)
      .concurrently(),
    companyIssueHandoffIdx: index("activity_log_company_issue_handoff_idx")
      .on(table.companyId, table.entityId, table.createdAt.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`${table.entityType} = 'issue' AND ${table.action} IN ('issue.successful_run_handoff_required', 'issue.successful_run_handoff_resolved', 'issue.successful_run_handoff_escalated')`)
      .concurrently(),
    companyUserParticipationIdx: index("activity_log_company_user_participation_idx")
      .on(table.companyId, table.actorId, table.entityId)
      .where(sql`${table.actorType} = 'user' AND ${table.entityType} = 'issue' AND ${table.action} NOT IN ('issue.read_marked', 'issue.read_unmarked', 'issue.inbox_archived', 'issue.inbox_unarchived')`)
      .concurrently(),
    companyUserMineParticipationIdx: index("activity_log_company_user_mine_participation_idx")
      .on(table.companyId, table.actorId, table.entityId, table.action)
      .where(
        sql`${table.actorType} = 'user' AND ${table.entityType} = 'issue' AND ${table.action} NOT IN ('issue.read_marked', 'issue.read_unmarked', 'issue.inbox_archived', 'issue.inbox_unarchived', 'issue.execution_recovery_settled', 'issue.comment_added', 'issue.created', 'issue.retry_requested', 'issue.document_created', 'issue.workspace_recovery_requested', 'issue.tree_control_previewed') AND NOT (${table.action} = 'issue.recovery_action_resolved' AND COALESCE(${table.details}->>'source', '') = 'source_revalidation' AND COALESCE(${table.details}->>'trigger', '') = 'read_projection') AND COALESCE(${table.details}->>'source', '') <> 'needs_you_responsibility_repair' AND NOT (${table.action} = 'issue.inbox_touched' AND COALESCE(${table.details}->>'source', '') = 'manual_routine_run')`,
      )
      .concurrently(),
    companyIssueStatusReactivationIdx: index("activity_log_company_issue_status_reactivation_idx")
      .on(table.companyId, table.entityId, table.createdAt, sql`(${table.details}->>'status')`)
      .where(
        sql`${table.entityType} = 'issue' AND ${table.action} = 'issue.updated' AND (${table.details}->>'status') IN ('in_review', 'blocked', 'done') AND (${table.details}->'_previous'->>'status') IS DISTINCT FROM (${table.details}->>'status')`,
      )
      .concurrently(),
    companyIssueCreatedIdx: index("activity_log_company_issue_created_idx")
      .on(table.companyId, table.createdAt.desc().nullsFirst())
      .where(sql`${table.entityType} = 'issue' AND ${table.action} NOT IN ('issue.read_marked', 'issue.read_unmarked', 'issue.inbox_archived', 'issue.inbox_unarchived')`)
      .concurrently(),
    companyAgentIssueIdx: index("activity_log_company_agent_issue_idx")
      .on(table.companyId, table.agentId, table.entityId)
      .where(sql`${table.entityType} = 'issue' AND ${table.agentId} IS NOT NULL`)
      .concurrently(),
    companyAgentFilesUpdatedIdx: index("activity_log_company_agent_files_updated_idx")
      .on(table.companyId, table.entityId, table.createdAt.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(
        sql`${table.entityType} = 'agent' AND ${table.action} IN ('agent.files_updated', 'agent.instructions_file_updated')`,
      )
      .concurrently(),
    companyAttentionTransferredIdx: index("activity_log_company_attention_transferred_idx")
      .on(table.companyId, table.entityId, table.createdAt.desc().nullsFirst())
      .where(sql`${table.entityType} = 'issue' AND ${table.action} = 'attention.transferred'`)
      .concurrently(),
    companySourceIssueCreatedIdx: index("activity_log_company_source_issue_created_idx")
      .on(
        table.companyId,
        sql`(${table.details} ->> 'sourceIssueId')`,
        table.createdAt.desc().nullsFirst(),
        table.id.desc().nullsFirst(),
      )
      .where(sql`(${table.details} ->> 'sourceIssueId') IS NOT NULL`)
      .concurrently(),
    companyActionIdempotencyKeyIdx: index("activity_log_company_action_idempotency_key_idx")
      .on(
        table.companyId,
        table.action,
        sql`(${table.details} ->> 'idempotencyKey')`,
      )
      .where(sql`(${table.details} ->> 'idempotencyKey') IS NOT NULL`)
      .concurrently(),
  }),
);

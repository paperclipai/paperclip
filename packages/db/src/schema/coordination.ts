import type {
  ApprovedRequirementSnapshot,
  CoordinationPredicate,
  CoordinationWatchKind,
  IssueRequirementLinkRole,
  RequirementKind,
  RequirementOutcome,
  RequirementReviewConfig,
  RequirementScope,
  RequirementStrength,
  ResponsibilityPermissionPrincipalType,
  RoutineEventTriggerKind,
} from "@paperclipai/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { approvals } from "./approvals.js";
import { companies } from "./companies.js";
import { issues } from "./issues.js";
import { recordDatabases, records } from "./records.js";
import { responsibilities } from "./responsibilities.js";
import { routines } from "./routines.js";

export type StoredRecordReviewPhase =
  | "not_requested"
  | "pending_review"
  | "changes_requested"
  | "approved";

export const requirements = pgTable(
  "requirements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    scope: text("scope").$type<RequirementScope>().notNull().default("reusable"),
    ownerResponsibilityId: uuid("owner_responsibility_id").references(() => responsibilities.id, {
      onDelete: "set null",
    }),
    ownerDatabaseId: uuid("owner_database_id").references(() => recordDatabases.id, {
      onDelete: "set null",
    }),
    localRecordId: uuid("local_record_id").references(() => records.id, {
      onDelete: "cascade",
    }),
    key: text("key").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    kind: text("kind").$type<RequirementKind>().notNull(),
    strength: text("strength").$type<RequirementStrength>().notNull().default("required"),
    blocksWhenCel: text("blocks_when_cel"),
    predicate: jsonb("predicate").$type<CoordinationPredicate | null>().default(null),
    reviewConfig: jsonb("review_config").$type<RequirementReviewConfig | null>().default(null),
    createdByUserId: text("created_by_user_id"),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    scopeCheck: check(
      "requirements_scope_check",
      sql`${table.scope} in ('reusable', 'record_local')`,
    ),
    kindCheck: check(
      "requirements_kind_check",
      sql`${table.kind} in ('existence', 'state', 'quantity', 'quality', 'temporal')`,
    ),
    strengthCheck: check(
      "requirements_strength_check",
      sql`${table.strength} in ('required', 'expected', 'optional')`,
    ),
    reusableKeyActiveUq: uniqueIndex("requirements_company_reusable_key_active_uq")
      .on(table.companyId, table.key)
      .where(sql`${table.scope} = 'reusable' AND ${table.archivedAt} IS NULL`),
    localKeyActiveUq: uniqueIndex("requirements_local_record_key_active_uq")
      .on(table.localRecordId, table.key)
      .where(sql`${table.scope} = 'record_local' AND ${table.archivedAt} IS NULL`),
    companyScopeIdx: index("requirements_company_scope_idx").on(
      table.companyId,
      table.scope,
      table.archivedAt,
    ),
    responsibilityIdx: index("requirements_company_responsibility_idx").on(
      table.companyId,
      table.ownerResponsibilityId,
    ),
    databaseIdx: index("requirements_company_database_idx").on(
      table.companyId,
      table.ownerDatabaseId,
    ),
  }),
);

export const databaseRequirementRules = pgTable(
  "database_requirement_rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    databaseId: uuid("database_id")
      .notNull()
      .references(() => recordDatabases.id, { onDelete: "cascade" }),
    responsibilityId: uuid("responsibility_id").references(() => responsibilities.id, {
      onDelete: "set null",
    }),
    requirementId: uuid("requirement_id")
      .notNull()
      .references(() => requirements.id, { onDelete: "cascade" }),
    appliesWhenCel: text("applies_when_cel").notNull().default("true"),
    position: integer("position").notNull().default(0),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    databaseRequirementUq: uniqueIndex("database_requirement_rules_database_requirement_uq").on(
      table.databaseId,
      table.requirementId,
    ),
    databaseEnabledPosIdx: index("database_requirement_rules_database_enabled_pos_idx").on(
      table.companyId,
      table.databaseId,
      table.enabled,
      table.position,
    ),
  }),
);

export const recordRequirements = pgTable(
  "record_requirements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    recordId: uuid("record_id")
      .notNull()
      .references(() => records.id, { onDelete: "cascade" }),
    requirementId: uuid("requirement_id")
      .notNull()
      .references(() => requirements.id, { onDelete: "cascade" }),
    sourceRuleId: uuid("source_rule_id").references(() => databaseRequirementRules.id, {
      onDelete: "set null",
    }),
    position: integer("position").notNull().default(0),
    scopeFinalized: boolean("scope_finalized").notNull().default(true),
    overrideOutcome: text("override_outcome").$type<"waived" | "not_applicable" | null>(),
    resolutionReason: text("resolution_reason"),
    resolvedByUserId: text("resolved_by_user_id"),
    resolvedByAgentId: uuid("resolved_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    reviewPhase: text("review_phase").$type<StoredRecordReviewPhase | null>(),
    reviewRequestedAt: timestamp("review_requested_at", { withTimezone: true }),
    reviewRequestedByUserId: text("review_requested_by_user_id"),
    reviewRequestedByAgentId: uuid("review_requested_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    approvedSnapshot: jsonb("approved_snapshot")
      .$type<ApprovedRequirementSnapshot | null>()
      .default(null),
    approvalId: uuid("approval_id").references(() => approvals.id, {
      onDelete: "set null",
    }),
    lastReviewNote: text("last_review_note"),
    lastReviewedByUserId: text("last_reviewed_by_user_id"),
    lastReviewedByAgentId: uuid("last_reviewed_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    lastReviewedAt: timestamp("last_reviewed_at", { withTimezone: true }),
    cachedOutcome: text("cached_outcome")
      .$type<RequirementOutcome>()
      .notNull()
      .default("unmet"),
    cachedReason: text("cached_reason"),
    cachedProgressLabel: text("cached_progress_label"),
    cachedIsStaleReview: boolean("cached_is_stale_review").notNull().default(false),
    nextEvalAt: timestamp("next_eval_at", { withTimezone: true }),
    lastEvaluatedAt: timestamp("last_evaluated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    overrideCheck: check(
      "record_requirements_override_check",
      sql`${table.overrideOutcome} is null or ${table.overrideOutcome} in ('waived', 'not_applicable')`,
    ),
    reviewPhaseCheck: check(
      "record_requirements_review_phase_check",
      sql`${table.reviewPhase} is null or ${table.reviewPhase} in ('not_requested', 'pending_review', 'changes_requested', 'approved')`,
    ),
    cachedOutcomeCheck: check(
      "record_requirements_cached_outcome_check",
      sql`${table.cachedOutcome} in ('unmet', 'met', 'waived', 'not_applicable')`,
    ),
    recordRequirementUq: uniqueIndex("record_requirements_record_requirement_uq").on(
      table.recordId,
      table.requirementId,
    ),
    recordPositionIdx: index("record_requirements_record_position_idx").on(
      table.companyId,
      table.recordId,
      table.position,
    ),
    requirementOutcomeIdx: index("record_requirements_requirement_outcome_idx").on(
      table.companyId,
      table.requirementId,
      table.cachedOutcome,
    ),
    pendingReviewsIdx: index("record_requirements_pending_reviews_idx")
      .on(table.companyId, table.reviewPhase)
      .where(sql`${table.reviewPhase} = 'pending_review'`),
    approvalIdx: index("record_requirements_approval_idx")
      .on(table.approvalId)
      .where(sql`${table.approvalId} IS NOT NULL`),
    nextEvalIdx: index("record_requirements_next_eval_idx")
      .on(table.nextEvalAt)
      .where(sql`${table.nextEvalAt} IS NOT NULL`),
  }),
);

export const coordinationDependencyEdges = pgTable(
  "coordination_dependency_edges",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    dependentRecordRequirementId: uuid("dependent_record_requirement_id")
      .notNull()
      .references(() => recordRequirements.id, { onDelete: "cascade" }),
    watchKind: text("watch_kind").$type<CoordinationWatchKind>().notNull(),
    watchRecordId: uuid("watch_record_id").references(() => records.id, {
      onDelete: "cascade",
    }),
    watchRelationColumnKey: text("watch_relation_column_key"),
    watchDatabaseId: uuid("watch_database_id").references(() => recordDatabases.id, {
      onDelete: "cascade",
    }),
    watchIssueId: uuid("watch_issue_id").references(() => issues.id, {
      onDelete: "cascade",
    }),
    watchRecordRequirementId: uuid("watch_record_requirement_id").references(
      (): AnyPgColumn => recordRequirements.id,
      { onDelete: "cascade" },
    ),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    watchKindCheck: check(
      "coordination_dependency_edges_watch_kind_check",
      sql`${table.watchKind} in ('record', 'relation', 'database', 'issue', 'record_requirement')`,
    ),
    dependentIdx: index("coordination_dependency_edges_dependent_idx").on(
      table.dependentRecordRequirementId,
    ),
    watchRecordIdx: index("coordination_dependency_edges_watch_record_idx")
      .on(table.companyId, table.watchRecordId)
      .where(sql`${table.watchRecordId} IS NOT NULL`),
    watchDatabaseIdx: index("coordination_dependency_edges_watch_database_idx")
      .on(table.companyId, table.watchDatabaseId)
      .where(sql`${table.watchDatabaseId} IS NOT NULL`),
    watchIssueIdx: index("coordination_dependency_edges_watch_issue_idx")
      .on(table.companyId, table.watchIssueId)
      .where(sql`${table.watchIssueId} IS NOT NULL`),
    watchReqIdx: index("coordination_dependency_edges_watch_req_idx")
      .on(table.companyId, table.watchRecordRequirementId)
      .where(sql`${table.watchRecordRequirementId} IS NOT NULL`),
  }),
);

export const issueRequirementLinks = pgTable(
  "issue_requirement_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    recordRequirementId: uuid("record_requirement_id")
      .notNull()
      .references(() => recordRequirements.id, { onDelete: "cascade" }),
    role: text("role").$type<IssueRequirementLinkRole>().notNull(),
    createdByUserId: text("created_by_user_id"),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    roleCheck: check(
      "issue_requirement_links_role_check",
      sql`${table.role} in ('blocked_by', 'fulfills')`,
    ),
    issueReqRoleUq: uniqueIndex("issue_requirement_links_issue_req_role_uq").on(
      table.issueId,
      table.recordRequirementId,
      table.role,
    ),
    issueRoleIdx: index("issue_requirement_links_issue_role_idx").on(
      table.companyId,
      table.issueId,
      table.role,
    ),
    reqRoleIdx: index("issue_requirement_links_req_role_idx").on(
      table.companyId,
      table.recordRequirementId,
      table.role,
    ),
  }),
);

export const responsibilityDatabaseLinks = pgTable(
  "responsibility_database_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    responsibilityId: uuid("responsibility_id")
      .notNull()
      .references(() => responsibilities.id, { onDelete: "cascade" }),
    databaseId: uuid("database_id")
      .notNull()
      .references(() => recordDatabases.id, { onDelete: "cascade" }),
    position: integer("position").notNull().default(0),
    createdByUserId: text("created_by_user_id"),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    responsibilityDatabaseUq: uniqueIndex(
      "responsibility_database_links_responsibility_database_uq",
    ).on(table.responsibilityId, table.databaseId),
    companyResponsibilityIdx: index("responsibility_database_links_responsibility_idx").on(
      table.companyId,
      table.responsibilityId,
      table.position,
    ),
    companyDatabaseIdx: index("responsibility_database_links_database_idx").on(
      table.companyId,
      table.databaseId,
    ),
  }),
);

export const responsibilityPermissions = pgTable(
  "responsibility_permissions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    responsibilityId: uuid("responsibility_id")
      .notNull()
      .references(() => responsibilities.id, { onDelete: "cascade" }),
    principalType: text("principal_type")
      .$type<ResponsibilityPermissionPrincipalType>()
      .notNull(),
    principalId: text("principal_id").notNull(),
    canRead: boolean("can_read").notNull().default(true),
    canEdit: boolean("can_edit").notNull().default(false),
    canManage: boolean("can_manage").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    principalTypeCheck: check(
      "responsibility_permissions_principal_type_check",
      sql`${table.principalType} in ('user', 'agent', 'member_role', 'team')`,
    ),
    responsibilityPrincipalUq: uniqueIndex("responsibility_permissions_principal_uq").on(
      table.responsibilityId,
      table.principalType,
      table.principalId,
    ),
    companyPrincipalIdx: index("responsibility_permissions_company_principal_idx").on(
      table.companyId,
      table.principalType,
      table.principalId,
    ),
  }),
);

export const routineEventTriggers = pgTable(
  "routine_event_triggers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    routineId: uuid("routine_id")
      .notNull()
      .references(() => routines.id, { onDelete: "cascade" }),
    kind: text("kind").$type<RoutineEventTriggerKind>().notNull(),
    label: text("label"),
    enabled: boolean("enabled").notNull().default(true),
    watchDatabaseId: uuid("watch_database_id")
      .notNull()
      .references(() => recordDatabases.id, { onDelete: "cascade" }),
    watchRequirementId: uuid("watch_requirement_id").references(() => requirements.id, {
      onDelete: "set null",
    }),
    eventTypes: jsonb("event_types").$type<string[]>().notNull().default([]),
    enteredCel: text("entered_cel"),
    filterCel: text("filter_cel"),
    batchWindowSeconds: integer("batch_window_seconds").notNull().default(15),
    maxBatchSize: integer("max_batch_size").notNull().default(50),
    nextFlushAt: timestamp("next_flush_at", { withTimezone: true }),
    lastFiredAt: timestamp("last_fired_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    kindCheck: check(
      "routine_event_triggers_kind_check",
      sql`${table.kind} in ('record_event', 'review_event')`,
    ),
    watchDatabaseEnabledIdx: index("routine_event_triggers_watch_database_enabled_idx").on(
      table.companyId,
      table.watchDatabaseId,
      table.enabled,
    ),
    routineIdx: index("routine_event_triggers_routine_idx").on(table.companyId, table.routineId),
    nextFlushIdx: index("routine_event_triggers_next_flush_idx")
      .on(table.nextFlushAt)
      .where(sql`${table.nextFlushAt} IS NOT NULL`),
  }),
);

export const routineTriggerEventBuffer = pgTable(
  "routine_trigger_event_buffer",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    triggerId: uuid("trigger_id")
      .notNull()
      .references(() => routineEventTriggers.id, { onDelete: "cascade" }),
    recordId: uuid("record_id")
      .notNull()
      .references(() => records.id, { onDelete: "cascade" }),
    eventType: text("event_type").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    bufferedAt: timestamp("buffered_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    triggerRecordUq: uniqueIndex("routine_trigger_event_buffer_trigger_record_uq").on(
      table.triggerId,
      table.recordId,
    ),
    triggerBufferedIdx: index("routine_trigger_event_buffer_trigger_buffered_idx").on(
      table.triggerId,
      table.bufferedAt,
    ),
  }),
);

export type RequirementRow = typeof requirements.$inferSelect;
export type NewRequirementRow = typeof requirements.$inferInsert;
export type DatabaseRequirementRuleRow = typeof databaseRequirementRules.$inferSelect;
export type NewDatabaseRequirementRuleRow = typeof databaseRequirementRules.$inferInsert;
export type RecordRequirementRow = typeof recordRequirements.$inferSelect;
export type NewRecordRequirementRow = typeof recordRequirements.$inferInsert;
export type CoordinationDependencyEdgeRow = typeof coordinationDependencyEdges.$inferSelect;
export type NewCoordinationDependencyEdgeRow = typeof coordinationDependencyEdges.$inferInsert;
export type IssueRequirementLinkRow = typeof issueRequirementLinks.$inferSelect;
export type NewIssueRequirementLinkRow = typeof issueRequirementLinks.$inferInsert;
export type ResponsibilityDatabaseLinkRow = typeof responsibilityDatabaseLinks.$inferSelect;
export type NewResponsibilityDatabaseLinkRow = typeof responsibilityDatabaseLinks.$inferInsert;
export type ResponsibilityPermissionRow = typeof responsibilityPermissions.$inferSelect;
export type NewResponsibilityPermissionRow = typeof responsibilityPermissions.$inferInsert;
export type RoutineEventTriggerRow = typeof routineEventTriggers.$inferSelect;
export type NewRoutineEventTriggerRow = typeof routineEventTriggers.$inferInsert;
export type RoutineTriggerEventBufferRow = typeof routineTriggerEventBuffer.$inferSelect;
export type NewRoutineTriggerEventBufferRow = typeof routineTriggerEventBuffer.$inferInsert;

import type {
  RecordAttachmentMetadata,
  RecordChangeActorType,
  RecordChangeEntryDiff,
  RecordChangeEventKind,
  RecordColumnConfig,
  RecordColumnKind,
  RecordDatabaseAccessMode,
  RecordFilterClause,
  RecordIssueLinkRelationship,
  RecordPermissionPrincipalType,
  RecordSortClause,
  RecordViewLayout,
  SourceTrustMetadata,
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
import { assets } from "./assets.js";
import { companies } from "./companies.js";
import { documentRevisions } from "./document_revisions.js";
import { documents } from "./documents.js";
import { heartbeatRuns } from "./heartbeat_runs.js";
import { issues } from "./issues.js";
import { teams } from "./teams.js";

export const recordDatabases = pgTable(
  "record_databases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    name: text("name").notNull(),
    singularName: text("singular_name"),
    description: text("description"),
    icon: text("icon"),
    instructions: text("instructions"),
    useTitleInNaturalKey: boolean("use_title_in_natural_key").notNull().default(false),
    naturalKeyColumnIds: jsonb("natural_key_column_ids")
      .$type<string[]>()
      .notNull()
      .default([]),
    accessMode: text("access_mode")
      .$type<RecordDatabaseAccessMode>()
      .notNull()
      .default("company_open"),
    ownerTeamId: uuid("owner_team_id").references(() => teams.id, {
      onDelete: "set null",
    }),
    schemaVersion: integer("schema_version").notNull().default(1),
    createdByUserId: text("created_by_user_id"),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    accessModeCheck: check(
      "record_databases_access_mode_check",
      sql`${table.accessMode} in ('company_open', 'restricted')`,
    ),
    pathCheck: check(
      "record_databases_path_check",
      sql`${table.path} ~ '^[a-z0-9][a-z0-9_-]*(/[a-z0-9][a-z0-9_-]*)*$'`,
    ),
    companyPathActiveUq: uniqueIndex("record_databases_company_path_active_uq")
      .on(table.companyId, table.path)
      .where(sql`${table.archivedAt} IS NULL`),
    companyUpdatedIdx: index("record_databases_company_updated_idx").on(
      table.companyId,
      table.updatedAt,
    ),
    companyOwnerTeamIdx: index("record_databases_company_owner_team_idx")
      .on(table.companyId, table.ownerTeamId)
      .concurrently(),
  }),
);

export const recordColumns = pgTable(
  "record_columns",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    databaseId: uuid("database_id")
      .notNull()
      .references(() => recordDatabases.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    kind: text("kind").$type<RecordColumnKind>().notNull(),
    config: jsonb("config").$type<RecordColumnConfig>().notNull().default({}),
    required: boolean("required").notNull().default(false),
    position: integer("position").notNull().default(0),
    relationTargetDatabaseId: uuid("relation_target_database_id").references(
      () => recordDatabases.id,
      { onDelete: "cascade" },
    ),
    pairedColumnId: uuid("paired_column_id").references(
      (): AnyPgColumn => recordColumns.id,
      { onDelete: "set null" },
    ),
    isCanonicalEdgeOwner: boolean("is_canonical_edge_owner").notNull().default(false),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    databaseKeyActiveUq: uniqueIndex("record_columns_database_key_active_uq")
      .on(table.databaseId, table.key)
      .where(sql`${table.archivedAt} IS NULL`),
    databasePositionIdx: index("record_columns_database_position_idx").on(
      table.databaseId,
      table.position,
    ),
    companyDatabaseIdx: index("record_columns_company_database_idx").on(
      table.companyId,
      table.databaseId,
    ),
    relationTargetIdx: index("record_columns_relation_target_idx").on(
      table.relationTargetDatabaseId,
    ),
  }),
);

export const records = pgTable(
  "records",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    databaseId: uuid("database_id")
      .notNull()
      .references(() => recordDatabases.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    values: jsonb("values").$type<Record<string, unknown>>().notNull().default({}),
    recordKey: text("record_key"),
    naturalKeyHash: text("natural_key_hash"),
    documentId: uuid("document_id").references(() => documents.id, {
      onDelete: "set null",
    }),
    externalProvider: text("external_provider"),
    externalObjectType: text("external_object_type"),
    externalId: text("external_id"),
    externalUrl: text("external_url"),
    externalSyncedAt: timestamp("external_synced_at", { withTimezone: true }),
    generation: integer("generation").notNull().default(1),
    position: integer("position").notNull().default(0),
    createdByUserId: text("created_by_user_id"),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    updatedByUserId: text("updated_by_user_id"),
    updatedByAgentId: uuid("updated_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    sourceTrust: jsonb("source_trust").$type<SourceTrustMetadata | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    titleSearchIdx: index("records_title_search_idx").using(
      "gin",
      table.title.op("gin_trgm_ops"),
    ),
    databaseRecordKeyActiveUq: uniqueIndex("records_database_record_key_active_uq")
      .on(table.databaseId, table.recordKey)
      .where(sql`${table.archivedAt} IS NULL AND ${table.recordKey} IS NOT NULL`),
    databaseNaturalKeyHashActiveUq: uniqueIndex(
      "records_database_natural_key_hash_active_uq",
    )
      .on(table.databaseId, table.naturalKeyHash)
      .where(sql`${table.archivedAt} IS NULL AND ${table.naturalKeyHash} IS NOT NULL`),
    databaseExternalRefActiveUq: uniqueIndex("records_database_external_ref_active_uq")
      .on(
        table.databaseId,
        table.externalProvider,
        table.externalObjectType,
        table.externalId,
      )
      .where(
        sql`${table.archivedAt} IS NULL AND ${table.externalProvider} IS NOT NULL AND ${table.externalObjectType} IS NOT NULL AND ${table.externalId} IS NOT NULL`,
      ),
    documentIdUq: uniqueIndex("records_document_id_uq").on(table.documentId),
    companyDatabaseUpdatedIdx: index("records_company_database_updated_idx").on(
      table.companyId,
      table.databaseId,
      table.updatedAt,
    ),
    databasePositionIdx: index("records_database_position_idx").on(
      table.databaseId,
      table.position,
      table.id,
    ),
    companyDatabaseActiveOrderIdx: index("records_company_database_active_order_idx")
      .on(
        table.companyId,
        table.databaseId,
        table.position,
        table.createdAt,
        table.id,
      )
      .where(sql`${table.archivedAt} IS NULL`)
      .concurrently(),
  }),
);

export const recordRelations = pgTable(
  "record_relations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    canonicalColumnId: uuid("canonical_column_id")
      .notNull()
      .references(() => recordColumns.id, { onDelete: "cascade" }),
    fromRecordId: uuid("from_record_id")
      .notNull()
      .references(() => records.id, { onDelete: "cascade" }),
    toRecordId: uuid("to_record_id")
      .notNull()
      .references(() => records.id, { onDelete: "cascade" }),
    fromPosition: integer("from_position").notNull().default(0),
    toPosition: integer("to_position").notNull().default(0),
    createdByUserId: text("created_by_user_id"),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    canonicalEdgeUq: uniqueIndex("record_relations_canonical_edge_uq").on(
      table.canonicalColumnId,
      table.fromRecordId,
      table.toRecordId,
    ),
    forwardLookupIdx: index("record_relations_forward_lookup_idx").on(
      table.companyId,
      table.canonicalColumnId,
      table.fromRecordId,
      table.fromPosition,
    ),
    reverseLookupIdx: index("record_relations_reverse_lookup_idx").on(
      table.companyId,
      table.canonicalColumnId,
      table.toRecordId,
      table.toPosition,
    ),
  }),
);

export const recordIssueLinks = pgTable(
  "record_issue_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    recordId: uuid("record_id")
      .notNull()
      .references(() => records.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    relationship: text("relationship")
      .$type<RecordIssueLinkRelationship>()
      .notNull()
      .default("related"),
    note: text("note"),
    createdByUserId: text("created_by_user_id"),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    relationshipCheck: check(
      "record_issue_links_relationship_check",
      sql`${table.relationship} in ('related', 'work', 'origin', 'output')`,
    ),
    recordIssueUq: uniqueIndex("record_issue_links_record_issue_uq").on(
      table.recordId,
      table.issueId,
    ),
    companyRecordIdx: index("record_issue_links_company_record_idx").on(
      table.companyId,
      table.recordId,
    ),
    companyIssueIdx: index("record_issue_links_company_issue_idx").on(
      table.companyId,
      table.issueId,
    ),
  }),
);

export const recordViews = pgTable(
  "record_views",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    databaseId: uuid("database_id")
      .notNull()
      .references(() => recordDatabases.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    layout: text("layout").$type<RecordViewLayout>().notNull().default("table"),
    groupByColumnId: uuid("group_by_column_id").references(() => recordColumns.id, {
      onDelete: "set null",
    }),
    filters: jsonb("filters").$type<RecordFilterClause[]>().notNull().default([]),
    sorts: jsonb("sorts").$type<RecordSortClause[]>().notNull().default([]),
    visibleColumnIds: jsonb("visible_column_ids")
      .$type<string[] | null>()
      .default(null),
    settings: jsonb("settings")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    position: integer("position").notNull().default(0),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    layoutCheck: check(
      "record_views_layout_check",
      sql`${table.layout} in ('table', 'board')`,
    ),
    databasePositionIdx: index("record_views_database_position_idx").on(
      table.databaseId,
      table.position,
    ),
    companyDatabaseIdx: index("record_views_company_database_idx").on(
      table.companyId,
      table.databaseId,
    ),
  }),
);

export const recordDatabasePermissions = pgTable(
  "record_database_permissions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    databaseId: uuid("database_id")
      .notNull()
      .references(() => recordDatabases.id, { onDelete: "cascade" }),
    principalType: text("principal_type")
      .$type<RecordPermissionPrincipalType>()
      .notNull(),
    principalId: text("principal_id").notNull(),
    canRead: boolean("can_read").notNull().default(true),
    canCreate: boolean("can_create").notNull().default(true),
    canUpdate: boolean("can_update").notNull().default(true),
    canDelete: boolean("can_delete").notNull().default(true),
    canManageSchema: boolean("can_manage_schema").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    principalTypeCheck: check(
      "record_database_permissions_principal_type_check",
      sql`${table.principalType} in ('user', 'agent', 'role', 'team')`,
    ),
    databasePrincipalUq: uniqueIndex("record_database_permissions_database_principal_uq").on(
      table.databaseId,
      table.principalType,
      table.principalId,
    ),
    companyPrincipalIdx: index("record_database_permissions_company_principal_idx").on(
      table.companyId,
      table.principalType,
      table.principalId,
    ),
  }),
);

export const recordAttachments = pgTable(
  "record_attachments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    databaseId: uuid("database_id")
      .notNull()
      .references(() => recordDatabases.id, { onDelete: "cascade" }),
    recordId: uuid("record_id")
      .notNull()
      .references(() => records.id, { onDelete: "cascade" }),
    columnId: uuid("column_id").references(() => recordColumns.id, {
      onDelete: "set null",
    }),
    assetId: uuid("asset_id")
      .notNull()
      .references(() => assets.id, { onDelete: "cascade" }),
    position: integer("position").notNull().default(0),
    metadata: jsonb("metadata")
      .$type<RecordAttachmentMetadata>()
      .notNull()
      .default({}),
    createdByUserId: text("created_by_user_id"),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    recordColumnPosIdx: index("record_attachments_record_column_pos_idx").on(
      table.companyId,
      table.recordId,
      table.columnId,
      table.position,
    ),
    assetLookupIdx: index("record_attachments_asset_idx").on(
      table.companyId,
      table.assetId,
    ),
    databaseLookupIdx: index("record_attachments_database_idx").on(
      table.companyId,
      table.databaseId,
    ),
  }),
);

export const recordChanges = pgTable(
  "record_changes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    databaseId: uuid("database_id")
      .notNull()
      .references(() => recordDatabases.id, { onDelete: "cascade" }),
    recordId: uuid("record_id")
      .notNull()
      .references(() => records.id, { onDelete: "cascade" }),
    generation: integer("generation").notNull(),
    eventKind: text("event_kind").$type<RecordChangeEventKind>().notNull(),
    actorType: text("actor_type").$type<RecordChangeActorType>().notNull(),
    actorUserId: text("actor_user_id"),
    actorAgentId: uuid("actor_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    actorRunId: uuid("actor_run_id").references(() => heartbeatRuns.id, {
      onDelete: "set null",
    }),
    changes: jsonb("changes").$type<RecordChangeEntryDiff[]>().notNull().default([]),
    documentRevisionId: uuid("document_revision_id").references(
      () => documentRevisions.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    eventKindCheck: check(
      "record_changes_event_kind_check",
      sql`${table.eventKind} in ('created', 'updated', 'archived', 'restored', 'document_updated', 'relations_changed', 'attachments_changed', 'issues_changed')`,
    ),
    actorTypeCheck: check(
      "record_changes_actor_type_check",
      sql`${table.actorType} in ('user', 'agent', 'system')`,
    ),
    recordGenIdx: index("record_changes_company_record_gen_idx").on(
      table.companyId,
      table.recordId,
      table.generation,
      table.id,
    ),
    databaseCreatedIdx: index("record_changes_company_database_created_idx").on(
      table.companyId,
      table.databaseId,
      table.createdAt,
    ),
  }),
);

export const recordDatabaseNamespaces = pgTable(
  "record_database_namespaces",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    accessMode: text("access_mode")
      .$type<RecordDatabaseAccessMode>()
      .notNull()
      .default("company_open"),
    ownerTeamId: uuid("owner_team_id").references(() => teams.id, {
      onDelete: "set null",
    }),
    createdByUserId: text("created_by_user_id"),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    accessModeCheck: check(
      "record_database_namespaces_access_mode_check",
      sql`${table.accessMode} in ('company_open', 'restricted')`,
    ),
    pathCheck: check(
      "record_database_namespaces_path_check",
      sql`${table.path} ~ '^[a-z0-9][a-z0-9_-]*(/[a-z0-9][a-z0-9_-]*)*$'`,
    ),
    companyPathUq: uniqueIndex("record_database_namespaces_company_path_uq").on(
      table.companyId,
      table.path,
    ),
  }),
);

export const recordDatabaseNamespacePermissions = pgTable(
  "record_database_namespace_permissions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    namespaceId: uuid("namespace_id")
      .notNull()
      .references(() => recordDatabaseNamespaces.id, { onDelete: "cascade" }),
    principalType: text("principal_type")
      .$type<RecordPermissionPrincipalType>()
      .notNull(),
    principalId: text("principal_id").notNull(),
    canRead: boolean("can_read").notNull().default(true),
    canCreate: boolean("can_create").notNull().default(true),
    canUpdate: boolean("can_update").notNull().default(true),
    canDelete: boolean("can_delete").notNull().default(true),
    canManageSchema: boolean("can_manage_schema").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    principalTypeCheck: check(
      "record_database_namespace_permissions_principal_type_check",
      sql`${table.principalType} in ('user', 'agent', 'role', 'team')`,
    ),
    namespacePrincipalUq: uniqueIndex(
      "record_database_namespace_permissions_ns_principal_uq",
    ).on(table.namespaceId, table.principalType, table.principalId),
    companyPrincipalIdx: index(
      "record_database_namespace_permissions_company_principal_idx",
    ).on(table.companyId, table.principalType, table.principalId),
  }),
);

export type RecordDatabaseRow = typeof recordDatabases.$inferSelect;
export type NewRecordDatabaseRow = typeof recordDatabases.$inferInsert;
export type RecordDatabaseNamespaceRow = typeof recordDatabaseNamespaces.$inferSelect;
export type NewRecordDatabaseNamespaceRow = typeof recordDatabaseNamespaces.$inferInsert;
export type RecordDatabaseNamespacePermissionRow =
  typeof recordDatabaseNamespacePermissions.$inferSelect;
export type NewRecordDatabaseNamespacePermissionRow =
  typeof recordDatabaseNamespacePermissions.$inferInsert;
export type RecordColumnRow = typeof recordColumns.$inferSelect;
export type NewRecordColumnRow = typeof recordColumns.$inferInsert;
export type CompanyRecordRow = typeof records.$inferSelect;
export type NewCompanyRecordRow = typeof records.$inferInsert;
export type RecordRelationRow = typeof recordRelations.$inferSelect;
export type NewRecordRelationRow = typeof recordRelations.$inferInsert;
export type RecordIssueLinkRow = typeof recordIssueLinks.$inferSelect;
export type NewRecordIssueLinkRow = typeof recordIssueLinks.$inferInsert;
export type RecordViewRow = typeof recordViews.$inferSelect;
export type NewRecordViewRow = typeof recordViews.$inferInsert;
export type RecordDatabasePermissionRow = typeof recordDatabasePermissions.$inferSelect;
export type NewRecordDatabasePermissionRow = typeof recordDatabasePermissions.$inferInsert;
export type RecordAttachmentRow = typeof recordAttachments.$inferSelect;
export type NewRecordAttachmentRow = typeof recordAttachments.$inferInsert;
export type RecordChangeRow = typeof recordChanges.$inferSelect;
export type NewRecordChangeRow = typeof recordChanges.$inferInsert;

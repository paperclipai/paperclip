import type { IssuePriority, IssueStatus } from "../constants.js";
import type { SourceTrustMetadata } from "../trust-policy.js";
import type { DocumentLiveStamp, DocumentLiveTypedStamp } from "../document-live.js";
import type { AcceptedDocumentSuggestion } from "./document-annotation.js";

export const RECORD_DATABASE_MAX_PATH_SEGMENTS = 4;
export const RECORD_DATABASE_RESERVED_ROOT_SEGMENTS = ["item"] as const;

export const RECORD_COLUMN_KINDS = [
  "text",
  "number",
  "boolean",
  "select",
  "multi_select",
  "status",
  "date",
  "url",
  "email",
  "user",
  "agent",
  "files",
  "relation",
  "json",
] as const;
export type RecordColumnKind = (typeof RECORD_COLUMN_KINDS)[number];

export const RECORD_FILES_ACCEPT_KINDS = [
  "all",
  "images",
  "videos",
  "documents",
] as const;
export type RecordFilesAcceptKind = (typeof RECORD_FILES_ACCEPT_KINDS)[number];

export const RECORD_ATTACHMENT_MEDIA_KINDS = [
  "image",
  "video",
  "audio",
  "document",
  "file",
] as const;
export type RecordAttachmentMediaKind = (typeof RECORD_ATTACHMENT_MEDIA_KINDS)[number];

export const RECORD_STATUS_GROUPS = [
  "not_started",
  "active",
  "done",
  "cancelled",
] as const;
export type RecordStatusGroup = (typeof RECORD_STATUS_GROUPS)[number];

export const RECORD_OPTION_TONES = [
  "neutral",
  "info",
  "success",
  "warning",
  "danger",
  "accent",
  "muted",
] as const;
export type RecordOptionTone = (typeof RECORD_OPTION_TONES)[number];

export const RECORD_NUMBER_FORMATS = [
  "plain",
  "integer",
  "percent",
  "currency",
] as const;
export type RecordNumberFormat = (typeof RECORD_NUMBER_FORMATS)[number];

export const RECORD_RELATION_CARDINALITIES = ["one", "many"] as const;
export type RecordRelationCardinality = (typeof RECORD_RELATION_CARDINALITIES)[number];

export const RECORD_VIEW_LAYOUTS = ["table", "board"] as const;
export type RecordViewLayout = (typeof RECORD_VIEW_LAYOUTS)[number];

export const RECORD_FILTER_OPERATORS = [
  "eq",
  "neq",
  "in",
  "not_in",
  "contains",
  "not_contains",
  "gt",
  "gte",
  "lt",
  "lte",
  "is_empty",
  "is_not_empty",
] as const;
export type RecordFilterOperator = (typeof RECORD_FILTER_OPERATORS)[number];

export const RECORD_SORT_DIRECTIONS = ["asc", "desc"] as const;
export type RecordSortDirection = (typeof RECORD_SORT_DIRECTIONS)[number];

export const RECORD_DATABASE_ACCESS_MODES = ["company_open", "restricted"] as const;
export type RecordDatabaseAccessMode = (typeof RECORD_DATABASE_ACCESS_MODES)[number];

export const RECORD_PERMISSION_PRINCIPAL_TYPES = ["user", "agent", "role", "team"] as const;
export type RecordPermissionPrincipalType = (typeof RECORD_PERMISSION_PRINCIPAL_TYPES)[number];

export const RECORD_PERMISSION_ACTIONS = [
  "read",
  "create",
  "update",
  "delete",
  "manage_schema",
] as const;
export type RecordPermissionAction = (typeof RECORD_PERMISSION_ACTIONS)[number];

export const RECORD_ISSUE_LINK_RELATIONSHIPS = [
  "related",
  "work",
  "origin",
  "output",
] as const;
export type RecordIssueLinkRelationship = (typeof RECORD_ISSUE_LINK_RELATIONSHIPS)[number];

export interface RecordSelectOption {
  id: string;
  key: string;
  label: string;
  tone?: RecordOptionTone;
}

export interface RecordStatusOption extends RecordSelectOption {
  group: RecordStatusGroup;
}

export interface RecordColumnConfig {
  /** For `text`: render multi-line textarea cell/editor. */
  multiline?: boolean;
  /** For `number`: display formatting. */
  format?: RecordNumberFormat;
  /** For `number` when `format === 'currency'`, e.g. `"USD"`. */
  currencyCode?: string;
  /** For `number`: optional decimal precision hint (`0..8`). */
  precision?: number;
  /** For `select`, `multi_select`, and `status` (`RecordStatusOption[]` when `kind === 'status'`). */
  options?: Array<RecordSelectOption | RecordStatusOption>;
  /** For `status`: default option ID applied on record creation when omitted. */
  defaultOptionId?: string | null;
  /** For `date`: include timestamp instead of calendar date only. */
  includeTime?: boolean;
  /** For `user`, `agent`, and `files`: allow multiple items (`true` by default for `files`). */
  multiple?: boolean;
  /** For `files`: optional media category filter hint. */
  accept?: RecordFilesAcceptKind;
  /** For `relation`: `'one'` or `'many'` target records. */
  cardinality?: RecordRelationCardinality;
}

export interface RecordColumn {
  id: string;
  companyId: string;
  databaseId: string;
  key: string;
  name: string;
  description: string | null;
  kind: RecordColumnKind;
  config: RecordColumnConfig;
  required: boolean;
  position: number;
  relationTargetDatabaseId: string | null;
  relationTargetDatabasePath?: string | null;
  relationTargetDatabaseName?: string | null;
  pairedColumnId: string | null;
  pairedColumnKey?: string | null;
  isCanonicalEdgeOwner: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RecordFilterClause {
  /**
   * Built-in field (`"title"`, `"recordKey"`, `"createdAt"`, `"updatedAt"`, `"hasLinkedTasks"`)
   * or an active column `key` or `columnId`.
   */
  field: string;
  operator: RecordFilterOperator;
  value?: unknown;
}

export interface RecordSortClause {
  /**
   * Built-in field (`"position"`, `"title"`, `"createdAt"`, `"updatedAt"`, `"recordKey"`)
   * or an active column `key` or `columnId`.
   */
  field: string;
  direction: RecordSortDirection;
}

export const RECORD_VIEW_CARD_SIZES = ["small", "medium", "large"] as const;
export type RecordViewCardSize = (typeof RECORD_VIEW_CARD_SIZES)[number];

export const RECORD_VIEW_CARD_LAYOUTS = ["compact", "list"] as const;
export type RecordViewCardLayout = (typeof RECORD_VIEW_CARD_LAYOUTS)[number];

export const RECORD_VIEW_OPEN_MODES = ["side_peek", "full_page"] as const;
export type RecordViewOpenMode = (typeof RECORD_VIEW_OPEN_MODES)[number];

export const RECORD_VIEW_CARD_PREVIEWS = ["none", "document", "files"] as const;
export type RecordViewCardPreview = (typeof RECORD_VIEW_CARD_PREVIEWS)[number];

export interface RecordViewSettings {
  showDatabaseTitle?: boolean;
  wrapContent?: boolean;
  colorColumns?: boolean;
  openMode?: RecordViewOpenMode;
  cardPreview?: RecordViewCardPreview;
  cardSize?: RecordViewCardSize;
  cardLayout?: RecordViewCardLayout;
  hideEmptyGroups?: boolean;
}

export interface RecordView {
  id: string;
  companyId: string;
  databaseId: string;
  name: string;
  layout: RecordViewLayout;
  groupByColumnId: string | null;
  filters: RecordFilterClause[];
  sorts: RecordSortClause[];
  visibleColumnIds: string[] | null;
  settings?: RecordViewSettings;
  position: number;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RecordDatabasePermission {
  id: string;
  companyId: string;
  databaseId: string;
  principalType: RecordPermissionPrincipalType;
  principalId: string;
  canRead: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  canManageSchema: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RecordDatabaseFolderNode {
  /** Folder prefix without trailing slash, e.g. `"aeo"` or `"aeo/content"`. */
  path: string;
  /** Leaf folder segment, e.g. `"aeo"` or `"content"`. */
  name: string;
  /** Parent folder prefix, or `null` for top-level folders. */
  parentPath: string | null;
  /** 1-based depth (`"aeo"` = 1, `"aeo/content"` = 2). */
  depth: number;
  /** Count of databases directly inside this folder. */
  directDatabaseCount: number;
  /** Count of databases anywhere in this folder subtree. */
  databaseCount: number;
  /** Total non-archived records summed across all databases in this folder subtree. */
  recordCount: number;
  /** Effective access mode for this folder/namespace (explicit or inherited from an ancestor). */
  accessMode?: RecordDatabaseAccessMode;
  /** True when this folder has an explicit namespace access policy row. */
  hasExplicitAccessPolicy?: boolean;
  /** True when the current viewer can manage access for this folder/namespace. */
  canManageAccess?: boolean;
  /** Nested child folder nodes sorted by `name`. */
  children: RecordDatabaseFolderNode[];
}

export interface RecordDatabaseJsonSchema {
  $schema: "https://json-schema.org/draft/2020-12/schema";
  $id: string;
  title: string;
  description?: string;
  type: "object";
  properties: Record<string, Record<string, unknown>>;
  required: string[];
  additionalProperties: boolean;
}

export interface RecordDatabase {
  id: string;
  companyId: string;
  path: string;
  name: string;
  singularName: string | null;
  description: string | null;
  icon: string | null;
  instructions: string | null;
  useTitleInNaturalKey: boolean;
  naturalKeyColumnIds: string[];
  accessMode: RecordDatabaseAccessMode;
  ownerTeamId?: string | null;
  schemaVersion: number;
  createdByUserId: string | null;
  createdByAgentId: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  columns?: RecordColumn[];
  views?: RecordView[];
  defaultViewId?: string | null;
  recordCount?: number;
  columnCount?: number;
  effectivePermissions?: Record<RecordPermissionAction, boolean>;
}

export interface RecordDatabaseDetail extends RecordDatabase {
  columns: RecordColumn[];
  archivedColumns?: RecordColumn[];
  views: RecordView[];
  derivedJsonSchema: RecordDatabaseJsonSchema;
  recordCount: number;
  permissions?: RecordDatabasePermission[];
  effectivePermissions?: Record<RecordPermissionAction, boolean>;
}

export interface RecordExternalRef {
  provider: string;
  objectType?: string | null;
  externalId: string;
  url?: string | null;
  syncedAt?: string | null;
}

export interface RecordHydratedRelationItem {
  id: string;
  recordKey: string | null;
  title: string;
  databaseId?: string;
  databasePath?: string;
  /** True when the target database is private and unreadable by the current viewer. */
  redacted?: boolean;
}

export type RecordAttachmentMetadataValue = string | number | boolean | null;

export interface RecordAttachmentMetadata {
  /** Short role or kind label for this file (e.g. "voiceover", "captions", "thumbnail"). */
  role?: string;
  /** Human-friendly display label for this file. */
  label?: string;
  /** Free-form notes or description (e.g. take info, timecode range, revision note). */
  notes?: string;
  /** Additional custom scalar key-value attributes. */
  [key: string]: RecordAttachmentMetadataValue | undefined;
}

export interface RecordAttachmentMetadataPatch {
  /** Short role or kind label for this file (pass null or empty string to remove). */
  role?: string | null;
  /** Human-friendly display label for this file (pass null or empty string to remove). */
  label?: string | null;
  /** Free-form notes or description (pass null or empty string to remove). */
  notes?: string | null;
  /** Additional custom scalar key-value attributes (pass null or empty string to remove). */
  [key: string]: RecordAttachmentMetadataValue | undefined;
}

export interface RecordHydratedAttachment {
  id: string;
  assetId: string;
  columnId: string | null;
  filename: string;
  contentType: string;
  byteSize: number;
  mediaKind: RecordAttachmentMediaKind;
  contentPath: string;
  metadata?: RecordAttachmentMetadata;
  createdAt: string;
}

export interface RecordLinkedIssueSummary {
  linkId: string;
  issueId: string;
  identifier: string | null;
  title: string;
  status: IssueStatus;
  priority?: IssuePriority;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  relationship: RecordIssueLinkRelationship;
  note: string | null;
  createdAt: string;
}

export interface RecordDocumentSummary {
  documentId: string;
  format: string;
  body: string;
  latestRevisionId: string | null;
  latestRevisionNumber: number;
  sourceTrust?: SourceTrustMetadata | null;
  updatedAt: string;
  updatedByUserId: string | null;
  updatedByAgentId: string | null;
}

/**
 * Structured company record inside a `RecordDatabase` ("Row = Page").
 * Named `CompanyRecord` so it never shadows TypeScript's built-in `Record<K, V>`.
 */
export interface CompanyRecord {
  id: string;
  companyId: string;
  databaseId: string;
  databasePath?: string;
  title: string;
  /** Human and agent-readable properties keyed by active `column.key`. */
  properties: Record<string, unknown>;
  /** Lossless storage values keyed by immutable `column.id`. */
  rawValues: Record<string, unknown>;
  /** Hydrated relation items keyed by active `column.id`. */
  relationsByColumnId?: Record<string, RecordHydratedRelationItem[]>;
  /** Hydrated file/media asset attachments keyed by active `files` `column.id`. */
  attachmentsByColumnId?: Record<string, RecordHydratedAttachment[]>;
  /** All hydrated file/media attachments on this record, including page-level (`columnId === null`) attachments. */
  attachments?: RecordHydratedAttachment[];
  recordKey: string | null;
  naturalKeyHash: string | null;
  documentId: string | null;
  hasBody?: boolean;
  body?: string | null;
  externalRef: RecordExternalRef | null;
  generation: number;
  position: number;
  linkedIssueCount?: number;
  createdByUserId: string | null;
  createdByAgentId: string | null;
  updatedByUserId: string | null;
  updatedByAgentId: string | null;
  archivedAt: string | null;
  sourceTrust?: SourceTrustMetadata | null;
  createdAt: string;
  updatedAt: string;
}

export interface CompanyRecordDetail extends CompanyRecord {
  body: string | null;
  document: RecordDocumentSummary | null;
  linkedIssues: RecordLinkedIssueSummary[];
  attachments?: RecordHydratedAttachment[];
  databaseAccessMode?: RecordDatabaseAccessMode;
  effectivePermissions?: Record<RecordPermissionAction, boolean>;
}

export interface ListRecordDatabasesResponse {
  databases: RecordDatabase[];
  folders: RecordDatabaseFolderNode[];
}

export interface CreateRecordSelectOptionInput {
  id?: string;
  key?: string;
  label: string;
  tone?: RecordOptionTone;
  group?: RecordStatusGroup;
}

export interface RecordColumnConfigInput {
  multiline?: boolean;
  format?: RecordNumberFormat;
  currencyCode?: string;
  precision?: number;
  options?: CreateRecordSelectOptionInput[];
  defaultOptionId?: string | null;
  defaultOptionKey?: string | null;
  includeTime?: boolean;
  multiple?: boolean;
  accept?: RecordFilesAcceptKind;
  cardinality?: RecordRelationCardinality;
}

export interface CreateRecordColumnDto {
  key?: string;
  name: string;
  description?: string | null;
  kind: RecordColumnKind;
  config?: RecordColumnConfigInput;
  required?: boolean;
  position?: number;
  relationTargetDatabase?: string;
  relationTargetDatabaseId?: string;
  reverseColumnName?: string;
  reverseColumnKey?: string;
  reverseCardinality?: RecordRelationCardinality;
}

export interface UpdateRecordColumnDto {
  key?: string;
  name?: string;
  description?: string | null;
  config?: RecordColumnConfigInput;
  required?: boolean;
  position?: number;
  archived?: boolean;
}

export interface CreateRecordDatabaseDto {
  path: string;
  name: string;
  singularName?: string | null;
  description?: string | null;
  icon?: string | null;
  instructions?: string | null;
  columns?: CreateRecordColumnDto[];
  useTitleInNaturalKey?: boolean;
  naturalKeyColumns?: string[];
  naturalKeyColumnIds?: string[];
  accessMode?: RecordDatabaseAccessMode;
}

export interface UpdateRecordDatabaseDto {
  path?: string;
  name?: string;
  singularName?: string | null;
  description?: string | null;
  icon?: string | null;
  instructions?: string | null;
  useTitleInNaturalKey?: boolean;
  naturalKeyColumns?: string[];
  naturalKeyColumnIds?: string[];
  accessMode?: RecordDatabaseAccessMode;
  archived?: boolean;
}

export interface RenameRecordDatabaseFolderDto {
  fromPrefix: string;
  toPrefix: string;
}

export interface RenameRecordDatabaseFolderResponse {
  fromPrefix: string;
  toPrefix: string;
  movedCount: number;
  databases: RecordDatabase[];
}

export interface CreateRecordViewDto {
  name: string;
  layout?: RecordViewLayout;
  groupByColumn?: string | null;
  groupByColumnId?: string | null;
  filters?: RecordFilterClause[];
  sorts?: RecordSortClause[];
  visibleColumnIds?: string[] | null;
  settings?: RecordViewSettings;
  position?: number;
  isDefault?: boolean;
}

export interface UpdateRecordViewDto {
  name?: string;
  layout?: RecordViewLayout;
  groupByColumn?: string | null;
  groupByColumnId?: string | null;
  filters?: RecordFilterClause[];
  sorts?: RecordSortClause[];
  visibleColumnIds?: string[] | null;
  settings?: RecordViewSettings;
  position?: number;
  isDefault?: boolean;
}

export interface RecordDatabasePermissionGrantDto {
  principalType: RecordPermissionPrincipalType;
  principalId: string;
  canRead?: boolean;
  canCreate?: boolean;
  canUpdate?: boolean;
  canDelete?: boolean;
  canManageSchema?: boolean;
}

export interface PutRecordDatabasePermissionsDto {
  accessMode?: RecordDatabaseAccessMode;
  permissions: RecordDatabasePermissionGrantDto[];
}

export interface RecordDatabaseLowTrustWriteLockWarning {
  affectedLowTrustAgentIds: string[];
  affectedLowTrustAgentNames: string[];
  blockedByStandardTrustReaders: boolean;
}

export interface RecordDatabasePermissionsResponse {
  databaseId: string;
  accessMode: RecordDatabaseAccessMode;
  ownerTeamId?: string | null;
  permissions: RecordDatabasePermission[];
  effectivePermissions?: Record<RecordPermissionAction, boolean>;
  lowTrustWriteLockWarning?: RecordDatabaseLowTrustWriteLockWarning;
  /** Nearest ancestor namespace access mode, if an explicit namespace policy exists. */
  parentNamespaceAccessMode?: RecordDatabaseAccessMode | null;
  /** Nearest ancestor namespace path (e.g. `"f500"`), if an explicit namespace policy exists. */
  parentNamespacePath?: string | null;
}

export interface RecordDatabaseNamespacePermission {
  id: string;
  companyId: string;
  namespaceId: string;
  principalType: RecordPermissionPrincipalType;
  principalId: string;
  canRead: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  canManageSchema: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PutRecordDatabaseFolderPermissionsDto {
  prefix: string;
  accessMode?: RecordDatabaseAccessMode;
  permissions: RecordDatabasePermissionGrantDto[];
}

export interface RecordDatabaseFolderPermissionsResponse {
  prefix: string;
  namespaceId: string | null;
  accessMode: RecordDatabaseAccessMode;
  ownerTeamId?: string | null;
  createdByUserId?: string | null;
  permissions: RecordDatabaseNamespacePermission[];
  canManage: boolean;
  /** Active databases under this namespace that inherit from it (excluding nested namespaces with their own policy). */
  managedDatabaseCount: number;
  /** Count of managed databases whose current accessMode or grants differ from this namespace policy. */
  customDatabaseCount: number;
  lowTrustWriteLockWarning?: RecordDatabaseLowTrustWriteLockWarning;
}

export interface CreateCompanyRecordDto {
  title: string;
  properties?: Record<string, unknown>;
  recordKey?: string | null;
  body?: string | null;
  externalRef?: RecordExternalRef | null;
  position?: number;
  issueIds?: string[];
}

export interface UpdateCompanyRecordDto {
  title?: string;
  properties?: Record<string, unknown>;
  recordKey?: string | null;
  body?: string | null;
  externalRef?: RecordExternalRef | null;
  position?: number;
  archived?: boolean;
  expectedGeneration?: number;
}

export interface UpsertCompanyRecordDto {
  id?: string;
  recordKey?: string | null;
  externalRef?: RecordExternalRef | null;
  title: string;
  properties?: Record<string, unknown>;
  body?: string | null;
  position?: number;
  expectedGeneration?: number;
  issueIds?: string[];
}

export interface UpsertCompanyRecordResponse {
  record: CompanyRecordDetail;
  created: boolean;
}

export interface ListCompanyRecordsQueryDto {
  q?: string;
  search?: string;
  status?: string;
  includeBody?: boolean;
  includeArchived?: boolean;
  limit?: number;
  cursor?: string;
}

export interface QueryCompanyRecordsDto {
  search?: string;
  filters?: RecordFilterClause[];
  sorts?: RecordSortClause[];
  includeBody?: boolean;
  includeArchived?: boolean;
  limit?: number;
  cursor?: string | null;
}

export interface QueryCompanyRecordsResponse {
  records: CompanyRecord[];
  nextCursor: string | null;
  totalCount?: number;
}

export interface PutRecordDocumentBodyDto {
  body: string;
  changeSummary?: string | null;
  expectedGeneration?: number;
  baseRevisionId?: string | null;
  live?: DocumentLiveStamp;
  includesLive?: DocumentLiveTypedStamp;
  acceptedSuggestions?: AcceptedDocumentSuggestion[];
}

export interface PutRecordDocumentBodyResponse {
  record: CompanyRecordDetail;
  document: RecordDocumentSummary;
  notice?: string;
}

export interface UploadRecordAttachmentResponse {
  attachment: RecordHydratedAttachment;
  record: CompanyRecordDetail;
}

export interface UpdateRecordAttachmentMetadataDto {
  metadata: RecordAttachmentMetadataPatch;
  merge?: boolean;
  column?: string | null;
  expectedGeneration?: number;
}

export interface UpdateRecordAttachmentMetadataResponse {
  attachment: RecordHydratedAttachment;
  record: CompanyRecordDetail;
}

export interface ModifyRecordRelationsDto {
  column: string;
  targetRecords: string[];
  expectedGeneration?: number;
}

export interface LinkRecordIssueDto {
  issueId: string;
  relationship?: RecordIssueLinkRelationship;
  note?: string | null;
}

export interface IssueLinkedRecordSummary {
  linkId: string;
  relationship: RecordIssueLinkRelationship;
  note: string | null;
  createdAt: string;
  record: CompanyRecord;
  database: Pick<RecordDatabase, "id" | "path" | "name" | "singularName" | "icon">;
}

// ---------------------------------------------------------------------------
// Record Document History & Property Change Audit Log
// ---------------------------------------------------------------------------

export const RECORD_CHANGE_EVENT_KINDS = [
  "created",
  "updated",
  "archived",
  "restored",
  "document_updated",
  "relations_changed",
  "attachments_changed",
  "issues_changed",
] as const;

export type RecordChangeEventKind = (typeof RECORD_CHANGE_EVENT_KINDS)[number];

export const RECORD_CHANGE_ACTOR_TYPES = ["user", "agent", "system"] as const;

export type RecordChangeActorType = (typeof RECORD_CHANGE_ACTOR_TYPES)[number];

export interface RecordChangeAttachmentRef {
  assetId: string;
  filename: string;
  metadata?: RecordAttachmentMetadata;
}

export interface RecordChangeAttachmentUpdateRef {
  assetId: string;
  filename: string;
  fromMetadata?: RecordAttachmentMetadata;
  toMetadata?: RecordAttachmentMetadata;
}

export interface RecordChangeIssueRef {
  issueId: string | null;
  identifier: string | null;
  relationship?: RecordIssueLinkRelationship;
  redacted?: boolean;
}

export interface RecordChangeIssueUpdateRef {
  issueId: string | null;
  identifier: string | null;
  fromRelationship?: RecordIssueLinkRelationship;
  toRelationship?: RecordIssueLinkRelationship;
  noteChanged?: boolean;
  redacted?: boolean;
}

export type RecordChangeEntryDiff =
  | {
      field: "title" | "recordKey" | "externalRef" | "archived" | "position";
      from: unknown;
      to: unknown;
    }
  | {
      colId: string;
      colKey: string;
      colName?: string;
      kind: RecordColumnKind;
      from?: unknown;
      to?: unknown;
      added?: unknown[];
      removed?: unknown[];
    }
  | {
      field: "attachments";
      colId: string | null;
      colKey?: string | null;
      colName?: string | null;
      added: RecordChangeAttachmentRef[];
      removed: RecordChangeAttachmentRef[];
      updated?: RecordChangeAttachmentUpdateRef[];
    }
  | {
      field: "issues";
      added: RecordChangeIssueRef[];
      removed: RecordChangeIssueRef[];
      updated?: RecordChangeIssueUpdateRef[];
    }
  | {
      field: "document";
      fromRevisionNumber: number | null;
      toRevisionNumber: number;
      restoredFromRevisionNumber?: number | null;
      changeSummary?: string | null;
      contributorUserIds?: string[];
    };

export interface RecordDocumentRevisionSummary {
  id: string;
  documentId: string;
  revisionNumber: number;
  title: string | null;
  format: string;
  body?: string;
  bodyLength: number;
  changeSummary: string | null;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  contributorUserIds?: string[] | null;
  createdByRunId: string | null;
  createdAt: string;
  isLatest: boolean;
}

export interface ListRecordDocumentRevisionsResponse {
  documentId: string | null;
  latestRevisionId: string | null;
  latestRevisionNumber: number;
  revisions: RecordDocumentRevisionSummary[];
  nextCursor: string | null;
}

export interface RestoreRecordDocumentRevisionDto {
  baseRevisionId?: string | null;
  expectedGeneration?: number;
}

export interface RestoreRecordDocumentRevisionResponse {
  restoredFromRevisionId: string;
  restoredFromRevisionNumber: number;
  record: CompanyRecordDetail;
  document: RecordDocumentSummary;
}

export interface RecordHistoryRelatedRecordTitle {
  title: string;
  redacted: boolean;
}

export interface RecordHistoryEntry {
  id: string;
  companyId: string;
  databaseId: string;
  recordId: string;
  generation: number;
  eventKind: RecordChangeEventKind;
  actorType: RecordChangeActorType;
  actorUserId: string | null;
  actorAgentId: string | null;
  actorRunId: string | null;
  actorLabel: string | null;
  changes: RecordChangeEntryDiff[];
  documentRevisionId: string | null;
  documentRevisionNumber: number | null;
  createdAt: string;
  relatedRecordTitles?: Record<string, RecordHistoryRelatedRecordTitle>;
}

export interface ListRecordHistoryResponse {
  entries: RecordHistoryEntry[];
  nextCursor: string | null;
}

export interface BatchHydrateCompanyRecordsDto {
  recordIds?: string[];
  databaseIds?: string[];
  includeArchived?: boolean;
}

export interface BatchHydrateCompanyRecordsResponse {
  records: CompanyRecordDetail[];
  redactedRecordIds: string[];
  missingRecordIds: string[];
  databases: RecordDatabaseDetail[];
  redactedDatabaseIds: string[];
  missingDatabaseIds: string[];
}

export const RECORD_DATABASE_EXPORT_FORMATS = [
  "markdown_csv",
  "csv",
  "json",
] as const;
export type RecordDatabaseExportFormat =
  (typeof RECORD_DATABASE_EXPORT_FORMATS)[number];

export const RECORD_DATABASE_EXPORT_CONTENT_MODES = [
  "everything",
  "no_files",
] as const;
export type RecordDatabaseExportContentMode =
  (typeof RECORD_DATABASE_EXPORT_CONTENT_MODES)[number];

export const RECORD_DATABASE_EXPORT_VIEW_SCOPES = [
  "current_view",
  "all",
] as const;
export type RecordDatabaseExportViewScope =
  (typeof RECORD_DATABASE_EXPORT_VIEW_SCOPES)[number];

export interface ExportRecordDatabaseDto {
  format?: RecordDatabaseExportFormat;
  includeContent?: RecordDatabaseExportContentMode;
  viewScope?: RecordDatabaseExportViewScope;
  includeArchived?: boolean;
  search?: string;
  filters?: RecordFilterClause[];
  sorts?: RecordSortClause[];
  visibleColumnIds?: string[] | null;
}

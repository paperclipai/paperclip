import {
  createRecordColumnSchema,
  RECORD_DATABASE_ACCESS_MODES,
  RECORD_ISSUE_LINK_RELATIONSHIPS,
  RECORD_VIEW_LAYOUTS,
  recordAttachmentMetadataSchema,
  recordExternalRefSchema,
  recordFilterClauseSchema,
  recordSortClauseSchema,
  recordViewSettingsSchema,
  renameRecordDatabaseFolderSchema,
  updateRecordColumnSchema,
  type CreateRecordColumnInput,
  type UpdateRecordColumnInput,
} from "@paperclipai/shared";
import { z } from "zod";

export const RECORD_TOOL_NAMES = [
  "list_record_databases",
  "get_record_database",
  "create_record_database",
  "update_record_database",
  "query_records",
  "get_record",
  "upsert_record",
  "update_record",
  "attach_record_file",
] as const;

export type RecordToolName = (typeof RECORD_TOOL_NAMES)[number];

export function isRecordTool(name: string): name is RecordToolName {
  return (RECORD_TOOL_NAMES as readonly string[]).includes(name);
}

export const RECORD_TOOL_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const RECORD_TOOL_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".zip": "application/zip",
};

// ---------------------------------------------------------------------------
// Path & Web UI href builders
// ---------------------------------------------------------------------------

export function recordDatabasesBasePath(companyId: string, qs = ""): string {
  return `/companies/${encodeURIComponent(companyId)}/record-databases${qs ? `?${qs}` : ""}`;
}

export function recordDatabasePath(companyId: string, dbRef: string, subPath = ""): string {
  return `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}${subPath}`;
}

export function recordApiPath(companyId: string, recordId: string, subPath = ""): string {
  return `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}${subPath}`;
}

export function issueRecordsApiPath(issueRef: string): string {
  return `/issues/${encodeURIComponent(issueRef)}/records`;
}

export function recordsIndexHref(prefix: string | null | undefined): string | null {
  return prefix ? `/${encodeURIComponent(prefix)}/databases` : null;
}

export function databaseHref(
  prefix: string | null | undefined,
  dbPath: string | null | undefined,
): string | null {
  if (!prefix || !dbPath) return null;
  const encodedSegments = dbPath
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `/${encodeURIComponent(prefix)}/databases/${encodedSegments}`;
}

export function recordHref(prefix: string | null | undefined, recordId: string): string | null {
  return prefix ? `/${encodeURIComponent(prefix)}/databases/item/${encodeURIComponent(recordId)}` : null;
}

export function humanizePathLeaf(rawPath: string): string {
  const leaf = rawPath.trim().split("/").pop() ?? rawPath.trim();
  const words = leaf
    .split(/[_-\s]+/)
    .map((word) => word.trim())
    .filter(Boolean);
  if (words.length === 0) return "Untitled";
  return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

// ---------------------------------------------------------------------------
// Permission grant normalization
// ---------------------------------------------------------------------------

export const permissionGrantInputSchema = z
  .object({
    principalType: z.enum(["user", "agent", "role"]),
    principalId: z.string().trim().min(1).max(255),
    canRead: z.boolean().optional(),
    canCreate: z.boolean().optional(),
    canUpdate: z.boolean().optional(),
    canDelete: z.boolean().optional(),
    canManageSchema: z.boolean().optional(),
  })
  .strict();

export type NormalizedPermissionGrant = {
  principalType: "user" | "agent" | "role";
  principalId: string;
  canRead: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  canManageSchema: boolean;
};

export function normalizePermissionGrant(
  grant: z.infer<typeof permissionGrantInputSchema>,
): NormalizedPermissionGrant {
  const canManageSchema = grant.canManageSchema ?? false;
  const canCreate = grant.canCreate ?? canManageSchema;
  const canUpdate = grant.canUpdate ?? canManageSchema;
  const canDelete = grant.canDelete ?? canManageSchema;
  const canRead = grant.canRead ?? true;
  return {
    principalType: grant.principalType,
    principalId: grant.principalId,
    canRead,
    canCreate,
    canUpdate,
    canDelete,
    canManageSchema,
  };
}

export function ensureCallerAgentSetupGrant(
  grants: readonly NormalizedPermissionGrant[],
  callerAgentId: string | null | undefined,
  options?: { upgradeExistingToManage?: boolean },
): NormalizedPermissionGrant[] {
  const trimmedAgentId = callerAgentId?.trim();
  if (!trimmedAgentId) return [...grants];
  const existingIndex = grants.findIndex(
    (grant) => grant.principalType === "agent" && grant.principalId.trim() === trimmedAgentId,
  );
  if (existingIndex >= 0) {
    if (!options?.upgradeExistingToManage) {
      return [...grants];
    }
    return grants.map((grant, idx) =>
      idx === existingIndex
        ? {
            ...grant,
            canRead: true,
            canCreate: true,
            canUpdate: true,
            canDelete: true,
            canManageSchema: true,
          }
        : grant,
    );
  }
  return [
    ...grants,
    {
      principalType: "agent",
      principalId: trimmedAgentId,
      canRead: true,
      canCreate: true,
      canUpdate: true,
      canDelete: true,
      canManageSchema: true,
    },
  ];
}

// ---------------------------------------------------------------------------
// Tool input schemas (reusing @paperclipai/shared validators)
// ---------------------------------------------------------------------------

const CREATE_ONLY_COLUMN_FIELDS = [
  "kind",
  "relationTargetDatabase",
  "relationTargetDatabaseId",
  "reverseColumnName",
  "reverseColumnKey",
  "reverseCardinality",
] as const;

export type DatabaseColumnMutation =
  | { mode: "create"; payload: CreateRecordColumnInput }
  | { mode: "update"; column: string; payload: UpdateRecordColumnInput };

export const databaseColumnMutationSchema = z
  .unknown()
  .superRefine((raw, ctx) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      ctx.addIssue({ code: "custom", message: "Column entry must be an object" });
      return;
    }
    const obj = raw as Record<string, unknown>;
    const hasSelector = typeof obj.column === "string" && obj.column.trim().length > 0;
    if (obj.column !== undefined && !hasSelector) {
      ctx.addIssue({
        code: "custom",
        path: ["column"],
        message: "column must be a non-empty existing column key or UUID",
      });
      return;
    }
    const { column: _selector, ...rest } = obj;
    if (hasSelector) {
      const forbidden = CREATE_ONLY_COLUMN_FIELDS.filter((field) => obj[field] !== undefined);
      if (forbidden.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: [forbidden[0]!],
          message: `Column update cannot specify create-only field(s): ${forbidden.join(", ")}. Omit them when column is set.`,
        });
        return;
      }
      const parsed = updateRecordColumnSchema.safeParse(rest);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
        }
      }
      return;
    }
    const parsed = createRecordColumnSchema.safeParse(rest);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
      }
    }
  })
  .transform((raw): DatabaseColumnMutation => {
    const obj = raw as Record<string, unknown>;
    const selector = typeof obj.column === "string" ? obj.column.trim() : "";
    const { column: _selector, ...rest } = obj;
    if (selector.length > 0) {
      return { mode: "update", column: selector, payload: updateRecordColumnSchema.parse(rest) };
    }
    return { mode: "create", payload: createRecordColumnSchema.parse(rest) };
  });

export const databaseViewMutationSchema = z
  .object({
    viewId: z.string().trim().min(1).max(120).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    layout: z.enum(RECORD_VIEW_LAYOUTS).optional(),
    groupByColumn: z.string().trim().min(1).max(120).nullable().optional(),
    groupByColumnId: z.string().trim().min(1).max(120).nullable().optional(),
    filters: z.array(recordFilterClauseSchema).max(50).optional(),
    sorts: z.array(recordSortClauseSchema).max(20).optional(),
    visibleColumnIds: z.array(z.string().trim().min(1).max(120)).max(200).nullable().optional(),
    settings: recordViewSettingsSchema.optional(),
    position: z.number().int().min(0).optional(),
    isDefault: z.boolean().optional(),
  })
  .strict()
  .superRefine((view, ctx) => {
    if (!view.viewId && !view.name) {
      ctx.addIssue({
        code: "custom",
        path: ["name"],
        message: "View name is required when creating a new view (omit viewId)",
      });
    }
    if (view.viewId) {
      const { viewId: _id, ...rest } = view;
      if (Object.keys(rest).length === 0) {
        ctx.addIssue({
          code: "custom",
          message: "At least one view update field is required when viewId is set",
        });
      }
    }
  });

const taskLinkInputSchema = z
  .object({
    issueId: z.string().trim().min(1).max(120),
    relationship: z.enum(RECORD_ISSUE_LINK_RELATIONSHIPS).optional(),
    note: z.string().max(2000).nullable().optional(),
    unlink: z.boolean().optional(),
  })
  .strict();

export const listDatabasesToolInput = z
  .object({
    prefix: z.string().trim().min(1).max(200).optional(),
    search: z.string().trim().min(1).max(200).optional(),
    includeArchived: z.boolean().optional(),
  })
  .strict();

export const getDatabaseToolInput = z
  .object({
    database: z.string().trim().min(1).max(200),
    includeArchivedColumns: z.boolean().optional(),
    includeJsonSchema: z.boolean().optional(),
  })
  .strict();

export const createDatabaseToolInput = z
  .object({
    path: z.string().trim().min(1).max(200),
    name: z.string().trim().min(1).max(200).optional(),
    singularName: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(4000).nullable().optional(),
    instructions: z.string().max(20_000).nullable().optional(),
    icon: z.string().trim().max(80).nullable().optional(),
    columns: z.array(createRecordColumnSchema).max(200).optional(),
    naturalKeyColumns: z.array(z.string().trim().min(1).max(120)).max(16).optional(),
    useTitleInNaturalKey: z.boolean().optional(),
    accessMode: z.enum(RECORD_DATABASE_ACCESS_MODES).optional(),
    permissions: z.array(permissionGrantInputSchema).max(100).optional(),
  })
  .strict();

export const updateDatabaseToolInput = z
  .object({
    database: z.string().trim().min(1).max(200).optional(),
    path: z.string().trim().min(1).max(200).optional(),
    name: z.string().trim().min(1).max(200).optional(),
    singularName: z.string().trim().max(120).nullable().optional(),
    description: z.string().max(4000).nullable().optional(),
    instructions: z.string().max(20_000).nullable().optional(),
    icon: z.string().trim().max(80).nullable().optional(),
    naturalKeyColumns: z.array(z.string().trim().min(1).max(120)).max(16).optional(),
    useTitleInNaturalKey: z.boolean().optional(),
    accessMode: z.enum(RECORD_DATABASE_ACCESS_MODES).optional(),
    archived: z.boolean().optional(),
    columns: z.array(databaseColumnMutationSchema).max(40).optional(),
    views: z.array(databaseViewMutationSchema).max(20).optional(),
    deleteViewIds: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
    permissions: z.array(permissionGrantInputSchema).max(100).optional(),
    renameFolder: renameRecordDatabaseFolderSchema.optional(),
  })
  .strict();

export const queryRecordsToolInput = z
  .object({
    database: z.string().trim().min(1).max(200).optional(),
    taskId: z.string().trim().min(1).max(120).optional(),
    search: z.string().trim().min(1).max(500).optional(),
    filters: z.array(recordFilterClauseSchema).max(50).optional(),
    sorts: z.array(recordSortClauseSchema).max(20).optional(),
    includeBody: z.boolean().optional(),
    includeArchived: z.boolean().optional(),
    limit: z.number().int().min(1).max(200).optional(),
    cursor: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export const getRecordToolInput = z
  .object({
    record: z.string().trim().min(1).max(200),
    database: z.string().trim().min(1).max(200).optional(),
    includeArchived: z.boolean().optional(),
  })
  .strict();

export const upsertRecordToolInput = z
  .object({
    database: z.string().trim().min(1).max(200),
    id: z.string().trim().min(1).max(64).optional(),
    recordKey: z.string().trim().min(1).max(255).optional(),
    title: z.string().trim().min(1).max(500),
    properties: z.record(z.string(), z.unknown()).optional(),
    body: z.string().max(200_000).nullable().optional(),
    externalRef: recordExternalRefSchema.optional(),
    tasks: z.array(taskLinkInputSchema.omit({ unlink: true })).max(50).optional(),
    expectedGeneration: z.number().int().min(1).optional(),
  })
  .strict();

const relationDeltaSchema = z
  .object({
    column: z.string().trim().min(1).max(120),
    add: z.array(z.string().trim().min(1).max(255)).max(200).optional(),
    remove: z.array(z.string().trim().min(1).max(255)).max(200).optional(),
  })
  .strict();

const removeAttachmentSchema = z
  .object({
    assetId: z.string().trim().min(1).max(64),
    column: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

const updateAttachmentMetadataItemSchema = z
  .object({
    attachmentId: z.string().trim().min(1).max(64).optional(),
    assetId: z.string().trim().min(1).max(64).optional(),
    column: z.string().trim().min(1).max(120).optional(),
    metadata: recordAttachmentMetadataSchema,
    merge: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Boolean(value.attachmentId || value.assetId), {
    message: "Specify attachmentId or assetId when updating attachment metadata",
  });

export const updateRecordToolInput = z
  .object({
    record: z.string().trim().min(1).max(200),
    database: z.string().trim().min(1).max(200).optional(),
    title: z.string().trim().min(1).max(500).optional(),
    recordKey: z.string().trim().max(255).nullable().optional(),
    properties: z.record(z.string(), z.unknown()).optional(),
    body: z.string().max(200_000).nullable().optional(),
    externalRef: recordExternalRefSchema.nullable().optional(),
    archived: z.boolean().optional(),
    relations: z.array(relationDeltaSchema).max(40).optional(),
    tasks: z.array(taskLinkInputSchema).max(50).optional(),
    updateAttachments: z.array(updateAttachmentMetadataItemSchema).max(40).optional(),
    removeAttachments: z.array(removeAttachmentSchema).max(40).optional(),
    expectedGeneration: z.number().int().min(1).optional(),
  })
  .strict();

export const attachRecordFileToolInput = z
  .object({
    record: z.string().trim().min(1).max(200),
    database: z.string().trim().min(1).max(200).optional(),
    path: z.string().trim().min(1).max(1000).optional(),
    artifactId: z.string().trim().min(1).max(64).optional(),
    column: z.string().trim().min(1).max(120).optional(),
    contentType: z.string().trim().min(1).max(120).optional(),
    metadata: recordAttachmentMetadataSchema.optional(),
    expectedGeneration: z.number().int().min(1).optional(),
  })
  .strict();

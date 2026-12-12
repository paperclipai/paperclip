import { extname } from "node:path";
import type {
  CompanyRecordDetail,
  CreateRecordColumnInput,
  IssueLinkedRecordSummary,
  ListRecordDatabasesResponse,
  QueryCompanyRecordsResponse,
  RecordColumn,
  RecordDatabaseDetail,
  RecordDatabasePermissionsResponse,
  RecordView,
  RenameRecordDatabaseFolderResponse,
  UpdateRecordColumnInput,
  UploadRecordAttachmentResponse,
  UpsertCompanyRecordResponse,
} from "@paperclipai/shared";
import {
  createRecordColumnSchema,
  RECORD_DATABASE_ACCESS_MODES,
  RECORD_ISSUE_LINK_RELATIONSHIPS,
  RECORD_VIEW_LAYOUTS,
  recordExternalRefSchema,
  recordFilterClauseSchema,
  recordSortClauseSchema,
  recordViewSettingsSchema,
  renameRecordDatabaseFolderSchema,
  updateRecordColumnSchema,
} from "@paperclipai/shared";
import { z } from "zod";
import { badRequest, HttpError } from "../errors.js";
import { fetchPaperclipApi, fetchPaperclipApiMultipart } from "./paperclip-api-loopback.js";

/**
 * Dedicated Native Runner semantic tools for company Record Databases and
 * Records. Every operation routes through the authenticated Paperclip HTTP API
 * using the run's token (and X-Paperclip-Run-Id header), so company isolation,
 * per-database accessMode / grant checks, Zod validators, and activity-log
 * attribution apply identically to direct REST calls.
 */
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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MIME_BY_EXT: Readonly<Record<string, string>> = {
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

function recordDatabasesBasePath(companyId: string, qs = ""): string {
  return `/companies/${encodeURIComponent(companyId)}/record-databases${qs ? `?${qs}` : ""}`;
}

function recordDatabasePath(companyId: string, dbRef: string, subPath = ""): string {
  return `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(dbRef)}${subPath}`;
}

function recordApiPath(companyId: string, recordId: string, subPath = ""): string {
  return `/companies/${encodeURIComponent(companyId)}/records/${encodeURIComponent(recordId)}${subPath}`;
}

function issueRecordsApiPath(issueRef: string): string {
  return `/issues/${encodeURIComponent(issueRef)}/records`;
}

function recordsIndexHref(prefix: string | null | undefined): string | null {
  return prefix ? `/${encodeURIComponent(prefix)}/records` : null;
}

function databaseHref(prefix: string | null | undefined, dbPath: string | null | undefined): string | null {
  if (!prefix || !dbPath) return null;
  const encodedSegments = dbPath
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `/${encodeURIComponent(prefix)}/records/${encodedSegments}`;
}

function recordHref(prefix: string | null | undefined, recordId: string): string | null {
  return prefix ? `/${encodeURIComponent(prefix)}/records/item/${encodeURIComponent(recordId)}` : null;
}

function humanizePathLeaf(rawPath: string): string {
  const leaf = rawPath.trim().split("/").pop() ?? rawPath.trim();
  const words = leaf
    .split(/[_-\s]+/)
    .map((word) => word.trim())
    .filter(Boolean);
  if (words.length === 0) return "Untitled";
  return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

function deriveProjectedColumnKey(name: string): string {
  const raw = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!raw) return "column";
  return (/^[a-z]/.test(raw) ? raw : `col_${raw}`).slice(0, 64);
}

// ---------------------------------------------------------------------------
// Tool input schemas (reusing @paperclipai/shared validators)
// ---------------------------------------------------------------------------

const permissionGrantInputSchema = z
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

type NormalizedPermissionGrant = {
  principalType: "user" | "agent" | "role";
  principalId: string;
  canRead: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  canManageSchema: boolean;
};

function normalizePermissionGrant(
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

function ensureCallerAgentSetupGrant(
  grants: readonly NormalizedPermissionGrant[],
  callerAgentId: string | null | undefined,
): NormalizedPermissionGrant[] {
  const trimmedAgentId = callerAgentId?.trim();
  if (!trimmedAgentId) return [...grants];
  const alreadyListed = grants.some(
    (grant) => grant.principalType === "agent" && grant.principalId.trim() === trimmedAgentId,
  );
  if (alreadyListed) return [...grants];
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

const CREATE_ONLY_COLUMN_FIELDS = [
  "kind",
  "relationTargetDatabase",
  "relationTargetDatabaseId",
  "reverseColumnName",
  "reverseColumnKey",
  "reverseCardinality",
] as const;

type DatabaseColumnMutation =
  | { mode: "create"; payload: CreateRecordColumnInput }
  | { mode: "update"; column: string; payload: UpdateRecordColumnInput };

const databaseColumnMutationSchema = z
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

const databaseViewMutationSchema = z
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
    expectedGeneration: z.number().int().min(1).optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Loopback callers & shared formatting/resolution helpers
// ---------------------------------------------------------------------------

type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type ApiCall = <T = unknown>(method: HttpMethod, path: string, body?: unknown) => Promise<T>;

export interface RecordToolFileReaderInput {
  path?: string;
  artifactId?: string;
}

export interface RecordToolLoadedFile {
  bytes: Buffer;
  filename: string;
  contentType: string;
}

export interface RecordToolInput {
  name: RecordToolName;
  arguments: unknown;
  apiUrl: string;
  token: string;
  companyId: string;
  issueId: string;
  agentId?: string | null;
  runId?: string | null;
  companyPrefix?: string | null;
  readFile?: (file: RecordToolFileReaderInput) => Promise<RecordToolLoadedFile>;
}

interface RecordToolContext extends RecordToolInput {
  call: ApiCall;
  fetcher: typeof fetch;
}

function createApiCaller(
  input: { apiUrl: string; token: string; runId?: string | null },
  fetcher: typeof fetch,
): ApiCall {
  const headers = input.runId ? { "X-Paperclip-Run-Id": input.runId } : undefined;
  return async <T = unknown>(method: HttpMethod, path: string, body?: unknown): Promise<T> => {
    const response = await fetchPaperclipApi({
      apiUrl: input.apiUrl,
      token: input.token,
      method,
      path,
      body,
      headers,
      fetcher,
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new HttpError(
        response.status,
        typeof result?.error === "string" ? result.error : `Record tool request failed (${response.status})`,
        typeof result?.code === "string" ? { code: result.code } : undefined,
      );
    }
    return result as T;
  };
}

function formatDatabaseDetail(
  detail: RecordDatabaseDetail,
  prefix: string | null | undefined,
  includeJsonSchema = false,
) {
  const { derivedJsonSchema, ...rest } = detail;
  return {
    ...rest,
    ...(includeJsonSchema ? { derivedJsonSchema } : {}),
    href: databaseHref(prefix, detail.path),
  };
}

function formatRecordDetail(detail: CompanyRecordDetail, prefix: string | null | undefined) {
  return {
    ...detail,
    href: recordHref(prefix, detail.id),
    databaseHref: databaseHref(prefix, detail.databasePath),
  };
}

function resolveColumnId(columns: readonly RecordColumn[], colRef: string): string {
  const trimmed = colRef.trim();
  const match = columns.find(
    (col) => col.id === trimmed || col.key.toLowerCase() === trimmed.toLowerCase(),
  );
  return match ? match.id : trimmed;
}

function normalizeViewPayload(
  raw: z.infer<typeof databaseViewMutationSchema>,
  columns: readonly RecordColumn[],
): Record<string, unknown> {
  const { viewId: _viewId, ...payload } = raw;
  const normalized: Record<string, unknown> = { ...payload };
  if (typeof normalized.groupByColumnId === "string" && normalized.groupByColumnId.trim()) {
    normalized.groupByColumnId = resolveColumnId(columns, normalized.groupByColumnId);
  }
  if (Array.isArray(normalized.visibleColumnIds)) {
    normalized.visibleColumnIds = normalized.visibleColumnIds.map((item) =>
      typeof item === "string" ? resolveColumnId(columns, item) : item,
    );
  }
  return normalized;
}

async function fetchRecordByRef(
  call: ApiCall,
  companyId: string,
  recordRef: string,
  databaseRef?: string,
  includeArchived = false,
): Promise<CompanyRecordDetail> {
  const qs = includeArchived ? "?includeArchived=true" : "";
  if (databaseRef) {
    return call<CompanyRecordDetail>(
      "GET",
      recordDatabasePath(companyId, databaseRef, `/records/${encodeURIComponent(recordRef)}${qs}`),
    );
  }
  if (!UUID_RE.test(recordRef)) {
    throw badRequest(
      `Pass database alongside record "${recordRef}" when addressing a record by recordKey, or pass a record UUID.`,
    );
  }
  return call<CompanyRecordDetail>("GET", recordApiPath(companyId, recordRef, qs));
}

async function resolveRecordId(
  call: ApiCall,
  companyId: string,
  recordRef: string,
  databaseRef?: string,
  includeArchived = false,
): Promise<string> {
  if (!databaseRef && UUID_RE.test(recordRef)) {
    return recordRef;
  }
  const detail = await fetchRecordByRef(call, companyId, recordRef, databaseRef, includeArchived);
  return detail.id;
}

// ---------------------------------------------------------------------------
// Per-operation handlers
// ---------------------------------------------------------------------------

async function listRecordDatabases(ctx: RecordToolContext) {
  const parsed = listDatabasesToolInput.parse(ctx.arguments ?? {});
  const params = new URLSearchParams();
  if (parsed.prefix) params.set("prefix", parsed.prefix);
  if (parsed.search) params.set("search", parsed.search);
  if (parsed.includeArchived) params.set("includeArchived", "true");
  const res = await ctx.call<ListRecordDatabasesResponse>(
    "GET",
    recordDatabasesBasePath(ctx.companyId, params.toString()),
  );
  return {
    href: recordsIndexHref(ctx.companyPrefix),
    folders: res.folders,
    databases: res.databases.map((db) => ({
      ...db,
      href: databaseHref(ctx.companyPrefix, db.path),
    })),
  };
}

async function getRecordDatabase(ctx: RecordToolContext) {
  const parsed = getDatabaseToolInput.parse(ctx.arguments ?? {});
  const qs = parsed.includeArchivedColumns ? "?includeArchivedColumns=true" : "";
  const detail = await ctx.call<RecordDatabaseDetail>(
    "GET",
    recordDatabasePath(ctx.companyId, parsed.database, qs),
  );
  return formatDatabaseDetail(detail, ctx.companyPrefix, Boolean(parsed.includeJsonSchema));
}

async function createRecordDatabase(ctx: RecordToolContext) {
  const parsed = createDatabaseToolInput.parse(ctx.arguments ?? {});
  const { permissions, ...createPayload } = parsed;
  const hasGrants = Boolean(permissions && permissions.length > 0);
  if (hasGrants && parsed.accessMode === "company_open") {
    throw badRequest(
      'Set accessMode to "restricted" when specifying permissions, or omit permissions for a company_open database.',
    );
  }
  const effectiveAccessMode = parsed.accessMode ?? (hasGrants ? "restricted" : undefined);

  let detail = await ctx.call<RecordDatabaseDetail>("POST", recordDatabasesBasePath(ctx.companyId), {
    ...createPayload,
    ...(effectiveAccessMode ? { accessMode: effectiveAccessMode } : {}),
    name: createPayload.name ?? humanizePathLeaf(createPayload.path),
  });

  if (permissions && permissions.length > 0) {
    const targetAccessMode = effectiveAccessMode ?? detail.accessMode;
    let normalizedGrants = permissions.map(normalizePermissionGrant);
    if (targetAccessMode === "restricted") {
      normalizedGrants = ensureCallerAgentSetupGrant(
        normalizedGrants,
        ctx.agentId ?? detail.createdByAgentId,
      );
    }
    const appliedPermissions = await ctx.call<RecordDatabasePermissionsResponse>(
      "PUT",
      recordDatabasePath(ctx.companyId, detail.id, "/permissions"),
      {
        accessMode: targetAccessMode,
        permissions: normalizedGrants,
      },
    );
    detail = {
      ...detail,
      accessMode: appliedPermissions.accessMode,
      permissions: appliedPermissions.permissions,
      effectivePermissions: appliedPermissions.effectivePermissions,
    };
  }

  return formatDatabaseDetail(detail, ctx.companyPrefix, false);
}

function prevalidateDatabaseUpdates(
  initialDb: RecordDatabaseDetail,
  parsed: z.infer<typeof updateDatabaseToolInput>,
): void {
  const allExistingCols = [...initialDb.columns, ...(initialDb.archivedColumns ?? [])];
  const activeTokens = new Set<string>();
  for (const col of initialDb.columns) {
    activeTokens.add(col.id.toLowerCase());
    activeTokens.add(col.key.toLowerCase());
  }

  for (const colMut of parsed.columns ?? []) {
    if (colMut.mode === "update") {
      const selector = colMut.column.toLowerCase();
      const matched = allExistingCols.find(
        (col) => col.id.toLowerCase() === selector || col.key.toLowerCase() === selector,
      );
      if (!matched) {
        throw badRequest(`Unknown column "${colMut.column}" on record database "${initialDb.path}".`);
      }
      if (colMut.payload.archived === true) {
        activeTokens.delete(matched.id.toLowerCase());
        activeTokens.delete(matched.key.toLowerCase());
      } else {
        if (colMut.payload.archived === false) {
          activeTokens.add(matched.id.toLowerCase());
          activeTokens.add(matched.key.toLowerCase());
        }
        if (colMut.payload.key) {
          activeTokens.delete(matched.key.toLowerCase());
          activeTokens.add(colMut.payload.key.toLowerCase());
        }
      }
    } else {
      const projectedKey = (colMut.payload.key ?? deriveProjectedColumnKey(colMut.payload.name)).toLowerCase();
      activeTokens.add(projectedKey);
    }
  }

  for (const nk of parsed.naturalKeyColumns ?? []) {
    if (!activeTokens.has(nk.trim().toLowerCase())) {
      throw badRequest(
        `Unknown natural key column "${nk}" on record database "${initialDb.path}".`,
      );
    }
  }

  const existingViewIds = new Set(initialDb.views.map((view) => view.id));
  const deletedViewIds = new Set<string>();
  for (const viewId of parsed.deleteViewIds ?? []) {
    if (!existingViewIds.has(viewId)) {
      throw badRequest(`Unknown view "${viewId}" on record database "${initialDb.path}".`);
    }
    deletedViewIds.add(viewId);
  }

  for (const view of parsed.views ?? []) {
    if (view.viewId) {
      if (!existingViewIds.has(view.viewId)) {
        throw badRequest(`Unknown view "${view.viewId}" on record database "${initialDb.path}".`);
      }
      if (deletedViewIds.has(view.viewId)) {
        throw badRequest(`Cannot update view "${view.viewId}" in the same call that deletes it.`);
      }
    }
    const groupByRef = view.groupByColumnId ?? view.groupByColumn;
    if (typeof groupByRef === "string" && groupByRef.trim()) {
      if (!activeTokens.has(groupByRef.trim().toLowerCase())) {
        throw badRequest(
          `Unknown view group-by column "${groupByRef}" on record database "${initialDb.path}".`,
        );
      }
    }
    for (const colRef of view.visibleColumnIds ?? []) {
      if (!activeTokens.has(colRef.trim().toLowerCase())) {
        throw badRequest(
          `Unknown view visible column "${colRef}" on record database "${initialDb.path}".`,
        );
      }
    }
  }
}

async function updateRecordDatabase(ctx: RecordToolContext) {
  const parsed = updateDatabaseToolInput.parse(ctx.arguments ?? {});
  if (parsed.renameFolder) {
    if (parsed.database) {
      throw badRequest("Use renameFolder by itself, or omit renameFolder when updating a single database.");
    }
    const renamed = await ctx.call<RenameRecordDatabaseFolderResponse>(
      "POST",
      recordDatabasesBasePath(ctx.companyId) + "/folders/rename",
      parsed.renameFolder,
    );
    return { ...renamed, href: recordsIndexHref(ctx.companyPrefix) };
  }
  if (!parsed.database) {
    throw badRequest("database (slash-path or UUID) is required unless renameFolder is specified.");
  }
  if (parsed.permissions && parsed.permissions.length > 0 && parsed.accessMode === "company_open") {
    throw badRequest(
      'Set accessMode to "restricted" when specifying non-empty permissions, or pass permissions: [] when switching to company_open.',
    );
  }

  let dbRef = parsed.database;
  let latestDb: RecordDatabaseDetail | null = null;

  const hasColumnMutations = Boolean(parsed.columns && parsed.columns.length > 0);
  const needsUpfrontValidation =
    parsed.archived !== false &&
    Boolean(
      parsed.columns?.some((c) => c.mode === "update") ||
        parsed.naturalKeyColumns !== undefined ||
        parsed.deleteViewIds?.length ||
        parsed.views?.length ||
        parsed.permissions !== undefined,
    );

  if (needsUpfrontValidation) {
    latestDb = await ctx.call<RecordDatabaseDetail>(
      "GET",
      recordDatabasePath(ctx.companyId, dbRef, "?includeArchivedColumns=true"),
    );
    dbRef = latestDb.id;
    prevalidateDatabaseUpdates(latestDb, parsed);
  }

  // 1. Unarchive and/or move path before column mutations (so restored DBs and new paths are active).
  const preColumnPatch: Record<string, unknown> = {};
  if (parsed.archived === false) preColumnPatch.archived = false;
  if (parsed.path !== undefined) preColumnPatch.path = parsed.path;
  if (!hasColumnMutations) {
    for (const field of [
      "name",
      "singularName",
      "description",
      "instructions",
      "icon",
      "naturalKeyColumns",
      "useTitleInNaturalKey",
    ] as const) {
      if (parsed[field] !== undefined) preColumnPatch[field] = parsed[field];
    }
  }
  if (Object.keys(preColumnPatch).length > 0) {
    latestDb = await ctx.call<RecordDatabaseDetail>(
      "PATCH",
      recordDatabasePath(ctx.companyId, dbRef),
      preColumnPatch,
    );
    dbRef = latestDb.id;
  }

  // 2. Add or update columns while database is active.
  for (const colMut of parsed.columns ?? []) {
    const colRes =
      colMut.mode === "update"
        ? await ctx.call<{ database: RecordDatabaseDetail }>(
            "PATCH",
            recordDatabasePath(ctx.companyId, dbRef, `/columns/${encodeURIComponent(colMut.column)}`),
            colMut.payload,
          )
        : await ctx.call<{ database: RecordDatabaseDetail }>(
            "POST",
            recordDatabasePath(ctx.companyId, dbRef, "/columns"),
            colMut.payload,
          );
    latestDb = colRes.database;
    dbRef = latestDb.id;
  }

  // 3. Apply remaining metadata (including naturalKeyColumns that may reference newly added columns).
  if (hasColumnMutations) {
    const postColumnPatch: Record<string, unknown> = {};
    for (const field of [
      "name",
      "singularName",
      "description",
      "instructions",
      "icon",
      "naturalKeyColumns",
      "useTitleInNaturalKey",
    ] as const) {
      if (parsed[field] !== undefined) postColumnPatch[field] = parsed[field];
    }
    if (Object.keys(postColumnPatch).length > 0) {
      latestDb = await ctx.call<RecordDatabaseDetail>(
        "PATCH",
        recordDatabasePath(ctx.companyId, dbRef),
        postColumnPatch,
      );
      dbRef = latestDb.id;
    }
  }

  // 4. Delete and create/update views (clearing latestDb so deleted views never linger).
  for (const viewId of parsed.deleteViewIds ?? []) {
    await ctx.call("DELETE", recordDatabasePath(ctx.companyId, dbRef, `/views/${encodeURIComponent(viewId)}`));
    latestDb = null;
  }

  if (parsed.views && parsed.views.length > 0) {
    const dbForCols =
      latestDb ??
      (await ctx.call<RecordDatabaseDetail>("GET", recordDatabasePath(ctx.companyId, dbRef)));
    dbRef = dbForCols.id;
    for (const rawView of parsed.views) {
      const viewId = rawView.viewId?.trim() || null;
      const payload = normalizeViewPayload(rawView, dbForCols.columns);
      if (viewId) {
        await ctx.call<RecordView>(
          "PATCH",
          recordDatabasePath(ctx.companyId, dbRef, `/views/${encodeURIComponent(viewId)}`),
          payload,
        );
      } else {
        await ctx.call<RecordView>(
          "POST",
          recordDatabasePath(ctx.companyId, dbRef, "/views"),
          payload,
        );
      }
    }
    latestDb = null;
  }

  // 5. Apply permissions and/or accessMode after schema/view edits (so setup never locks itself out mid-call).
  if (parsed.permissions !== undefined) {
    const currentDb =
      latestDb ??
      (await ctx.call<RecordDatabaseDetail>("GET", recordDatabasePath(ctx.companyId, dbRef)));
    dbRef = currentDb.id;
    const targetAccessMode =
      parsed.accessMode ?? (parsed.permissions.length > 0 ? "restricted" : currentDb.accessMode);
    let normalizedGrants = parsed.permissions.map(normalizePermissionGrant);
    if (currentDb.accessMode !== "restricted" && targetAccessMode === "restricted") {
      normalizedGrants = ensureCallerAgentSetupGrant(normalizedGrants, ctx.agentId);
    }
    const appliedPermissions = await ctx.call<RecordDatabasePermissionsResponse>(
      "PUT",
      recordDatabasePath(ctx.companyId, dbRef, "/permissions"),
      {
        accessMode: targetAccessMode,
        permissions: normalizedGrants,
      },
    );
    latestDb = {
      ...currentDb,
      accessMode: appliedPermissions.accessMode,
      permissions: appliedPermissions.permissions,
      effectivePermissions: appliedPermissions.effectivePermissions,
    };
  } else if (parsed.accessMode !== undefined) {
    latestDb = await ctx.call<RecordDatabaseDetail>(
      "PATCH",
      recordDatabasePath(ctx.companyId, dbRef),
      { accessMode: parsed.accessMode },
    );
    dbRef = latestDb.id;
  }

  // 6. Archive last so earlier column/view/permission routes still see an active database.
  if (parsed.archived === true) {
    latestDb = await ctx.call<RecordDatabaseDetail>(
      "PATCH",
      recordDatabasePath(ctx.companyId, dbRef),
      { archived: true },
    );
    dbRef = latestDb.id;
  }

  const finalDb =
    latestDb ??
    (await ctx.call<RecordDatabaseDetail>("GET", recordDatabasePath(ctx.companyId, dbRef)));
  return formatDatabaseDetail(finalDb, ctx.companyPrefix, false);
}

async function queryRecords(ctx: RecordToolContext) {
  const parsed = queryRecordsToolInput.parse(ctx.arguments ?? {});
  if (!parsed.database) {
    if (parsed.search || parsed.filters?.length || parsed.sorts?.length || parsed.cursor) {
      throw badRequest("database is required when using search, filters, sorts, or cursor pagination.");
    }
    const targetTask = parsed.taskId ?? ctx.issueId;
    const res = await ctx.call<{ records?: IssueLinkedRecordSummary[] } | IssueLinkedRecordSummary[]>(
      "GET",
      issueRecordsApiPath(targetTask),
    );
    const items = Array.isArray(res) ? res : (res.records ?? []);
    return {
      taskId: targetTask,
      records: items.map((entry) => ({
        ...entry,
        href: recordHref(ctx.companyPrefix, entry.record.id),
        databaseHref: databaseHref(ctx.companyPrefix, entry.database.path),
      })),
    };
  }
  if (parsed.taskId) {
    throw badRequest(
      "Pass database to query a Record Database, or omit database and pass taskId to list records linked to a task.",
    );
  }
  const res = await ctx.call<QueryCompanyRecordsResponse>(
    "POST",
    recordDatabasePath(ctx.companyId, parsed.database, "/records/query"),
    {
      ...(parsed.search !== undefined ? { search: parsed.search } : {}),
      ...(parsed.filters !== undefined ? { filters: parsed.filters } : {}),
      ...(parsed.sorts !== undefined ? { sorts: parsed.sorts } : {}),
      ...(parsed.includeBody !== undefined ? { includeBody: parsed.includeBody } : {}),
      ...(parsed.includeArchived !== undefined ? { includeArchived: parsed.includeArchived } : {}),
      ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
      ...(parsed.cursor !== undefined ? { cursor: parsed.cursor } : {}),
    },
  );
  const dbPath =
    res.records[0]?.databasePath ?? (!UUID_RE.test(parsed.database) ? parsed.database : null);
  return {
    databaseHref: databaseHref(ctx.companyPrefix, dbPath),
    nextCursor: res.nextCursor,
    ...(res.totalCount !== undefined ? { totalCount: res.totalCount } : {}),
    records: res.records.map((rec) => ({
      ...rec,
      href: recordHref(ctx.companyPrefix, rec.id),
    })),
  };
}

async function getRecord(ctx: RecordToolContext) {
  const parsed = getRecordToolInput.parse(ctx.arguments ?? {});
  const detail = await fetchRecordByRef(
    ctx.call,
    ctx.companyId,
    parsed.record,
    parsed.database,
    Boolean(parsed.includeArchived),
  );
  return formatRecordDetail(detail, ctx.companyPrefix);
}

async function upsertRecord(ctx: RecordToolContext) {
  const parsed = upsertRecordToolInput.parse(ctx.arguments ?? {});
  const { database, tasks, ...upsertBody } = parsed;
  const res = await ctx.call<UpsertCompanyRecordResponse>(
    "POST",
    recordDatabasePath(ctx.companyId, database, "/records/upsert"),
    upsertBody,
  );
  let latestRecord = res.record;
  for (const taskLink of tasks ?? []) {
    latestRecord = await ctx.call<CompanyRecordDetail>(
      "POST",
      recordApiPath(ctx.companyId, latestRecord.id, "/issues"),
      {
        issueId: taskLink.issueId,
        ...(taskLink.relationship ? { relationship: taskLink.relationship } : {}),
        ...(taskLink.note !== undefined ? { note: taskLink.note } : {}),
      },
    );
  }
  return {
    created: res.created,
    record: formatRecordDetail(latestRecord, ctx.companyPrefix),
  };
}

async function updateRecord(ctx: RecordToolContext) {
  const parsed = updateRecordToolInput.parse(ctx.arguments ?? {});
  const restore = parsed.archived === false;
  const recordId = await resolveRecordId(ctx.call, ctx.companyId, parsed.record, parsed.database, restore);

  let expectedGen = parsed.expectedGeneration;
  let latest: CompanyRecordDetail | null = null;

  const patchPayload: Record<string, unknown> = {};
  for (const field of ["title", "recordKey", "properties", "body", "externalRef", "archived"] as const) {
    if (parsed[field] !== undefined) patchPayload[field] = parsed[field];
  }
  if (Object.keys(patchPayload).length > 0) {
    if (expectedGen !== undefined) patchPayload.expectedGeneration = expectedGen;
    latest = await ctx.call<CompanyRecordDetail>(
      "PATCH",
      recordApiPath(ctx.companyId, recordId),
      patchPayload,
    );
    if (expectedGen !== undefined) expectedGen = latest.generation;
  }

  for (const rel of parsed.relations ?? []) {
    if (rel.add && rel.add.length > 0) {
      latest = await ctx.call<CompanyRecordDetail>(
        "POST",
        recordApiPath(ctx.companyId, recordId, "/relations"),
        {
          column: rel.column,
          targetRecords: rel.add,
          ...(expectedGen !== undefined ? { expectedGeneration: expectedGen } : {}),
        },
      );
      if (expectedGen !== undefined) expectedGen = latest.generation;
    }
    if (rel.remove && rel.remove.length > 0) {
      latest = await ctx.call<CompanyRecordDetail>(
        "DELETE",
        recordApiPath(ctx.companyId, recordId, "/relations"),
        {
          column: rel.column,
          targetRecords: rel.remove,
          ...(expectedGen !== undefined ? { expectedGeneration: expectedGen } : {}),
        },
      );
      if (expectedGen !== undefined) expectedGen = latest.generation;
    }
  }

  for (const task of parsed.tasks ?? []) {
    latest = task.unlink
      ? await ctx.call<CompanyRecordDetail>(
          "DELETE",
          recordApiPath(ctx.companyId, recordId, `/issues/${encodeURIComponent(task.issueId)}`),
        )
      : await ctx.call<CompanyRecordDetail>(
          "POST",
          recordApiPath(ctx.companyId, recordId, "/issues"),
          {
            issueId: task.issueId,
            ...(task.relationship ? { relationship: task.relationship } : {}),
            ...(task.note !== undefined ? { note: task.note } : {}),
          },
        );
  }

  for (const removal of parsed.removeAttachments ?? []) {
    const params = new URLSearchParams();
    if (removal.column) params.set("column", removal.column);
    if (expectedGen !== undefined) params.set("expectedGeneration", String(expectedGen));
    const qs = params.toString();
    latest = await ctx.call<CompanyRecordDetail>(
      "DELETE",
      recordApiPath(
        ctx.companyId,
        recordId,
        `/attachments/${encodeURIComponent(removal.assetId)}${qs ? `?${qs}` : ""}`,
      ),
    );
    if (expectedGen !== undefined) expectedGen = latest.generation;
  }

  const finalDetail =
    latest ?? (await ctx.call<CompanyRecordDetail>("GET", recordApiPath(ctx.companyId, recordId)));
  return formatRecordDetail(finalDetail, ctx.companyPrefix);
}

async function attachRecordFile(ctx: RecordToolContext) {
  const parsed = attachRecordFileToolInput.parse(ctx.arguments ?? {});
  if (Boolean(parsed.path) === Boolean(parsed.artifactId)) {
    throw badRequest("Specify exactly one of path (workspace file) or artifactId (existing company artifact).");
  }
  if (!ctx.readFile) {
    throw badRequest("File uploads are not available in this execution environment.");
  }
  const loaded = await ctx.readFile({
    ...(parsed.path ? { path: parsed.path } : {}),
    ...(parsed.artifactId ? { artifactId: parsed.artifactId } : {}),
  });
  const recordId = await resolveRecordId(ctx.call, ctx.companyId, parsed.record, parsed.database, false);
  const ext = extname(loaded.filename).toLowerCase();
  const contentType =
    parsed.contentType ||
    (loaded.contentType && loaded.contentType !== "application/octet-stream" ? loaded.contentType : undefined) ||
    MIME_BY_EXT[ext] ||
    "application/octet-stream";

  const form = new FormData();
  if (parsed.column) form.set("column", parsed.column);
  if (parsed.expectedGeneration !== undefined) {
    form.set("expectedGeneration", String(parsed.expectedGeneration));
  }
  form.set("file", new Blob([new Uint8Array(loaded.bytes)], { type: contentType }), loaded.filename);

  const response = await fetchPaperclipApiMultipart({
    apiUrl: ctx.apiUrl,
    token: ctx.token,
    path: recordApiPath(ctx.companyId, recordId, "/attachments"),
    form,
    headers: ctx.runId ? { "X-Paperclip-Run-Id": ctx.runId } : undefined,
    fetcher: ctx.fetcher,
  });
  const result = (await response.json().catch(() => ({}))) as UploadRecordAttachmentResponse & {
    error?: string;
    code?: string;
  };
  if (!response.ok) {
    throw new HttpError(
      response.status,
      typeof result?.error === "string" ? result.error : `Record file upload failed (${response.status})`,
      typeof result?.code === "string" ? { code: result.code } : undefined,
    );
  }
  return {
    attachment: result.attachment,
    record: formatRecordDetail(result.record, ctx.companyPrefix),
  };
}

// ---------------------------------------------------------------------------
// Thin operation dispatcher
// ---------------------------------------------------------------------------

export async function callRecordTool(
  input: RecordToolInput,
  fetcher: typeof fetch = fetch,
): Promise<unknown> {
  const ctx: RecordToolContext = {
    ...input,
    call: createApiCaller(input, fetcher),
    fetcher,
  };
  switch (input.name) {
    case "list_record_databases":
      return listRecordDatabases(ctx);
    case "get_record_database":
      return getRecordDatabase(ctx);
    case "create_record_database":
      return createRecordDatabase(ctx);
    case "update_record_database":
      return updateRecordDatabase(ctx);
    case "query_records":
      return queryRecords(ctx);
    case "get_record":
      return getRecord(ctx);
    case "upsert_record":
      return upsertRecord(ctx);
    case "update_record":
      return updateRecord(ctx);
    case "attach_record_file":
      return attachRecordFile(ctx);
  }
}

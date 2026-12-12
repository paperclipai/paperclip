import { extname } from "node:path";
import type {
  CompanyRecordDetail,
  IssueLinkedRecordSummary,
  ListRecordDatabasesResponse,
  QueryCompanyRecordsResponse,
  RecordColumn,
  RecordDatabaseDetail,
  RecordDatabasePermissionsResponse,
  RecordView,
  RenameRecordDatabaseFolderResponse,
  UploadRecordAttachmentResponse,
  UpsertCompanyRecordResponse,
} from "@paperclipai/shared";
import { RECORD_DATABASE_ACCESS_MODES, RECORD_ISSUE_LINK_RELATIONSHIPS } from "@paperclipai/shared";
import { z } from "zod";
import { badRequest, HttpError } from "../errors.js";
import { fetchPaperclipApi } from "./paperclip-api-loopback.js";

/**
 * Dedicated Native Runner semantic tools for company Record Databases and
 * Records. Every call routes through the authenticated Paperclip HTTP API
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

function humanizePathLeaf(rawPath: string): string {
  const leaf = rawPath.trim().split("/").pop() ?? rawPath.trim();
  const words = leaf
    .split(/[_-\s]+/)
    .map((word) => word.trim())
    .filter(Boolean);
  if (words.length === 0) return "Untitled";
  return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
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

const permissionGrantInputSchema = z.object({
  principalType: z.enum(["user", "agent", "role"]),
  principalId: z.string().trim().min(1).max(120),
  canRead: z.boolean().optional(),
  canCreate: z.boolean().optional(),
  canUpdate: z.boolean().optional(),
  canDelete: z.boolean().optional(),
  canManageSchema: z.boolean().optional(),
}).strict();

function normalizePermissionGrant(grant: z.infer<typeof permissionGrantInputSchema>) {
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

const taskLinkInputSchema = z.object({
  issueId: z.string().trim().min(1).max(120),
  relationship: z.enum(RECORD_ISSUE_LINK_RELATIONSHIPS).optional(),
  note: z.string().max(1000).nullable().optional(),
  unlink: z.boolean().optional(),
}).strict();

const listDatabasesToolInput = z.object({
  prefix: z.string().trim().min(1).max(200).optional(),
  search: z.string().trim().min(1).max(200).optional(),
  includeArchived: z.boolean().optional(),
}).strict();

const getDatabaseToolInput = z.object({
  database: z.string().trim().min(1).max(200),
  includeArchivedColumns: z.boolean().optional(),
  includeJsonSchema: z.boolean().optional(),
}).strict();

const createDatabaseToolInput = z.object({
  path: z.string().trim().min(1).max(200),
  name: z.string().trim().min(1).max(160).optional(),
  singularName: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(2000).nullable().optional(),
  instructions: z.string().max(10_000).nullable().optional(),
  icon: z.string().trim().max(80).nullable().optional(),
  columns: z.array(z.record(z.string(), z.unknown())).max(80).optional(),
  naturalKeyColumns: z.array(z.string().trim().min(1).max(120)).max(10).optional(),
  useTitleInNaturalKey: z.boolean().optional(),
  accessMode: z.enum(RECORD_DATABASE_ACCESS_MODES).optional(),
  permissions: z.array(permissionGrantInputSchema).max(100).optional(),
}).strict();

const updateDatabaseToolInput = z.object({
  database: z.string().trim().min(1).max(200).optional(),
  path: z.string().trim().min(1).max(200).optional(),
  name: z.string().trim().min(1).max(160).optional(),
  singularName: z.string().trim().max(120).nullable().optional(),
  description: z.string().max(2000).nullable().optional(),
  instructions: z.string().max(10_000).nullable().optional(),
  icon: z.string().trim().max(80).nullable().optional(),
  naturalKeyColumns: z.array(z.string().trim().min(1).max(120)).max(10).optional(),
  useTitleInNaturalKey: z.boolean().optional(),
  accessMode: z.enum(RECORD_DATABASE_ACCESS_MODES).optional(),
  archived: z.boolean().optional(),
  columns: z.array(z.record(z.string(), z.unknown())).max(40).optional(),
  views: z.array(z.record(z.string(), z.unknown())).max(20).optional(),
  deleteViewIds: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  permissions: z.array(permissionGrantInputSchema).max(100).optional(),
  renameFolder: z.object({
    fromPrefix: z.string().trim().min(1).max(200),
    toPrefix: z.string().trim().min(1).max(200),
  }).strict().optional(),
}).strict();

const queryRecordsToolInput = z.object({
  database: z.string().trim().min(1).max(200).optional(),
  taskId: z.string().trim().min(1).max(120).optional(),
  search: z.string().trim().min(1).max(500).optional(),
  filters: z.array(z.record(z.string(), z.unknown())).max(30).optional(),
  sorts: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  includeBody: z.boolean().optional(),
  includeArchived: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(),
  cursor: z.string().trim().min(1).max(500).optional(),
}).strict();

const getRecordToolInput = z.object({
  record: z.string().trim().min(1).max(200),
  database: z.string().trim().min(1).max(200).optional(),
  includeArchived: z.boolean().optional(),
}).strict();

const externalRefInputSchema = z.object({
  provider: z.string().trim().min(1).max(80),
  objectType: z.string().trim().max(80).nullable().optional(),
  externalId: z.string().trim().min(1).max(300),
  url: z.string().trim().max(2000).nullable().optional(),
}).strict();

const upsertRecordToolInput = z.object({
  database: z.string().trim().min(1).max(200),
  id: z.string().trim().min(1).max(64).optional(),
  recordKey: z.string().trim().min(1).max(160).optional(),
  title: z.string().trim().min(1).max(500),
  properties: z.record(z.string(), z.unknown()).optional(),
  body: z.string().max(200_000).nullable().optional(),
  externalRef: externalRefInputSchema.optional(),
  tasks: z.array(taskLinkInputSchema.omit({ unlink: true })).max(50).optional(),
  expectedGeneration: z.number().int().min(1).optional(),
}).strict();

const relationDeltaSchema = z.object({
  column: z.string().trim().min(1).max(120),
  add: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
  remove: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
}).strict();

const removeAttachmentSchema = z.object({
  assetId: z.string().trim().min(1).max(64),
  column: z.string().trim().min(1).max(120).optional(),
}).strict();

const updateRecordToolInput = z.object({
  record: z.string().trim().min(1).max(200),
  database: z.string().trim().min(1).max(200).optional(),
  title: z.string().trim().min(1).max(500).optional(),
  recordKey: z.string().trim().max(160).nullable().optional(),
  properties: z.record(z.string(), z.unknown()).optional(),
  body: z.string().max(200_000).nullable().optional(),
  externalRef: externalRefInputSchema.nullable().optional(),
  archived: z.boolean().optional(),
  relations: z.array(relationDeltaSchema).max(40).optional(),
  tasks: z.array(taskLinkInputSchema).max(50).optional(),
  removeAttachments: z.array(removeAttachmentSchema).max(40).optional(),
  expectedGeneration: z.number().int().min(1).optional(),
}).strict();

const attachRecordFileToolInput = z.object({
  record: z.string().trim().min(1).max(200),
  database: z.string().trim().min(1).max(200).optional(),
  path: z.string().trim().min(1).max(1000).optional(),
  artifactId: z.string().trim().min(1).max(64).optional(),
  column: z.string().trim().min(1).max(120).optional(),
  contentType: z.string().trim().min(1).max(120).optional(),
  expectedGeneration: z.number().int().min(1).optional(),
}).strict();

type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type ApiCall = <T = unknown>(method: HttpMethod, path: string, body?: unknown) => Promise<T>;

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
  raw: Record<string, unknown>,
  columns: readonly RecordColumn[],
): Record<string, unknown> {
  const payload = { ...raw };
  delete payload.viewId;
  if (typeof payload.groupByColumnId === "string" && payload.groupByColumnId.trim()) {
    payload.groupByColumnId = resolveColumnId(columns, payload.groupByColumnId);
  }
  if (Array.isArray(payload.visibleColumnIds)) {
    payload.visibleColumnIds = payload.visibleColumnIds.map((item) =>
      typeof item === "string" ? resolveColumnId(columns, item) : item,
    );
  }
  return payload;
}

async function resolveRecordId(
  call: ApiCall,
  companyId: string,
  recordRef: string,
  databaseRef?: string,
  includeArchived = false,
): Promise<string> {
  const qs = includeArchived ? "?includeArchived=true" : "";
  if (databaseRef) {
    const detail = await call<CompanyRecordDetail>(
      "GET",
      `/companies/${encodeURIComponent(companyId)}/record-databases/${encodeURIComponent(databaseRef)}/records/${encodeURIComponent(recordRef)}${qs}`,
    );
    return detail.id;
  }
  if (!UUID_RE.test(recordRef)) {
    throw badRequest(
      `Pass database alongside record "${recordRef}" when addressing a record by recordKey, or pass a record UUID.`,
    );
  }
  return recordRef;
}

export interface RecordToolFileReaderInput {
  path?: string;
  artifactId?: string;
}

export interface RecordToolLoadedFile {
  bytes: Buffer;
  filename: string;
  contentType: string;
}

export async function callRecordTool(
  input: {
    name: RecordToolName;
    arguments: unknown;
    apiUrl: string;
    token: string;
    companyId: string;
    issueId: string;
    runId?: string | null;
    companyPrefix?: string | null;
    readFile?: (file: RecordToolFileReaderInput) => Promise<RecordToolLoadedFile>;
  },
  fetcher: typeof fetch = fetch,
): Promise<unknown> {
  const call = createApiCaller(input, fetcher);
  const cid = encodeURIComponent(input.companyId);
  const prefix = input.companyPrefix;

  switch (input.name) {
    case "list_record_databases": {
      const parsed = listDatabasesToolInput.parse(input.arguments ?? {});
      const params = new URLSearchParams();
      if (parsed.prefix) params.set("prefix", parsed.prefix);
      if (parsed.search) params.set("search", parsed.search);
      if (parsed.includeArchived) params.set("includeArchived", "true");
      const qs = params.toString();
      const res = await call<ListRecordDatabasesResponse>(
        "GET",
        `/companies/${cid}/record-databases${qs ? `?${qs}` : ""}`,
      );
      return {
        href: recordsIndexHref(prefix),
        folders: res.folders,
        databases: res.databases.map((db) => ({
          ...db,
          href: databaseHref(prefix, db.path),
        })),
      };
    }

    case "get_record_database": {
      const parsed = getDatabaseToolInput.parse(input.arguments ?? {});
      const qs = parsed.includeArchivedColumns ? "?includeArchivedColumns=true" : "";
      const detail = await call<RecordDatabaseDetail>(
        "GET",
        `/companies/${cid}/record-databases/${encodeURIComponent(parsed.database)}${qs}`,
      );
      return formatDatabaseDetail(detail, prefix, Boolean(parsed.includeJsonSchema));
    }

    case "create_record_database": {
      const parsed = createDatabaseToolInput.parse(input.arguments ?? {});
      const { permissions, ...createPayload } = parsed;
      let detail = await call<RecordDatabaseDetail>("POST", `/companies/${cid}/record-databases`, {
        ...createPayload,
        name: createPayload.name ?? humanizePathLeaf(createPayload.path),
      });
      let appliedPermissions: RecordDatabasePermissionsResponse | undefined;
      if (permissions && permissions.length > 0) {
        appliedPermissions = await call<RecordDatabasePermissionsResponse>(
          "PUT",
          `/companies/${cid}/record-databases/${encodeURIComponent(detail.id)}/permissions`,
          {
            accessMode: parsed.accessMode ?? detail.accessMode,
            permissions: permissions.map(normalizePermissionGrant),
          },
        );
        detail = await call<RecordDatabaseDetail>(
          "GET",
          `/companies/${cid}/record-databases/${encodeURIComponent(detail.id)}`,
        );
      }
      return {
        ...formatDatabaseDetail(detail, prefix, false),
        ...(appliedPermissions ? { permissions: appliedPermissions.permissions } : {}),
      };
    }

    case "update_record_database": {
      const parsed = updateDatabaseToolInput.parse(input.arguments ?? {});
      if (parsed.renameFolder) {
        if (parsed.database) {
          throw badRequest("Use renameFolder by itself, or omit renameFolder when updating a single database.");
        }
        const renamed = await call<RenameRecordDatabaseFolderResponse>(
          "POST",
          `/companies/${cid}/record-databases/folders/rename`,
          parsed.renameFolder,
        );
        return { ...renamed, href: recordsIndexHref(prefix) };
      }
      if (!parsed.database) {
        throw badRequest("database (slash-path or UUID) is required unless renameFolder is specified.");
      }

      let dbRef = parsed.database;
      const metaPatch: Record<string, unknown> = {};
      for (const field of [
        "path", "name", "singularName", "description", "instructions",
        "icon", "naturalKeyColumns", "useTitleInNaturalKey", "accessMode", "archived",
      ] as const) {
        if (parsed[field] !== undefined) metaPatch[field] = parsed[field];
      }

      let latestDb: RecordDatabaseDetail | null = null;
      if (Object.keys(metaPatch).length > 0) {
        latestDb = await call<RecordDatabaseDetail>(
          "PATCH",
          `/companies/${cid}/record-databases/${encodeURIComponent(dbRef)}`,
          metaPatch,
        );
        dbRef = latestDb.id;
      }

      for (const rawCol of parsed.columns ?? []) {
        const targetCol = typeof rawCol.column === "string" && rawCol.column.trim() ? rawCol.column.trim() : null;
        const colPayload = { ...rawCol };
        delete colPayload.column;
        const colRes = targetCol
          ? await call<{ database: RecordDatabaseDetail }>(
              "PATCH",
              `/companies/${cid}/record-databases/${encodeURIComponent(dbRef)}/columns/${encodeURIComponent(targetCol)}`,
              colPayload,
            )
          : await call<{ database: RecordDatabaseDetail }>(
              "POST",
              `/companies/${cid}/record-databases/${encodeURIComponent(dbRef)}/columns`,
              colPayload,
            );
        latestDb = colRes.database;
        dbRef = latestDb.id;
      }

      for (const viewId of parsed.deleteViewIds ?? []) {
        await call("DELETE", `/companies/${cid}/record-databases/${encodeURIComponent(dbRef)}/views/${encodeURIComponent(viewId)}`);
      }

      if (parsed.views && parsed.views.length > 0) {
        const dbForCols =
          latestDb ??
          (await call<RecordDatabaseDetail>("GET", `/companies/${cid}/record-databases/${encodeURIComponent(dbRef)}`));
        dbRef = dbForCols.id;
        for (const rawView of parsed.views) {
          const viewId = typeof rawView.viewId === "string" && rawView.viewId.trim() ? rawView.viewId.trim() : null;
          const payload = normalizeViewPayload(rawView, dbForCols.columns);
          if (viewId) {
            await call<RecordView>(
              "PATCH",
              `/companies/${cid}/record-databases/${encodeURIComponent(dbRef)}/views/${encodeURIComponent(viewId)}`,
              payload,
            );
          } else {
            await call<RecordView>(
              "POST",
              `/companies/${cid}/record-databases/${encodeURIComponent(dbRef)}/views`,
              payload,
            );
          }
        }
        latestDb = null;
      }

      let appliedPermissions: RecordDatabasePermissionsResponse | undefined;
      if (parsed.permissions !== undefined) {
        const currentDb =
          latestDb ??
          (await call<RecordDatabaseDetail>("GET", `/companies/${cid}/record-databases/${encodeURIComponent(dbRef)}`));
        dbRef = currentDb.id;
        appliedPermissions = await call<RecordDatabasePermissionsResponse>(
          "PUT",
          `/companies/${cid}/record-databases/${encodeURIComponent(dbRef)}/permissions`,
          {
            accessMode: parsed.accessMode ?? currentDb.accessMode,
            permissions: parsed.permissions.map(normalizePermissionGrant),
          },
        );
        latestDb = null;
      }

      const finalDb =
        latestDb ??
        (await call<RecordDatabaseDetail>("GET", `/companies/${cid}/record-databases/${encodeURIComponent(dbRef)}`));
      return {
        ...formatDatabaseDetail(finalDb, prefix, false),
        ...(appliedPermissions ? { permissions: appliedPermissions.permissions } : {}),
      };
    }

    case "query_records": {
      const parsed = queryRecordsToolInput.parse(input.arguments ?? {});
      if (!parsed.database) {
        if (parsed.search || parsed.filters?.length || parsed.sorts?.length || parsed.cursor) {
          throw badRequest("database is required when using search, filters, sorts, or cursor pagination.");
        }
        const targetTask = parsed.taskId ?? input.issueId;
        const res = await call<{ records?: IssueLinkedRecordSummary[] } | IssueLinkedRecordSummary[]>(
          "GET",
          `/issues/${encodeURIComponent(targetTask)}/records`,
        );
        const items = Array.isArray(res) ? res : (res.records ?? []);
        return {
          taskId: targetTask,
          records: items.map((entry) => ({
            ...entry,
            href: recordHref(prefix, entry.record.id),
            databaseHref: databaseHref(prefix, entry.database.path),
          })),
        };
      }
      if (parsed.taskId) {
        throw badRequest("Pass database to query a Record Database, or omit database and pass taskId to list records linked to a task.");
      }
      const res = await call<QueryCompanyRecordsResponse>(
        "POST",
        `/companies/${cid}/record-databases/${encodeURIComponent(parsed.database)}/records/query`,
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
        res.records[0]?.databasePath ??
        (!UUID_RE.test(parsed.database) ? parsed.database : null);
      return {
        databaseHref: databaseHref(prefix, dbPath),
        nextCursor: res.nextCursor,
        ...(res.totalCount !== undefined ? { totalCount: res.totalCount } : {}),
        records: res.records.map((rec) => ({
          ...rec,
          href: recordHref(prefix, rec.id),
        })),
      };
    }

    case "get_record": {
      const parsed = getRecordToolInput.parse(input.arguments ?? {});
      const qs = parsed.includeArchived ? "?includeArchived=true" : "";
      const detail = parsed.database
        ? await call<CompanyRecordDetail>(
            "GET",
            `/companies/${cid}/record-databases/${encodeURIComponent(parsed.database)}/records/${encodeURIComponent(parsed.record)}${qs}`,
          )
        : await (async () => {
            if (!UUID_RE.test(parsed.record)) {
              throw badRequest(
                `Pass database alongside record "${parsed.record}" when reading by recordKey, or pass a record UUID.`,
              );
            }
            return call<CompanyRecordDetail>(
              "GET",
              `/companies/${cid}/records/${encodeURIComponent(parsed.record)}${qs}`,
            );
          })();
      return formatRecordDetail(detail, prefix);
    }

    case "upsert_record": {
      const parsed = upsertRecordToolInput.parse(input.arguments ?? {});
      const { database, tasks, ...upsertBody } = parsed;
      const res = await call<UpsertCompanyRecordResponse>(
        "POST",
        `/companies/${cid}/record-databases/${encodeURIComponent(database)}/records/upsert`,
        upsertBody,
      );
      let latestRecord = res.record;
      for (const taskLink of tasks ?? []) {
        latestRecord = await call<CompanyRecordDetail>(
          "POST",
          `/companies/${cid}/records/${encodeURIComponent(latestRecord.id)}/issues`,
          {
            issueId: taskLink.issueId,
            ...(taskLink.relationship ? { relationship: taskLink.relationship } : {}),
            ...(taskLink.note !== undefined ? { note: taskLink.note } : {}),
          },
        );
      }
      return {
        created: res.created,
        record: formatRecordDetail(latestRecord, prefix),
      };
    }

    case "update_record": {
      const parsed = updateRecordToolInput.parse(input.arguments ?? {});
      const restore = parsed.archived === false;
      const recordId = await resolveRecordId(call, input.companyId, parsed.record, parsed.database, restore);

      let expectedGen = parsed.expectedGeneration;
      let latest: CompanyRecordDetail | null = null;

      const patchPayload: Record<string, unknown> = {};
      for (const field of ["title", "recordKey", "properties", "body", "externalRef", "archived"] as const) {
        if (parsed[field] !== undefined) patchPayload[field] = parsed[field];
      }
      if (Object.keys(patchPayload).length > 0) {
        if (expectedGen !== undefined) patchPayload.expectedGeneration = expectedGen;
        latest = await call<CompanyRecordDetail>(
          "PATCH",
          `/companies/${cid}/records/${encodeURIComponent(recordId)}`,
          patchPayload,
        );
        if (expectedGen !== undefined) expectedGen = latest.generation;
      }

      for (const rel of parsed.relations ?? []) {
        if (rel.add && rel.add.length > 0) {
          latest = await call<CompanyRecordDetail>(
            "POST",
            `/companies/${cid}/records/${encodeURIComponent(recordId)}/relations`,
            {
              column: rel.column,
              targetRecords: rel.add,
              ...(expectedGen !== undefined ? { expectedGeneration: expectedGen } : {}),
            },
          );
          if (expectedGen !== undefined) expectedGen = latest.generation;
        }
        if (rel.remove && rel.remove.length > 0) {
          latest = await call<CompanyRecordDetail>(
            "DELETE",
            `/companies/${cid}/records/${encodeURIComponent(recordId)}/relations`,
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
          ? await call<CompanyRecordDetail>(
              "DELETE",
              `/companies/${cid}/records/${encodeURIComponent(recordId)}/issues/${encodeURIComponent(task.issueId)}`,
            )
          : await call<CompanyRecordDetail>(
              "POST",
              `/companies/${cid}/records/${encodeURIComponent(recordId)}/issues`,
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
        latest = await call<CompanyRecordDetail>(
          "DELETE",
          `/companies/${cid}/records/${encodeURIComponent(recordId)}/attachments/${encodeURIComponent(removal.assetId)}${qs ? `?${qs}` : ""}`,
        );
        if (expectedGen !== undefined) expectedGen = latest.generation;
      }

      const finalDetail =
        latest ??
        (await call<CompanyRecordDetail>("GET", `/companies/${cid}/records/${encodeURIComponent(recordId)}`));
      return formatRecordDetail(finalDetail, prefix);
    }

    case "attach_record_file": {
      const parsed = attachRecordFileToolInput.parse(input.arguments ?? {});
      if (Boolean(parsed.path) === Boolean(parsed.artifactId)) {
        throw badRequest("Specify exactly one of path (workspace file) or artifactId (existing company asset).");
      }
      if (!input.readFile) {
        throw badRequest("File uploads are not available in this execution environment.");
      }
      const loaded = await input.readFile({
        ...(parsed.path ? { path: parsed.path } : {}),
        ...(parsed.artifactId ? { artifactId: parsed.artifactId } : {}),
      });
      const recordId = await resolveRecordId(call, input.companyId, parsed.record, parsed.database, false);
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

      const base = `${input.apiUrl.replace(/\/+$/, "").replace(/\/api$/, "")}/api`;
      const response = await fetcher(`${base}/companies/${cid}/records/${encodeURIComponent(recordId)}/attachments`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${input.token}`,
          ...(input.runId ? { "X-Paperclip-Run-Id": input.runId } : {}),
        },
        body: form,
        signal: AbortSignal.timeout(60_000),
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
        record: formatRecordDetail(result.record, prefix),
      };
    }
  }
}

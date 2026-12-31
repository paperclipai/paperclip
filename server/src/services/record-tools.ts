import { openAsBlob } from "node:fs";
import { extname } from "node:path";
import {
  slugifyRecordColumnKey,
  type CompanyRecordDetail,
  type IssueLinkedRecordSummary,
  type ListRecordDatabasesResponse,
  type QueryCompanyRecordsResponse,
  type RecordColumn,
  type RecordDatabaseDetail,
  type RecordDatabasePermissionsResponse,
  type RecordView,
  type RenameRecordDatabaseFolderResponse,
  type UploadRecordAttachmentResponse,
  type UpsertCompanyRecordResponse,
} from "@paperclipai/shared";
import type { z } from "zod";
import { badRequest, HttpError } from "../errors.js";
import { fetchPaperclipApi, fetchPaperclipApiMultipart } from "./paperclip-api-loopback.js";
import { deriveUniqueColumnKey, evaluateEffectivePermissions } from "./records/common.js";
import {
  attachRecordFileToolInput,
  createDatabaseToolInput,
  databaseHref,
  databaseViewMutationSchema,
  ensureCallerAgentSetupGrant,
  getDatabaseToolInput,
  getRecordToolInput,
  humanizePathLeaf,
  isRecordTool,
  issueRecordsApiPath,
  listDatabasesToolInput,
  normalizePermissionGrant,
  queryRecordsToolInput,
  RECORD_TOOL_MIME_BY_EXT,
  RECORD_TOOL_NAMES,
  RECORD_TOOL_UUID_RE,
  recordApiPath,
  recordDatabasePath,
  recordDatabasesBasePath,
  recordHref,
  recordsIndexHref,
  updateDatabaseToolInput,
  updateRecordToolInput,
  upsertRecordToolInput,
  type RecordToolName,
} from "./record-tools-schemas.js";

export {
  attachRecordFileToolInput,
  createDatabaseToolInput,
  getDatabaseToolInput,
  getRecordToolInput,
  isRecordTool,
  listDatabasesToolInput,
  queryRecordsToolInput,
  RECORD_TOOL_NAMES,
  updateDatabaseToolInput,
  updateRecordToolInput,
  upsertRecordToolInput,
  type RecordToolName,
};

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

export interface RecordToolStreamedFile {
  filePath: string;
  filename: string;
  contentType: string;
  spoolLeaseToken?: string;
  cleanup: () => Promise<void>;
}

export interface RecordToolInput {
  name: RecordToolName;
  arguments: unknown;
  apiUrl: string;
  token: string;
  companyId: string;
  issueId: string;
  agentId?: string | null;
  agentRole?: string | null;
  runId?: string | null;
  companyPrefix?: string | null;
  readFile?: (file: RecordToolFileReaderInput) => Promise<RecordToolLoadedFile>;
  openFile?: (file: RecordToolFileReaderInput) => Promise<RecordToolStreamedFile>;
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
  if (!RECORD_TOOL_UUID_RE.test(recordRef)) {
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
  if (!databaseRef && RECORD_TOOL_UUID_RE.test(recordRef)) {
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
  callerAgentId?: string | null,
  callerAgentRole?: string | null,
): void {
  if (parsed.archived === true && parsed.permissions !== undefined && callerAgentId?.trim()) {
    const trimmedAgent = callerAgentId.trim();
    const targetAccessMode =
      parsed.accessMode ?? (parsed.permissions.length > 0 ? "restricted" : initialDb.accessMode);
    let projectedGrants = parsed.permissions.map(normalizePermissionGrant);
    if (initialDb.accessMode !== "restricted" && targetAccessMode === "restricted") {
      projectedGrants = ensureCallerAgentSetupGrant(projectedGrants, trimmedAgent);
    }
    const projectedEffective = evaluateEffectivePermissions(
      {
        actorType: "agent",
        actorId: trimmedAgent,
        userId: null,
        agentId: trimmedAgent,
        agentRole: callerAgentRole ?? null,
      },
      {
        accessMode: targetAccessMode,
        createdByUserId: initialDb.createdByUserId ?? null,
      },
      projectedGrants,
    );
    if (!projectedEffective.manage_schema) {
      throw badRequest(
        "Cannot archive a database and revoke the calling agent's manage_schema permission in the same call.",
      );
    }
  }
  const projectedCols: Array<{ id: string; key: string; archived: boolean }> = [
    ...initialDb.columns.map((col) => ({
      id: col.id.toLowerCase(),
      key: col.key.toLowerCase(),
      archived: false,
    })),
    ...(initialDb.archivedColumns ?? []).map((col) => ({
      id: col.id.toLowerCase(),
      key: col.key.toLowerCase(),
      archived: true,
    })),
  ];

  let projectedCounter = 0;
  for (const colMut of parsed.columns ?? []) {
    if (colMut.mode === "update") {
      const selector = colMut.column.toLowerCase();
      const matched =
        projectedCols.find((col) => !col.archived && (col.id === selector || col.key === selector)) ??
        projectedCols.find((col) => col.id === selector || col.key === selector);
      if (!matched) {
        throw badRequest(`Unknown column "${colMut.column}" on record database "${initialDb.path}".`);
      }
      if (colMut.payload.key) {
        const nextKey = colMut.payload.key.toLowerCase();
        const collides = projectedCols.some(
          (col) => col !== matched && !col.archived && col.key === nextKey,
        );
        if (collides) {
          throw badRequest(
            `Column key "${nextKey}" already exists on record database "${initialDb.path}"; specify a distinct key.`,
          );
        }
        matched.key = nextKey;
      }
      if (colMut.payload.archived !== undefined) {
        matched.archived = colMut.payload.archived;
      }
    } else {
      projectedCounter += 1;
      let projectedKey: string;
      if (colMut.payload.key) {
        projectedKey = colMut.payload.key.toLowerCase();
        if (projectedCols.some((col) => !col.archived && col.key === projectedKey)) {
          throw badRequest(
            `Column key "${projectedKey}" already exists on record database "${initialDb.path}"; specify a distinct explicit key.`,
          );
        }
      } else {
        const activeKeys = new Set(
          projectedCols.filter((col) => !col.archived).map((col) => col.key),
        );
        projectedKey = deriveUniqueColumnKey(
          slugifyRecordColumnKey(colMut.payload.name),
          activeKeys,
        ).toLowerCase();
      }
      projectedCols.push({
        id: `__projected_${projectedCounter}__`,
        key: projectedKey,
        archived: false,
      });
    }
  }

  const activeTokens = new Set<string>();
  for (const col of projectedCols) {
    if (!col.archived) {
      activeTokens.add(col.id);
      activeTokens.add(col.key);
    }
  }

  for (const nk of parsed.naturalKeyColumns ?? []) {
    if (!activeTokens.has(nk.trim().toLowerCase())) {
      throw badRequest(`Unknown natural key column "${nk}" on record database "${initialDb.path}".`);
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
      hasColumnMutations ||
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
    prevalidateDatabaseUpdates(latestDb, parsed, ctx.agentId, ctx.agentRole);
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
    res.records[0]?.databasePath ?? (!RECORD_TOOL_UUID_RE.test(parsed.database) ? parsed.database : null);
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
  // Plain task links (no relationship or note) match the upsert route's own
  // `issueIds` semantics exactly, so link them inside the upsert transaction
  // instead of one extra loopback request and record reload per task.
  const foldTasks =
    Boolean(tasks?.length) &&
    tasks!.every((task) => task.relationship === undefined && task.note === undefined);
  const res = await ctx.call<UpsertCompanyRecordResponse>(
    "POST",
    recordDatabasePath(ctx.companyId, database, "/records/upsert"),
    foldTasks ? { ...upsertBody, issueIds: tasks!.map((task) => task.issueId) } : upsertBody,
  );
  let latestRecord = res.record;
  for (const taskLink of foldTasks ? [] : (tasks ?? [])) {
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

/**
 * Expresses the `add` half of `update_record` relation deltas as relation patch
 * objects (`{ add }`) in the PATCH properties, so the record route applies the
 * field patch and the links in one transaction and one loopback request
 * instead of one request (and full record reload) per delta.
 *
 * Removals stay on the dedicated relation endpoint, after the PATCH, exactly
 * as before: that endpoint also re-evaluates requirements that watch the
 * unlinked targets, and running removals after additions keeps the previous
 * add-then-remove outcome when an add and a remove name the same record
 * through different references.
 *
 * Returns null, keeping every relation request sequential, when folding could
 * change the outcome: a column named twice, a column also set in
 * `properties`, or a UUID column reference that cannot be matched against
 * key-named properties client-side.
 */
function foldRelationAddsIntoProperties(
  properties: Record<string, unknown> | undefined,
  relations: ReadonlyArray<{ column: string; add?: string[]; remove?: string[] }> | undefined,
): Record<string, unknown> | null {
  const deltas = (relations ?? []).filter(
    (rel) => (rel.add?.length ?? 0) > 0 || (rel.remove?.length ?? 0) > 0,
  );
  if (!deltas.some((rel) => (rel.add?.length ?? 0) > 0)) return null;
  const propertyKeys = Object.keys(properties ?? {}).map((key) => key.trim().toLowerCase());
  const usesUuidRefs =
    propertyKeys.some((key) => RECORD_TOOL_UUID_RE.test(key)) ||
    deltas.some((rel) => RECORD_TOOL_UUID_RE.test(rel.column.trim()));
  if (propertyKeys.length > 0 && usesUuidRefs) return null;
  const seen = new Set<string>(propertyKeys);
  const folded: Record<string, unknown> = { ...(properties ?? {}) };
  for (const rel of deltas) {
    const columnRef = rel.column.trim();
    const normalized = columnRef.toLowerCase();
    if (seen.has(normalized)) return null;
    seen.add(normalized);
    if (!rel.add?.length) continue;
    // Column keys are lowercase slugs; the relation endpoint matches them
    // case-insensitively, while property lookup is exact. UUIDs stay as-is.
    folded[RECORD_TOOL_UUID_RE.test(columnRef) ? columnRef : normalized] = { add: rel.add };
  }
  return folded;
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
  const foldedProperties = foldRelationAddsIntoProperties(parsed.properties, parsed.relations);
  if (foldedProperties) patchPayload.properties = foldedProperties;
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
    if (!foldedProperties && rel.add && rel.add.length > 0) {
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
    // Task links and unlinks bump the record generation too; keep threading it
    // so a later expectedGeneration-guarded step does not conflict with this
    // call's own writes.
    if (expectedGen !== undefined) expectedGen = latest.generation;
  }

  for (const attachmentUpdate of parsed.updateAttachments ?? []) {
    const ref = attachmentUpdate.attachmentId ?? attachmentUpdate.assetId!;
    const result = await ctx.call<{ record: CompanyRecordDetail }>(
      "PATCH",
      recordApiPath(ctx.companyId, recordId, `/attachments/${encodeURIComponent(ref)}`),
      {
        metadata: attachmentUpdate.metadata,
        ...(attachmentUpdate.merge !== undefined ? { merge: attachmentUpdate.merge } : {}),
        ...(attachmentUpdate.column ? { column: attachmentUpdate.column } : {}),
        ...(expectedGen !== undefined ? { expectedGeneration: expectedGen } : {}),
      },
    );
    latest = result.record;
    if (expectedGen !== undefined) expectedGen = latest.generation;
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

const RECORD_ATTACHMENT_UPLOAD_TIMEOUT_MS = 10 * 60_000;

async function attachRecordFile(ctx: RecordToolContext) {
  const parsed = attachRecordFileToolInput.parse(ctx.arguments ?? {});
  if (Boolean(parsed.path) === Boolean(parsed.artifactId)) {
    throw badRequest("Specify exactly one of path (workspace file) or artifactId (existing company artifact).", {
      code: "invalid_attach_record_file_source",
    });
  }
  if (!ctx.openFile && !ctx.readFile) {
    throw badRequest("File uploads are not available in this execution environment.", {
      code: "record_file_upload_unavailable",
    });
  }
  const sourceRef: RecordToolFileReaderInput = {
    ...(parsed.path ? { path: parsed.path } : {}),
    ...(parsed.artifactId ? { artifactId: parsed.artifactId } : {}),
  };

  let cleanup: (() => Promise<void>) | undefined;
  try {
    const recordId = await resolveRecordId(ctx.call, ctx.companyId, parsed.record, parsed.database, false);
    let filename: string;
    let sourceContentType: string | undefined;
    let fileBlob: Blob;
    let spoolLeaseToken: string | undefined;

    if (ctx.openFile) {
      const streamed = await ctx.openFile(sourceRef);
      cleanup = streamed.cleanup;
      filename = streamed.filename;
      sourceContentType = streamed.contentType;
      spoolLeaseToken = streamed.spoolLeaseToken;
      const ext = extname(filename).toLowerCase();
      const contentType =
        parsed.contentType ||
        (sourceContentType && sourceContentType !== "application/octet-stream" ? sourceContentType : undefined) ||
        RECORD_TOOL_MIME_BY_EXT[ext] ||
        "application/octet-stream";
      fileBlob = await openAsBlob(streamed.filePath, { type: contentType });
    } else {
      const loaded = await ctx.readFile!(sourceRef);
      filename = loaded.filename;
      sourceContentType = loaded.contentType;
      const ext = extname(filename).toLowerCase();
      const contentType =
        parsed.contentType ||
        (sourceContentType && sourceContentType !== "application/octet-stream" ? sourceContentType : undefined) ||
        RECORD_TOOL_MIME_BY_EXT[ext] ||
        "application/octet-stream";
      fileBlob = new Blob([new Uint8Array(loaded.bytes)], { type: contentType });
    }

    const form = new FormData();
    if (parsed.column) form.set("column", parsed.column);
    if (parsed.metadata !== undefined) {
      form.set("metadata", JSON.stringify(parsed.metadata));
    }
    if (parsed.expectedGeneration !== undefined) {
      form.set("expectedGeneration", String(parsed.expectedGeneration));
    }
    form.set("file", fileBlob, filename);

    const headers: Record<string, string> = {};
    if (ctx.runId) headers["X-Paperclip-Run-Id"] = ctx.runId;
    if (spoolLeaseToken) headers["X-Paperclip-Spool-Lease"] = spoolLeaseToken;

    const response = await fetchPaperclipApiMultipart({
      apiUrl: ctx.apiUrl,
      token: ctx.token,
      path: recordApiPath(ctx.companyId, recordId, "/attachments"),
      form,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      timeoutMs: RECORD_ATTACHMENT_UPLOAD_TIMEOUT_MS,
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
  } finally {
    await cleanup?.().catch(() => undefined);
  }
}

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

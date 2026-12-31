import type { ZodType } from "zod";
import type { HeadlessIssueView } from "../headless/index.js";
import {
  canonicalizeRecordViewFilters,
  canonicalizeRecordViewSorts,
  computeRecordNaturalKeyHash,
  deriveRecordDatabaseFolders,
  findRecordDatabasePathCollision,
  pruneArchivedColumnsFromRecordView,
} from "../records-schema.js";
import type {
  CompanyRecord,
  IssueLinkedRecordSummary,
  ListRecordDatabasesResponse,
  RecordColumn,
  RecordDatabase,
  RecordDatabaseAccessMode,
  RecordDatabasePermission,
  RecordDatabasePermissionsResponse,
  RecordDocumentSummary,
  RecordExternalRef,
  RecordIssueLinkRelationship,
  RecordSortClause,
  RecordStatusGroup,
  RecordView,
  RenameRecordDatabaseFolderResponse,
} from "../types/records.js";
import {
  createRecordColumnSchema,
  createRecordDatabaseSchema,
  createRecordViewSchema,
  getRecordDatabaseQuerySchema,
  listRecordDatabasesQuerySchema,
  matchesRecordDatabasePrefix,
  normalizeRecordDatabasePath,
  putRecordDatabasePermissionsSchema,
  renameRecordDatabaseFolderSchema,
  updateRecordColumnSchema,
  updateRecordDatabaseSchema,
  updateRecordViewSchema,
} from "../validators/records.js";
import {
  handleDatabaseRecordsSubroute,
  handleRecordItemRoute,
} from "./memory-records-routes.js";
import { createMemoryRecordsState } from "./memory-records-state.js";

export interface MemoryRecordsActor {
  principalType: "local_trusted" | "user" | "agent";
  userId: string | null;
  agentId: string | null;
}

export interface MemoryRecordsContext {
  companyId: string;
  nextUuid: () => string;
  nowIso: () => string;
  findIssue: (idOrIdentifier: string) => HeadlessIssueView | null;
  findAgentRole?: (agentId: string) => string | null;
}

export function compareMemoryRecordSortField(
  a: CompanyRecord,
  b: CompanyRecord,
  dbCols: readonly RecordColumn[],
  sort: RecordSortClause,
): number {
  const col = dbCols.find((c) => c.key === sort.field || c.id === sort.field);
  const getVal = (r: CompanyRecord): unknown => {
    if (sort.field === "position") return r.position;
    if (sort.field === "title") return r.title;
    if (sort.field === "createdAt") return r.createdAt;
    if (sort.field === "updatedAt") return r.updatedAt;
    if (sort.field === "recordKey") return r.recordKey;
    return col ? r.properties[col.key] : r.properties[sort.field];
  };
  const va = getVal(a);
  const vb = getVal(b);
  if (va == null && vb == null) return 0;
  if (va == null) return 1;
  if (vb == null) return -1;
  const cmp =
    typeof va === "number" && typeof vb === "number"
      ? va - vb
      : typeof va === "boolean" && typeof vb === "boolean"
        ? Number(va) - Number(vb)
        : String(va).localeCompare(String(vb));
  return sort.direction === "desc" ? -cmp : cmp;
}

export interface StoredRecordRow {
  id: string;
  companyId: string;
  databaseId: string;
  title: string;
  rawValues: Record<string, unknown>;
  recordKey: string | null;
  naturalKeyHash: string | null;
  document: RecordDocumentSummary | null;
  externalRef: RecordExternalRef | null;
  generation: number;
  position: number;
  createdByUserId: string | null;
  createdByAgentId: string | null;
  updatedByUserId: string | null;
  updatedByAgentId: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StoredRelationEdge {
  id: string;
  canonicalColumnId: string;
  fromRecordId: string;
  toRecordId: string;
  fromPosition: number;
  toPosition: number;
  createdAt: string;
}

export interface StoredIssueLink {
  id: string;
  recordId: string;
  issueId: string;
  relationship: RecordIssueLinkRelationship;
  note: string | null;
  createdAt: string;
}

export function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function errRes(
  status: number,
  error: string,
  message: string,
  extra?: Record<string, unknown>,
): Response {
  return jsonRes({ error, code: error, message, ...(extra ?? {}) }, status);
}

export function parseWithSchema<T>(
  schema: ZodType<T>,
  input: unknown,
): { ok: true; data: T } | { ok: false; response: Response } {
  const parsed = schema.safeParse(input ?? {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const pathPrefix = first && first.path.length > 0 ? `${first.path.join(".")}: ` : "";
    return {
      ok: false,
      response: errRes(
        400,
        "validation_error",
        `${pathPrefix}${first?.message ?? "Invalid request payload"}`,
        { issues: parsed.error.issues },
      ),
    };
  }
  return { ok: true, data: parsed.data };
}

export function slugifyOptionKey(input: string): string {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[^a-z0-9]+|[_-]+$/g, "")
    .slice(0, 64);
  return slug || "option";
}

export function inferStatusGroup(key: string, index: number): RecordStatusGroup {
  if (
    ["not_started", "backlog", "todo", "candidate", "idea", "draft", "queued", "new", "open", "pending"].includes(
      key,
    )
  ) {
    return "not_started";
  }
  if (
    ["done", "won", "published", "completed", "complete", "shipped", "closed", "resolved", "live"].includes(
      key,
    )
  ) {
    return "done";
  }
  if (["cancelled", "canceled", "archived", "dropped", "rejected", "lost"].includes(key)) {
    return "cancelled";
  }
  return index === 0 ? "not_started" : "active";
}

export function externalRefSignature(ref: RecordExternalRef | null | undefined): string | null {
  if (!ref) return null;
  return `${ref.provider}::${ref.objectType ?? ""}::${ref.externalId}`;
}

export interface InMemoryRecordsStore {
  handleRequest: (
    method: string,
    url: URL,
    bodyJson: unknown,
    actor: MemoryRecordsActor,
  ) => Response | null;
}

export function createInMemoryRecordsStore(ctx: MemoryRecordsContext): InMemoryRecordsStore {
  const state = createMemoryRecordsState(ctx);
  const {
    databases,
    columns,
    views,
    permissions,
    records,
    issueLinks,
    activeDatabases,
    findDatabase,
    getDbColumns,
    getDbViews,
    computeEffectivePermissions,
    assertPermission,
    toDatabaseSummary,
    toDatabaseDetail,
    buildColumnConfig,
    addColumnInternal,
    resolveNaturalKeyConfig,
    toCompanyRecord,
  } = state;

  const handleRequest = (
    method: string,
    url: URL,
    bodyJson: unknown,
    actor: MemoryRecordsActor,
  ): Response | null => {
    const pathname = url.pathname;

    // GET /api/issues/:issueId/records
    const issueRecordsMatch = /^\/api\/issues\/([^/]+)\/records$/.exec(pathname);
    if (issueRecordsMatch && method === "GET") {
      const issueRef = decodeURIComponent(issueRecordsMatch[1]!);
      const issue = ctx.findIssue(issueRef);
      if (!issue) return errRes(404, "issue_not_found", `Issue "${issueRef}" not found`);

      const summaries: IssueLinkedRecordSummary[] = [];
      for (const link of issueLinks) {
        if (link.issueId !== issue.id) continue;
        const recRow = records.get(link.recordId);
        if (!recRow || recRow.archivedAt !== null) continue;
        const db = databases.get(recRow.databaseId);
        if (!db || db.archivedAt !== null) continue;
        if (!computeEffectivePermissions(db, actor).read) continue;
        summaries.push({
          linkId: link.id,
          relationship: link.relationship,
          note: link.note,
          createdAt: link.createdAt,
          record: toCompanyRecord(recRow, false, actor),
          database: {
            id: db.id,
            path: db.path,
            name: db.name,
            singularName: db.singularName,
            icon: db.icon,
          },
        });
      }
      return jsonRes({ records: summaries });
    }

    const companyMatch = /^\/api\/companies\/([^/]+)\/(record-databases|records)(?:\/(.*))?$/.exec(
      pathname,
    );
    if (!companyMatch) return null;

    const reqCompanyId = decodeURIComponent(companyMatch[1]!);
    if (reqCompanyId !== ctx.companyId) {
      return errRes(404, "company_not_found", "Company not found");
    }
    const resource = companyMatch[2]!;
    const rest = companyMatch[3] ?? "";

    if (resource === "records") {
      return handleRecordItemRoute(state, rest, method, url, bodyJson, actor);
    }

    // GET /record-databases
    if (rest === "" && method === "GET") {
      const queryObj: Record<string, string> = {};
      url.searchParams.forEach((v, k) => {
        queryObj[k] = v;
      });
      const parsed = parseWithSchema(listRecordDatabasesQuerySchema, queryObj);
      if (!parsed.ok) return parsed.response;
      const { prefix, search, includeArchived } = parsed.data;
      const searchTerm = search?.trim().toLowerCase();

      const visible = [...databases.values()]
        .filter((db) => includeArchived || db.archivedAt === null)
        .filter((db) => computeEffectivePermissions(db, actor).read)
        .filter((db) => (prefix ? matchesRecordDatabasePrefix(db.path, prefix) : true))
        .filter((db) =>
          searchTerm
            ? [db.path, db.name, db.singularName, db.description].some(
                (val) => typeof val === "string" && val.toLowerCase().includes(searchTerm),
              )
            : true,
        )
        .sort((a, b) => a.path.localeCompare(b.path))
        .map(toDatabaseSummary);

      const folders = deriveRecordDatabaseFolders(
        visible
          .filter((db) => db.archivedAt === null)
          .map((db) => ({ path: db.path, recordCount: db.recordCount })),
      );
      const payload: ListRecordDatabasesResponse = { databases: visible, folders };
      return jsonRes(payload);
    }

    // POST /record-databases
    if (rest === "" && method === "POST") {
      const parsed = parseWithSchema(createRecordDatabaseSchema, bodyJson);
      if (!parsed.ok) return parsed.response;
      const input = parsed.data;

      const collision = findRecordDatabasePathCollision(
        activeDatabases().map((d) => d.path),
        input.path,
      );
      if (collision) {
        return errRes(
          409,
          "record_database_path_conflict",
          `Database path "${input.path}" conflicts with existing path "${collision}"`,
        );
      }

      const ts = ctx.nowIso();
      const db: RecordDatabase = {
        id: ctx.nextUuid(),
        companyId: ctx.companyId,
        path: input.path,
        name: input.name,
        singularName: input.singularName ?? null,
        description: input.description ?? null,
        icon: input.icon ?? null,
        instructions: input.instructions ?? null,
        useTitleInNaturalKey: input.useTitleInNaturalKey ?? false,
        naturalKeyColumnIds: [],
        accessMode: input.accessMode ?? "company_open",
        schemaVersion: 1,
        createdByUserId: actor.userId,
        createdByAgentId: actor.agentId,
        archivedAt: null,
        createdAt: ts,
        updatedAt: ts,
      };
      databases.set(db.id, db);
      if (db.accessMode === "restricted" && actor.principalType === "agent" && actor.agentId) {
        permissions.set(db.id, [
          {
            id: ctx.nextUuid(),
            companyId: ctx.companyId,
            databaseId: db.id,
            principalType: "agent",
            principalId: actor.agentId,
            canRead: true,
            canCreate: true,
            canUpdate: true,
            canDelete: true,
            canManageSchema: true,
            createdAt: ts,
            updatedAt: ts,
          },
        ]);
      }

      for (const colInput of input.columns ?? []) {
        const added = addColumnInternal(db, colInput, false, actor);
        if (!added.ok) {
          for (const c of [...columns.values()]) {
            if (
              c.databaseId === db.id ||
              (c.pairedColumnId && columns.get(c.pairedColumnId)?.databaseId === db.id)
            ) {
              columns.delete(c.id);
            }
          }
          databases.delete(db.id);
          return added.response;
        }
      }

      const nk = resolveNaturalKeyConfig(
        db.id,
        input.useTitleInNaturalKey,
        input.naturalKeyColumns,
        input.naturalKeyColumnIds,
        { useTitle: db.useTitleInNaturalKey, colIds: [] },
      );
      if (!nk.ok) {
        for (const c of [...columns.values()]) {
          if (
            c.databaseId === db.id ||
            (c.pairedColumnId && columns.get(c.pairedColumnId)?.databaseId === db.id)
          ) {
            columns.delete(c.id);
          }
        }
        databases.delete(db.id);
        return nk.response;
      }
      db.useTitleInNaturalKey = nk.useTitle;
      db.naturalKeyColumnIds = nk.colIds;

      const tableView: RecordView = {
        id: ctx.nextUuid(),
        companyId: ctx.companyId,
        databaseId: db.id,
        name: "All Records",
        layout: "table",
        groupByColumnId: null,
        filters: [],
        sorts: [],
        visibleColumnIds: null,
        position: 0,
        isDefault: true,
        createdAt: ts,
        updatedAt: ts,
      };
      views.set(tableView.id, tableView);

      const activeDbCols = getDbColumns(db.id, false);
      const firstStatus = activeDbCols.find((c) => c.kind === "status");
      if (firstStatus) {
        const hasImageFilesCol = activeDbCols.some(
          (c) => c.archivedAt == null && c.kind === "files" && c.config?.accept === "images",
        );
        const boardView: RecordView = {
          id: ctx.nextUuid(),
          companyId: ctx.companyId,
          databaseId: db.id,
          name: "By Status",
          layout: "board",
          groupByColumnId: firstStatus.id,
          filters: [],
          sorts: [],
          visibleColumnIds: null,
          settings: hasImageFilesCol ? { cardPreview: "files" } : {},
          position: 1,
          isDefault: false,
          createdAt: ts,
          updatedAt: ts,
        };
        views.set(boardView.id, boardView);
      }

      return jsonRes(toDatabaseDetail(db, actor), 201);
    }

    // POST /record-databases/folders/rename
    if (rest === "folders/rename" && method === "POST") {
      const parsed = parseWithSchema(renameRecordDatabaseFolderSchema, bodyJson);
      if (!parsed.ok) return parsed.response;
      const { fromPrefix, toPrefix } = parsed.data;

      const moving = activeDatabases().filter((d) => d.path.startsWith(`${fromPrefix}/`));
      for (const db of moving) {
        const denied = assertPermission(db, actor, "manage_schema");
        if (denied) return denied;
      }

      const remainingPaths = activeDatabases()
        .filter((d) => !d.path.startsWith(`${fromPrefix}/`))
        .map((d) => d.path);
      const plannedMoves: Array<{ db: RecordDatabase; nextPath: string }> = [];

      for (const db of moving) {
        const rawCandidate = `${toPrefix}${db.path.slice(fromPrefix.length)}`;
        let normalizedPath: string;
        try {
          normalizedPath = normalizeRecordDatabasePath(rawCandidate).path;
        } catch (err) {
          return errRes(
            400,
            "invalid_record_database_path",
            err instanceof Error ? err.message : "Invalid destination path",
          );
        }
        const collision = findRecordDatabasePathCollision(
          [...remainingPaths, ...plannedMoves.map((m) => m.nextPath)],
          normalizedPath,
        );
        if (collision) {
          return errRes(
            409,
            "record_database_path_conflict",
            `Renamed path "${normalizedPath}" conflicts with existing path "${collision}"`,
          );
        }
        plannedMoves.push({ db, nextPath: normalizedPath });
      }

      const ts = ctx.nowIso();
      for (const move of plannedMoves) {
        move.db.path = move.nextPath;
        move.db.updatedAt = ts;
      }

      const resp: RenameRecordDatabaseFolderResponse = {
        fromPrefix,
        toPrefix,
        movedCount: plannedMoves.length,
        databases: plannedMoves.map((m) => toDatabaseSummary(m.db)),
      };
      return jsonRes(resp);
    }

    const segments = rest.split("/");
    const dbRef = decodeURIComponent(segments[0] ?? "");
    const db = findDatabase(dbRef, true);
    if (!db) {
      return errRes(404, "record_database_not_found", `Record database "${dbRef}" not found`);
    }

    // GET /record-databases/:dbRef
    if (segments.length === 1 && method === "GET") {
      const denied = assertPermission(db, actor, "read");
      if (denied) return denied;
      const queryObj: Record<string, string> = {};
      url.searchParams.forEach((v, k) => {
        queryObj[k] = v;
      });
      const parsed = parseWithSchema(getRecordDatabaseQuerySchema, queryObj);
      if (!parsed.ok) return parsed.response;
      return jsonRes(toDatabaseDetail(db, actor, parsed.data.includeArchivedColumns));
    }

    // PATCH /record-databases/:dbRef
    if (segments.length === 1 && method === "PATCH") {
      const denied = assertPermission(db, actor, "manage_schema");
      if (denied) return denied;
      const parsed = parseWithSchema(updateRecordDatabaseSchema, bodyJson);
      if (!parsed.ok) return parsed.response;
      const input = parsed.data;

      if (input.path !== undefined && input.path !== db.path) {
        const collision = findRecordDatabasePathCollision(
          activeDatabases().map((d) => d.path),
          input.path,
          { ignorePath: db.path },
        );
        if (collision) {
          return errRes(
            409,
            "record_database_path_conflict",
            `Database path "${input.path}" conflicts with existing path "${collision}"`,
          );
        }
        db.path = input.path;
      }

      const nk = resolveNaturalKeyConfig(
        db.id,
        input.useTitleInNaturalKey,
        input.naturalKeyColumns,
        input.naturalKeyColumnIds,
        { useTitle: db.useTitleInNaturalKey, colIds: db.naturalKeyColumnIds },
      );
      if (!nk.ok) return nk.response;

      const prevAccessMode = db.accessMode;
      if (input.name !== undefined) db.name = input.name;
      if (input.singularName !== undefined) db.singularName = input.singularName;
      if (input.description !== undefined) db.description = input.description;
      if (input.icon !== undefined) db.icon = input.icon;
      if (input.instructions !== undefined) db.instructions = input.instructions;
      if (input.accessMode !== undefined) db.accessMode = input.accessMode;
      const ts = ctx.nowIso();
      if (
        prevAccessMode !== "restricted" &&
        db.accessMode === "restricted" &&
        actor.principalType === "agent" &&
        actor.agentId
      ) {
        const existingPerms = permissions.get(db.id) ?? [];
        if (
          !existingPerms.some(
            (p) => p.principalType === "agent" && p.principalId === actor.agentId,
          )
        ) {
          permissions.set(db.id, [
            ...existingPerms,
            {
              id: ctx.nextUuid(),
              companyId: ctx.companyId,
              databaseId: db.id,
              principalType: "agent",
              principalId: actor.agentId,
              canRead: true,
              canCreate: true,
              canUpdate: true,
              canDelete: true,
              canManageSchema: true,
              createdAt: ts,
              updatedAt: ts,
            },
          ]);
        }
      }
      if (input.archived !== undefined) {
        db.archivedAt = input.archived ? (db.archivedAt ?? ts) : null;
      }
      db.useTitleInNaturalKey = nk.useTitle;
      db.naturalKeyColumnIds = nk.colIds;
      db.updatedAt = ts;

      const dbCols = getDbColumns(db.id, false);
      for (const rec of records.values()) {
        if (rec.databaseId === db.id && rec.archivedAt === null) {
          rec.naturalKeyHash = computeRecordNaturalKeyHash({
            useTitleInNaturalKey: db.useTitleInNaturalKey,
            naturalKeyColumnIds: db.naturalKeyColumnIds,
            title: rec.title,
            values: rec.rawValues,
            columns: dbCols,
          });
        }
      }
      return jsonRes(toDatabaseDetail(db, actor));
    }

    // POST /record-databases/:dbRef/columns
    if (segments.length === 2 && segments[1] === "columns" && method === "POST") {
      const denied = assertPermission(db, actor, "manage_schema");
      if (denied) return denied;
      const parsed = parseWithSchema(createRecordColumnSchema, bodyJson);
      if (!parsed.ok) return parsed.response;
      const added = addColumnInternal(db, parsed.data, true, actor);
      if (!added.ok) return added.response;
      return jsonRes(
        {
          column: added.column,
          pairedColumn: added.pairedColumn,
          database: toDatabaseDetail(db, actor),
        },
        201,
      );
    }

    // PATCH /record-databases/:dbRef/columns/:colRef
    if (segments.length === 3 && segments[1] === "columns" && method === "PATCH") {
      const denied = assertPermission(db, actor, "manage_schema");
      if (denied) return denied;
      const colRef = decodeURIComponent(segments[2]!);
      const col = [...columns.values()].find(
        (c) => c.databaseId === db.id && (c.id === colRef || c.key === colRef.toLowerCase()),
      );
      if (!col) {
        return errRes(404, "record_column_not_found", `Column "${colRef}" not found`);
      }
      const parsed = parseWithSchema(updateRecordColumnSchema, bodyJson);
      if (!parsed.ok) return parsed.response;
      const input = parsed.data;

      if (input.key !== undefined && input.key !== col.key) {
        const conflict = getDbColumns(db.id, false).find(
          (c) => c.id !== col.id && c.key === input.key,
        );
        if (conflict) {
          return errRes(
            409,
            "record_column_key_conflict",
            `Column key "${input.key}" already exists on database "${db.path}"`,
          );
        }
        col.key = input.key;
      }
      if (input.name !== undefined) col.name = input.name;
      if (input.description !== undefined) col.description = input.description;
      if (input.required !== undefined) col.required = input.required;
      if (input.position !== undefined) col.position = input.position;
      if (input.config !== undefined) {
        col.config = buildColumnConfig(col.kind, input.config, col.config);
      }
      const ts = ctx.nowIso();
      if (input.archived !== undefined) {
        const wasArchived = col.archivedAt !== null;
        const nextArchived = input.archived ? (col.archivedAt ?? ts) : null;
        col.archivedAt = nextArchived;
        const archivedByDb = new Map<string, Array<{ id: string; key: string }>>();
        if (input.archived && !wasArchived) {
          archivedByDb.set(db.id, [{ id: col.id, key: col.key }]);
        }
        if (col.kind === "relation" && col.pairedColumnId) {
          const paired = columns.get(col.pairedColumnId);
          if (paired) {
            const pairedWasArchived = paired.archivedAt !== null;
            paired.archivedAt = nextArchived;
            paired.updatedAt = ts;
            if (input.archived && !pairedWasArchived) {
              const list = archivedByDb.get(paired.databaseId) ?? [];
              list.push({ id: paired.id, key: paired.key });
              archivedByDb.set(paired.databaseId, list);
            }
            const targetDb = databases.get(paired.databaseId);
            if (targetDb && targetDb.id !== db.id) {
              targetDb.schemaVersion += 1;
              targetDb.updatedAt = ts;
            }
          }
        }
        for (const [targetDbId, archivedCols] of archivedByDb.entries()) {
          const remainingCols = getDbColumns(targetDbId, false);
          for (const v of views.values()) {
            if (v.databaseId !== targetDbId) continue;
            const pruned = pruneArchivedColumnsFromRecordView({
              layout: v.layout,
              groupByColumnId: v.groupByColumnId ?? null,
              filters: v.filters,
              sorts: v.sorts,
              visibleColumnIds: v.visibleColumnIds ?? null,
              archivedColumns: archivedCols,
              remainingActiveColumns: remainingCols,
            });
            if (pruned.changed) {
              v.layout = pruned.layout;
              v.groupByColumnId = pruned.groupByColumnId;
              v.filters = pruned.filters;
              v.sorts = pruned.sorts;
              v.visibleColumnIds = pruned.visibleColumnIds;
              v.updatedAt = ts;
            }
          }
        }
      }
      col.updatedAt = ts;
      db.schemaVersion += 1;
      db.updatedAt = ts;

      const hydrated = getDbColumns(db.id, true).find((c) => c.id === col.id) ?? col;
      return jsonRes({
        column: hydrated,
        database: toDatabaseDetail(db, actor, true),
      });
    }

    // Views
    if (segments.length === 2 && segments[1] === "views") {
      if (method === "GET") {
        const denied = assertPermission(db, actor, "read");
        if (denied) return denied;
        return jsonRes({ views: getDbViews(db.id) });
      }
      if (method === "POST") {
        const denied = assertPermission(db, actor, "manage_schema");
        if (denied) return denied;
        const parsed = parseWithSchema(createRecordViewSchema, bodyJson);
        if (!parsed.ok) return parsed.response;
        const input = parsed.data;
        const dbCols = getDbColumns(db.id, false);
        let groupByColumnId: string | null = input.groupByColumnId ?? null;
        if (!groupByColumnId && input.groupByColumn) {
          const found = dbCols.find(
            (c) => c.id === input.groupByColumn || c.key === input.groupByColumn!.toLowerCase(),
          );
          if (!found) {
            return errRes(400, "unknown_column", `Unknown groupByColumn "${input.groupByColumn}"`);
          }
          groupByColumnId = found.id;
        }
        const canonFilters = canonicalizeRecordViewFilters(input.filters ?? [], dbCols);
        if (!canonFilters.ok) {
          return errRes(400, "invalid_view_filter", canonFilters.message);
        }
        const canonSorts = canonicalizeRecordViewSorts(input.sorts ?? [], dbCols);
        if (!canonSorts.ok) {
          return errRes(400, "invalid_view_sort", canonSorts.message);
        }
        const ts = ctx.nowIso();
        const existingViews = [...views.values()].filter((v) => v.databaseId === db.id);
        if (input.isDefault) {
          for (const v of existingViews) v.isDefault = false;
        }
        const hasImageFilesCol = dbCols.some(
          (c) => c.archivedAt == null && c.kind === "files" && c.config?.accept === "images",
        );
        const resolvedSettings =
          input.layout === "board" && input.settings?.cardPreview === undefined && hasImageFilesCol
            ? { ...(input.settings ?? {}), cardPreview: "files" as const }
            : (input.settings ?? {});
        const created: RecordView = {
          id: ctx.nextUuid(),
          companyId: ctx.companyId,
          databaseId: db.id,
          name: input.name,
          layout: input.layout,
          groupByColumnId,
          filters: canonFilters.filters,
          sorts: canonSorts.sorts,
          visibleColumnIds: input.visibleColumnIds ?? null,
          settings: resolvedSettings,
          position: input.position ?? existingViews.length,
          isDefault: input.isDefault ?? false,
          createdAt: ts,
          updatedAt: ts,
        };
        views.set(created.id, created);
        return jsonRes(getDbViews(db.id).find((v) => v.id === created.id) ?? created, 201);
      }
    }

    if (segments.length === 3 && segments[1] === "views") {
      const viewId = decodeURIComponent(segments[2]!);
      const view = views.get(viewId);
      if (!view || view.databaseId !== db.id) {
        return errRes(404, "record_view_not_found", `View "${viewId}" not found`);
      }
      if (method === "PATCH") {
        const denied = assertPermission(db, actor, "manage_schema");
        if (denied) return denied;
        const parsed = parseWithSchema(updateRecordViewSchema, bodyJson);
        if (!parsed.ok) return parsed.response;
        const input = parsed.data;
        const dbCols = getDbColumns(db.id, false);
        if (input.name !== undefined) view.name = input.name;
        if (input.layout !== undefined) view.layout = input.layout;
        if (input.groupByColumnId !== undefined) view.groupByColumnId = input.groupByColumnId;
        if (input.groupByColumn !== undefined) {
          if (input.groupByColumn === null) {
            view.groupByColumnId = null;
          } else {
            const found = dbCols.find(
              (c) => c.id === input.groupByColumn || c.key === input.groupByColumn!.toLowerCase(),
            );
            if (!found) {
              return errRes(400, "unknown_column", `Unknown groupByColumn "${input.groupByColumn}"`);
            }
            view.groupByColumnId = found.id;
          }
        }
        if (input.filters !== undefined) {
          const canonFilters = canonicalizeRecordViewFilters(input.filters, dbCols);
          if (!canonFilters.ok) {
            return errRes(400, "invalid_view_filter", canonFilters.message);
          }
          view.filters = canonFilters.filters;
        }
        if (input.sorts !== undefined) {
          const canonSorts = canonicalizeRecordViewSorts(input.sorts, dbCols);
          if (!canonSorts.ok) {
            return errRes(400, "invalid_view_sort", canonSorts.message);
          }
          view.sorts = canonSorts.sorts;
        }
        if (input.visibleColumnIds !== undefined) view.visibleColumnIds = input.visibleColumnIds;
        if (input.settings !== undefined) {
          view.settings = { ...(view.settings ?? {}), ...input.settings };
        }
        if (input.position !== undefined) view.position = input.position;
        if (input.isDefault !== undefined) {
          if (input.isDefault) {
            for (const v of views.values()) {
              if (v.databaseId === db.id) v.isDefault = false;
            }
          }
          view.isDefault = input.isDefault;
        }
        view.updatedAt = ctx.nowIso();
        return jsonRes(getDbViews(db.id).find((v) => v.id === view.id) ?? view);
      }
      if (method === "DELETE") {
        const denied = assertPermission(db, actor, "manage_schema");
        if (denied) return denied;
        views.delete(view.id);
        return jsonRes({ deleted: true, id: view.id });
      }
    }

    // Permissions
    if (segments.length === 2 && segments[1] === "permissions") {
      if (method === "GET") {
        const denied = assertPermission(db, actor, "read");
        if (denied) return denied;
        const resp: RecordDatabasePermissionsResponse = {
          databaseId: db.id,
          accessMode: db.accessMode,
          permissions: permissions.get(db.id) ?? [],
          effectivePermissions: computeEffectivePermissions(db, actor),
        };
        return jsonRes(resp);
      }
      if (method === "PUT") {
        const denied = assertPermission(db, actor, "manage_schema");
        if (denied) return denied;
        const parsed = parseWithSchema(putRecordDatabasePermissionsSchema, bodyJson);
        if (!parsed.ok) return parsed.response;
        const input = parsed.data;
        const ts = ctx.nowIso();
        const prevAccessMode = db.accessMode;
        if (input.accessMode !== undefined) {
          db.accessMode = input.accessMode as RecordDatabaseAccessMode;
          db.updatedAt = ts;
        }
        const rows: RecordDatabasePermission[] = input.permissions.map((grant) => ({
          id: ctx.nextUuid(),
          companyId: ctx.companyId,
          databaseId: db.id,
          principalType: grant.principalType,
          principalId: grant.principalId,
          canRead: grant.canRead,
          canCreate: grant.canCreate,
          canUpdate: grant.canUpdate,
          canDelete: grant.canDelete,
          canManageSchema: grant.canManageSchema,
          createdAt: ts,
          updatedAt: ts,
        }));
        if (
          prevAccessMode !== "restricted" &&
          db.accessMode === "restricted" &&
          actor.principalType === "agent" &&
          actor.agentId &&
          !rows.some((r) => r.principalType === "agent" && r.principalId === actor.agentId)
        ) {
          rows.push({
            id: ctx.nextUuid(),
            companyId: ctx.companyId,
            databaseId: db.id,
            principalType: "agent",
            principalId: actor.agentId,
            canRead: true,
            canCreate: true,
            canUpdate: true,
            canDelete: true,
            canManageSchema: true,
            createdAt: ts,
            updatedAt: ts,
          });
        }
        permissions.set(db.id, rows);
        const resp: RecordDatabasePermissionsResponse = {
          databaseId: db.id,
          accessMode: db.accessMode,
          permissions: rows,
          effectivePermissions: computeEffectivePermissions(db, actor),
        };
        return jsonRes(resp);
      }
    }

    // Records subroutes
    if (segments.length >= 2 && segments[1] === "records") {
      return handleDatabaseRecordsSubroute(state, db, segments, method, url, bodyJson, actor);
    }

    return null;
  };

  return { handleRequest };
}

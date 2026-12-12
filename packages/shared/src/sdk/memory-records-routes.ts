import {
  classifyRecordAttachmentMediaKind,
  computeRecordNaturalKeyHash,
  mergeNormalizedRecordValues,
  normalizeRecordPropertiesInput,
  type RecordRelationInputOperation,
} from "../records-schema.js";
import type {
  CompanyRecord,
  QueryCompanyRecordsResponse,
  RecordColumn,
  RecordDatabase,
  RecordFilterClause,
  RecordHydratedAttachment,
  RecordPermissionAction,
  RecordSortClause,
} from "../types/records.js";
import {
  createCompanyRecordSchema,
  linkRecordIssueSchema,
  listCompanyRecordsQuerySchema,
  modifyRecordRelationsSchema,
  putRecordDocumentBodySchema,
  queryCompanyRecordsSchema,
  updateCompanyRecordSchema,
  upsertCompanyRecordSchema,
} from "../validators/records.js";
import {
  errRes,
  externalRefSignature,
  jsonRes,
  parseWithSchema,
  type MemoryRecordsActor,
  type StoredRecordRow,
} from "./memory-records.js";
import type { MemoryRecordsState } from "./memory-records-state.js";

function matchesClause(
  rec: CompanyRecord,
  dbCols: readonly RecordColumn[],
  clause: RecordFilterClause,
): boolean {
  const { field, operator, value } = clause;
  const col = dbCols.find((c) => c.key === field || c.id === field);

  let actual: unknown;
  if (field === "title") actual = rec.title;
  else if (field === "recordKey") actual = rec.recordKey;
  else if (field === "createdAt") actual = rec.createdAt;
  else if (field === "updatedAt") actual = rec.updatedAt;
  else if (field === "hasLinkedTasks") actual = (rec.linkedIssueCount ?? 0) > 0;
  else if (col) {
    if (col.kind === "relation") {
      const items = rec.relationsByColumnId?.[col.id] ?? [];
      const tokens = items.flatMap((it) =>
        [it.id, it.recordKey, it.title].filter((x): x is string => Boolean(x)),
      );
      if (operator === "is_empty") return items.length === 0;
      if (operator === "is_not_empty") return items.length > 0;
      const needle = String(value ?? "").toLowerCase();
      const exactMatch = tokens.some((t) => t.toLowerCase() === needle);
      const substrMatch = tokens.some((t) => t.toLowerCase().includes(needle));
      if (operator === "eq") return exactMatch;
      if (operator === "neq") return !exactMatch;
      if (operator === "contains") return substrMatch;
      if (operator === "not_contains") return !substrMatch;
      if (operator === "in" && Array.isArray(value)) {
        return value.some((v) => tokens.some((t) => t.toLowerCase() === String(v).toLowerCase()));
      }
      if (operator === "not_in" && Array.isArray(value)) {
        return !value.some((v) => tokens.some((t) => t.toLowerCase() === String(v).toLowerCase()));
      }
      return false;
    }
    actual = rec.properties[col.key];
  } else {
    actual = rec.properties[field];
  }

  const isEmpty =
    actual === null ||
    actual === undefined ||
    actual === "" ||
    (Array.isArray(actual) && actual.length === 0);
  if (operator === "is_empty") return isEmpty;
  if (operator === "is_not_empty") return !isEmpty;

  if (Array.isArray(actual)) {
    const lowerItems = actual.map((v) => String(v).toLowerCase());
    const needle = String(value ?? "").toLowerCase();
    if (operator === "contains" || operator === "eq") return lowerItems.includes(needle);
    if (operator === "not_contains" || operator === "neq") return !lowerItems.includes(needle);
    if (operator === "in" && Array.isArray(value)) {
      return value.some((v) => lowerItems.includes(String(v).toLowerCase()));
    }
    if (operator === "not_in" && Array.isArray(value)) {
      return !value.some((v) => lowerItems.includes(String(v).toLowerCase()));
    }
    return false;
  }

  const eqMatch = () => {
    if (actual === value) return true;
    if (actual === null || actual === undefined || value === null || value === undefined) return false;
    if (col && (col.kind === "select" || col.kind === "status")) {
      const opt = (col.config.options ?? []).find((o) => o.id === rec.rawValues[col.id]);
      const needle = String(value).toLowerCase();
      if (opt) {
        return (
          opt.id.toLowerCase() === needle ||
          opt.key.toLowerCase() === needle ||
          opt.label.toLowerCase() === needle
        );
      }
    }
    return String(actual).toLowerCase() === String(value).toLowerCase();
  };

  switch (operator) {
    case "eq":
      return eqMatch();
    case "neq":
      return !eqMatch();
    case "contains":
      return actual != null && String(actual).toLowerCase().includes(String(value ?? "").toLowerCase());
    case "not_contains":
      return actual == null || !String(actual).toLowerCase().includes(String(value ?? "").toLowerCase());
    case "in":
      return (
        Array.isArray(value) &&
        actual != null &&
        value.some((item) => String(actual).toLowerCase() === String(item).toLowerCase())
      );
    case "not_in":
      return (
        Array.isArray(value) &&
        (actual == null ||
          !value.some((item) => String(actual).toLowerCase() === String(item).toLowerCase()))
      );
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      if (actual == null || value == null) return false;
      const aNum = typeof actual === "number" ? actual : Number(actual);
      const bNum = typeof value === "number" ? value : Number(value);
      const cmp =
        Number.isFinite(aNum) && Number.isFinite(bNum)
          ? aNum - bNum
          : String(actual).localeCompare(String(value));
      if (operator === "gt") return cmp > 0;
      if (operator === "gte") return cmp >= 0;
      if (operator === "lt") return cmp < 0;
      return cmp <= 0;
    }
  }
}

function compareSortField(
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

export function executeMemoryRecordQuery(input: {
  rows: readonly StoredRecordRow[];
  dbCols: readonly RecordColumn[];
  toCompanyRecord: (row: StoredRecordRow, includeBody: boolean) => CompanyRecord;
  search?: string;
  filters: RecordFilterClause[];
  sorts: RecordSortClause[];
  includeBody: boolean;
  includeArchived: boolean;
  limit: number;
  cursor?: string | null;
}): QueryCompanyRecordsResponse {
  const searchLower = input.search?.trim().toLowerCase() ?? "";
  const effectiveSorts: RecordSortClause[] =
    input.sorts.length > 0 ? input.sorts : [{ field: "position", direction: "asc" }];

  const items = input.rows
    .filter((r) => input.includeArchived || r.archivedAt === null)
    .filter(
      (r) =>
        !searchLower ||
        r.title.toLowerCase().includes(searchLower) ||
        (r.recordKey?.toLowerCase().includes(searchLower) ?? false) ||
        (r.document?.body.toLowerCase().includes(searchLower) ?? false),
    )
    .map((r) => input.toCompanyRecord(r, input.includeBody))
    .filter((rec) => input.filters.every((clause) => matchesClause(rec, input.dbCols, clause)))
    .sort((a, b) => {
      for (const s of effectiveSorts) {
        const cmp = compareSortField(a, b, input.dbCols, s);
        if (cmp !== 0) return cmp;
      }
      return a.position - b.position || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
    });

  const totalCount = items.length;
  const offset = input.cursor ? Math.max(0, Number.parseInt(input.cursor, 10) || 0) : 0;
  return {
    records: items.slice(offset, offset + input.limit),
    nextCursor: offset + input.limit < totalCount ? String(offset + input.limit) : null,
    totalCount,
  };
}

export function handleDatabaseRecordsSubroute(
  state: MemoryRecordsState,
  db: RecordDatabase,
  segments: readonly string[],
  method: string,
  url: URL,
  bodyJson: unknown,
  actor: MemoryRecordsActor,
): Response | null {
  const {
    ctx,
    records,
    getDbColumns,
    countActiveRecords,
    assertPermission,
    toRecordDetail,
    applyRelationOperations,
    applyDocumentWrite,
    linkIssuesToRecord,
    checkUniqueRecordConstraints,
    executeRecordQuery,
  } = state;

  // GET /record-databases/:dbRef/records
  if (segments.length === 2 && method === "GET") {
    const denied = assertPermission(db, actor, "read");
    if (denied) return denied;
    const queryObj: Record<string, string> = {};
    url.searchParams.forEach((v, k) => {
      queryObj[k] = v;
    });
    const parsed = parseWithSchema(listCompanyRecordsQuerySchema, queryObj);
    if (!parsed.ok) return parsed.response;
    const q = parsed.data;
    const filters: RecordFilterClause[] = [];
    if (q.status) {
      const statusCol = getDbColumns(db.id, false).find((c) => c.kind === "status");
      if (statusCol) {
        filters.push({ field: statusCol.key, operator: "eq", value: q.status });
      }
    }
    return jsonRes(
      executeRecordQuery(db, {
        search: q.search ?? q.q,
        filters,
        sorts: [],
        includeBody: q.includeBody,
        includeArchived: q.includeArchived,
        limit: q.limit,
        cursor: q.cursor,
      }),
    );
  }

  // POST /record-databases/:dbRef/records/query
  if (segments.length === 3 && segments[2] === "query" && method === "POST") {
    const denied = assertPermission(db, actor, "read");
    if (denied) return denied;
    const parsed = parseWithSchema(queryCompanyRecordsSchema, bodyJson);
    if (!parsed.ok) return parsed.response;
    return jsonRes(executeRecordQuery(db, parsed.data));
  }

  // POST /record-databases/:dbRef/records
  if (segments.length === 2 && method === "POST") {
    const denied = assertPermission(db, actor, "create");
    if (denied) return denied;
    const parsed = parseWithSchema(createCompanyRecordSchema, bodyJson);
    if (!parsed.ok) return parsed.response;
    const input = parsed.data;
    const allCols = getDbColumns(db.id, true);
    const activeCols = allCols.filter((c) => c.archivedAt === null);

    const norm = normalizeRecordPropertiesInput(allCols, input.properties, {
      mode: "create",
    });
    if (!norm.ok) {
      return errRes(
        400,
        "invalid_record_properties",
        norm.errors[0]?.message ?? "Invalid record properties",
        { errors: norm.errors },
      );
    }

    const nkHash = computeRecordNaturalKeyHash({
      useTitleInNaturalKey: db.useTitleInNaturalKey,
      naturalKeyColumnIds: db.naturalKeyColumnIds,
      title: input.title,
      values: norm.values,
      columns: activeCols,
    });

    const uniqueErr = checkUniqueRecordConstraints(db.id, {
      recordKey: input.recordKey ?? null,
      naturalKeyHash: nkHash,
      externalRef: input.externalRef ?? null,
    });
    if (uniqueErr) return uniqueErr;

    const ts = ctx.nowIso();
    const row: StoredRecordRow = {
      id: ctx.nextUuid(),
      companyId: ctx.companyId,
      databaseId: db.id,
      title: input.title,
      rawValues: norm.values,
      recordKey: input.recordKey ?? null,
      naturalKeyHash: nkHash,
      document: null,
      externalRef: input.externalRef ?? null,
      generation: 1,
      position: input.position ?? countActiveRecords(db.id),
      createdByUserId: actor.userId,
      createdByAgentId: actor.agentId,
      updatedByUserId: actor.userId,
      updatedByAgentId: actor.agentId,
      archivedAt: null,
      createdAt: ts,
      updatedAt: ts,
    };
    records.set(row.id, row);

    const relErr = applyRelationOperations(row, activeCols, norm.relations);
    if (relErr) {
      records.delete(row.id);
      return relErr;
    }
    if (input.body) {
      applyDocumentWrite(row, input.body, actor, false);
    }
    if (input.issueIds && input.issueIds.length > 0) {
      const linkErr = linkIssuesToRecord(row.id, input.issueIds);
      if (linkErr) {
        records.delete(row.id);
        return linkErr;
      }
    }
    return jsonRes(toRecordDetail(row), 201);
  }

  // POST /record-databases/:dbRef/records/upsert
  if (segments.length === 3 && segments[2] === "upsert" && method === "POST") {
    const parsed = parseWithSchema(upsertCompanyRecordSchema, bodyJson);
    if (!parsed.ok) return parsed.response;
    const input = parsed.data;
    const allCols = getDbColumns(db.id, true);
    const activeCols = allCols.filter((c) => c.archivedAt === null);

    const patchNorm = normalizeRecordPropertiesInput(allCols, input.properties, {
      mode: "patch",
    });
    if (!patchNorm.ok) {
      return errRes(
        400,
        "invalid_record_properties",
        patchNorm.errors[0]?.message ?? "Invalid record properties",
        { errors: patchNorm.errors },
      );
    }

    const candidateNkHash = computeRecordNaturalKeyHash({
      useTitleInNaturalKey: db.useTitleInNaturalKey,
      naturalKeyColumnIds: db.naturalKeyColumnIds,
      title: input.title,
      values: patchNorm.values,
      columns: activeCols,
    });

    const dbRecords = [...records.values()].filter(
      (r) => r.databaseId === db.id && r.archivedAt === null,
    );
    let matched: StoredRecordRow | undefined;
    if (input.id) {
      matched = dbRecords.find((r) => r.id === input.id);
      if (!matched) {
        return errRes(404, "record_not_found", `Record "${input.id}" not found`);
      }
    }
    if (!matched && input.recordKey) {
      matched = dbRecords.find((r) => r.recordKey === input.recordKey);
    }
    if (!matched && input.externalRef) {
      const sig = externalRefSignature(input.externalRef);
      matched = dbRecords.find((r) => externalRefSignature(r.externalRef) === sig);
    }
    if (!matched && candidateNkHash) {
      matched = dbRecords.find((r) => r.naturalKeyHash === candidateNkHash);
    }

    if (matched) {
      const denied = assertPermission(db, actor, "update");
      if (denied) return denied;

      if (
        input.expectedGeneration !== undefined &&
        input.expectedGeneration !== matched.generation
      ) {
        return errRes(
          409,
          "record_generation_conflict",
          `Expected generation ${input.expectedGeneration}, but record is at generation ${matched.generation}`,
          {
            expectedGeneration: input.expectedGeneration,
            currentGeneration: matched.generation,
            record: toRecordDetail(matched),
          },
        );
      }

      const mergedValues = mergeNormalizedRecordValues(matched.rawValues, patchNorm.values);
      const nextKey = input.recordKey !== undefined ? input.recordKey : matched.recordKey;
      const nextExt =
        input.externalRef !== undefined ? input.externalRef : matched.externalRef;
      const nextNk = computeRecordNaturalKeyHash({
        useTitleInNaturalKey: db.useTitleInNaturalKey,
        naturalKeyColumnIds: db.naturalKeyColumnIds,
        title: input.title,
        values: mergedValues,
        columns: activeCols,
      });

      const uniqueErr = checkUniqueRecordConstraints(db.id, {
        ignoreRecordId: matched.id,
        recordKey: nextKey,
        naturalKeyHash: nextNk,
        externalRef: nextExt,
      });
      if (uniqueErr) return uniqueErr;

      const relErr = applyRelationOperations(matched, activeCols, patchNorm.relations);
      if (relErr) return relErr;
      if (input.issueIds && input.issueIds.length > 0) {
        const linkErr = linkIssuesToRecord(matched.id, input.issueIds);
        if (linkErr) return linkErr;
      }
      if (input.body !== undefined) {
        applyDocumentWrite(matched, input.body, actor, false);
      }

      matched.title = input.title;
      matched.rawValues = mergedValues;
      matched.recordKey = nextKey;
      matched.externalRef = nextExt;
      matched.naturalKeyHash = nextNk;
      if (input.position !== undefined) matched.position = input.position;
      matched.generation += 1;
      matched.updatedAt = ctx.nowIso();
      matched.updatedByUserId = actor.userId;
      matched.updatedByAgentId = actor.agentId;

      return jsonRes({ record: toRecordDetail(matched), created: false }, 200);
    }

    const denied = assertPermission(db, actor, "create");
    if (denied) return denied;
    if (input.expectedGeneration !== undefined) {
      return errRes(
        409,
        "record_generation_conflict",
        `Expected existing record at generation ${input.expectedGeneration}, but no matching record exists`,
        { expectedGeneration: input.expectedGeneration, currentGeneration: null },
      );
    }

    const createNorm = normalizeRecordPropertiesInput(allCols, input.properties, {
      mode: "create",
    });
    if (!createNorm.ok) {
      return errRes(
        400,
        "invalid_record_properties",
        createNorm.errors[0]?.message ?? "Invalid record properties",
        { errors: createNorm.errors },
      );
    }
    const nkHash = computeRecordNaturalKeyHash({
      useTitleInNaturalKey: db.useTitleInNaturalKey,
      naturalKeyColumnIds: db.naturalKeyColumnIds,
      title: input.title,
      values: createNorm.values,
      columns: activeCols,
    });
    const uniqueErr = checkUniqueRecordConstraints(db.id, {
      recordKey: input.recordKey ?? null,
      naturalKeyHash: nkHash,
      externalRef: input.externalRef ?? null,
    });
    if (uniqueErr) return uniqueErr;

    const ts = ctx.nowIso();
    const createdRow: StoredRecordRow = {
      id: ctx.nextUuid(),
      companyId: ctx.companyId,
      databaseId: db.id,
      title: input.title,
      rawValues: createNorm.values,
      recordKey: input.recordKey ?? null,
      naturalKeyHash: nkHash,
      document: null,
      externalRef: input.externalRef ?? null,
      generation: 1,
      position: input.position ?? countActiveRecords(db.id),
      createdByUserId: actor.userId,
      createdByAgentId: actor.agentId,
      updatedByUserId: actor.userId,
      updatedByAgentId: actor.agentId,
      archivedAt: null,
      createdAt: ts,
      updatedAt: ts,
    };
    records.set(createdRow.id, createdRow);

    const relErr = applyRelationOperations(createdRow, activeCols, createNorm.relations);
    if (relErr) {
      records.delete(createdRow.id);
      return relErr;
    }
    if (input.body) {
      applyDocumentWrite(createdRow, input.body, actor, false);
    }
    if (input.issueIds && input.issueIds.length > 0) {
      const linkErr = linkIssuesToRecord(createdRow.id, input.issueIds);
      if (linkErr) {
        records.delete(createdRow.id);
        return linkErr;
      }
    }
    return jsonRes({ record: toRecordDetail(createdRow), created: true }, 201);
  }

  // GET /record-databases/:dbRef/records/:recordRef
  if (segments.length === 3 && method === "GET") {
    const denied = assertPermission(db, actor, "read");
    if (denied) return denied;
    const recordRef = decodeURIComponent(segments[2]!);
    const found = [...records.values()].find(
      (r) =>
        r.databaseId === db.id &&
        (r.id === recordRef ||
          (r.recordKey !== null && r.recordKey === recordRef && r.archivedAt === null)),
    );
    if (!found) {
      return errRes(
        404,
        "record_not_found",
        `Record "${recordRef}" not found in database "${db.path}"`,
      );
    }
    return jsonRes(toRecordDetail(found));
  }

  return null;
}

export function handleRecordItemRoute(
  state: MemoryRecordsState,
  rest: string,
  method: string,
  url: URL,
  bodyJson: unknown,
  actor: MemoryRecordsActor,
): Response | null {
  const {
    ctx,
    databases,
    records,
    issueLinks,
    getDbColumns,
    assertPermission,
    toRecordDetail,
    applyRelationOperations,
    applyDocumentWrite,
    linkIssuesToRecord,
    checkUniqueRecordConstraints,
  } = state;

  const recSegments = rest.split("/").filter(Boolean);
  if (recSegments.length === 0) return null;
  const recordId = decodeURIComponent(recSegments[0]!);
  const row = records.get(recordId);
  if (!row) {
    return errRes(404, "record_not_found", `Record "${recordId}" not found`);
  }
  const db = databases.get(row.databaseId);
  if (!db) {
    return errRes(404, "record_database_not_found", "Record database not found");
  }

  // GET /records/:recordId
  if (recSegments.length === 1 && method === "GET") {
    const denied = assertPermission(db, actor, "read");
    if (denied) return denied;
    return jsonRes(toRecordDetail(row));
  }

  // PATCH /records/:recordId
  if (recSegments.length === 1 && method === "PATCH") {
    const parsed = parseWithSchema(updateCompanyRecordSchema, bodyJson);
    if (!parsed.ok) return parsed.response;
    const input = parsed.data;
    const neededPerm: RecordPermissionAction =
      input.archived === true ? "delete" : "update";
    const denied = assertPermission(db, actor, neededPerm);
    if (denied) return denied;

    if (
      input.expectedGeneration !== undefined &&
      input.expectedGeneration !== row.generation
    ) {
      return errRes(
        409,
        "record_generation_conflict",
        `Expected generation ${input.expectedGeneration}, but record is at generation ${row.generation}`,
        {
          expectedGeneration: input.expectedGeneration,
          currentGeneration: row.generation,
          record: toRecordDetail(row),
        },
      );
    }

    const allCols = getDbColumns(db.id, true);
    const activeCols = allCols.filter((c) => c.archivedAt === null);
    let nextValues = row.rawValues;
    let relationOps: Record<string, RecordRelationInputOperation> = {};

    if (input.properties !== undefined) {
      const norm = normalizeRecordPropertiesInput(allCols, input.properties, {
        mode: "patch",
      });
      if (!norm.ok) {
        return errRes(
          400,
          "invalid_record_properties",
          norm.errors[0]?.message ?? "Invalid record properties",
          { errors: norm.errors },
        );
      }
      nextValues = mergeNormalizedRecordValues(row.rawValues, norm.values);
      relationOps = norm.relations;
    }

    const nextTitle = input.title ?? row.title;
    const nextKey = input.recordKey !== undefined ? input.recordKey : row.recordKey;
    const nextExt = input.externalRef !== undefined ? input.externalRef : row.externalRef;
    const ts = ctx.nowIso();
    const nextArchivedAt =
      input.archived !== undefined
        ? input.archived
          ? (row.archivedAt ?? ts)
          : null
        : row.archivedAt;
    const nextNk = computeRecordNaturalKeyHash({
      useTitleInNaturalKey: db.useTitleInNaturalKey,
      naturalKeyColumnIds: db.naturalKeyColumnIds,
      title: nextTitle,
      values: nextValues,
      columns: activeCols,
    });

    if (nextArchivedAt === null) {
      const uniqueErr = checkUniqueRecordConstraints(db.id, {
        ignoreRecordId: row.id,
        recordKey: nextKey,
        naturalKeyHash: nextNk,
        externalRef: nextExt,
      });
      if (uniqueErr) return uniqueErr;
    }

    if (Object.keys(relationOps).length > 0) {
      const relErr = applyRelationOperations(row, activeCols, relationOps);
      if (relErr) return relErr;
    }
    if (input.body !== undefined) {
      applyDocumentWrite(row, input.body, actor, false);
    }

    row.title = nextTitle;
    row.rawValues = nextValues;
    row.recordKey = nextKey;
    row.externalRef = nextExt;
    row.naturalKeyHash = nextNk;
    if (input.position !== undefined) row.position = input.position;
    row.archivedAt = nextArchivedAt;
    row.generation += 1;
    row.updatedAt = ts;
    row.updatedByUserId = actor.userId;
    row.updatedByAgentId = actor.agentId;

    return jsonRes(toRecordDetail(row));
  }

  // PUT /records/:recordId/document
  if (recSegments.length === 2 && recSegments[1] === "document" && method === "PUT") {
    const denied = assertPermission(db, actor, "update");
    if (denied) return denied;
    const parsed = parseWithSchema(putRecordDocumentBodySchema, bodyJson);
    if (!parsed.ok) return parsed.response;
    const input = parsed.data;

    if (
      input.expectedGeneration !== undefined &&
      input.expectedGeneration !== row.generation
    ) {
      return errRes(
        409,
        "record_generation_conflict",
        `Expected generation ${input.expectedGeneration}, but record is at generation ${row.generation}`,
        {
          expectedGeneration: input.expectedGeneration,
          currentGeneration: row.generation,
          record: toRecordDetail(row),
        },
      );
    }

    applyDocumentWrite(row, input.body, actor, true);
    row.generation += 1;
    row.updatedAt = ctx.nowIso();
    row.updatedByUserId = actor.userId;
    row.updatedByAgentId = actor.agentId;

    return jsonRes({
      record: toRecordDetail(row),
      document: { ...row.document! },
    });
  }

  // POST / DELETE /records/:recordId/relations
  if (
    recSegments.length === 2 &&
    recSegments[1] === "relations" &&
    (method === "POST" || method === "DELETE")
  ) {
    const denied = assertPermission(db, actor, "update");
    if (denied) return denied;
    const parsed = parseWithSchema(modifyRecordRelationsSchema, bodyJson);
    if (!parsed.ok) return parsed.response;
    const input = parsed.data;

    if (
      input.expectedGeneration !== undefined &&
      input.expectedGeneration !== row.generation
    ) {
      return errRes(
        409,
        "record_generation_conflict",
        `Expected generation ${input.expectedGeneration}, but record is at generation ${row.generation}`,
        {
          expectedGeneration: input.expectedGeneration,
          currentGeneration: row.generation,
          record: toRecordDetail(row),
        },
      );
    }

    const activeCols = getDbColumns(db.id, false);
    const col = activeCols.find(
      (c) => c.id === input.column || c.key === input.column.toLowerCase(),
    );
    if (!col || col.kind !== "relation") {
      return errRes(
        400,
        "invalid_relation_column",
        `Column "${input.column}" is not an active relation column on database "${db.path}"`,
      );
    }

    const op: RecordRelationInputOperation =
      method === "POST"
        ? { mode: "patch", add: input.targetRecords, remove: [] }
        : { mode: "patch", add: [], remove: input.targetRecords };
    const relErr = applyRelationOperations(row, activeCols, { [col.id]: op });
    if (relErr) return relErr;

    row.generation += 1;
    row.updatedAt = ctx.nowIso();
    row.updatedByUserId = actor.userId;
    row.updatedByAgentId = actor.agentId;
    return jsonRes(toRecordDetail(row));
  }

  // POST /records/:recordId/issues
  if (recSegments.length === 2 && recSegments[1] === "issues" && method === "POST") {
    const denied = assertPermission(db, actor, "update");
    if (denied) return denied;
    const parsed = parseWithSchema(linkRecordIssueSchema, bodyJson);
    if (!parsed.ok) return parsed.response;
    const input = parsed.data;
    const linkErr = linkIssuesToRecord(
      row.id,
      [input.issueId],
      input.relationship,
      input.note ?? null,
    );
    if (linkErr) return linkErr;
    row.updatedAt = ctx.nowIso();
    return jsonRes(toRecordDetail(row));
  }

  // DELETE /records/:recordId/issues/:issueId
  if (recSegments.length === 3 && recSegments[1] === "issues" && method === "DELETE") {
    const denied = assertPermission(db, actor, "update");
    if (denied) return denied;
    const issueRef = decodeURIComponent(recSegments[2]!);
    const resolvedIssue = ctx.findIssue(issueRef);
    const targetIssueId = resolvedIssue?.id ?? issueRef;
    for (let i = issueLinks.length - 1; i >= 0; i -= 1) {
      const l = issueLinks[i]!;
      if (l.recordId === row.id && l.issueId === targetIssueId) {
        issueLinks.splice(i, 1);
      }
    }
    row.updatedAt = ctx.nowIso();
    return jsonRes(toRecordDetail(row));
  }

  // POST /records/:recordId/attachments
  if (recSegments.length === 2 && recSegments[1] === "attachments" && method === "POST") {
    const denied = assertPermission(db, actor, "update");
    if (denied) return denied;
    if (!(typeof FormData !== "undefined" && bodyJson instanceof FormData)) {
      return errRes(400, "missing_file", "Expected multipart/form-data with field 'file'");
    }
    const fileEntry = bodyJson.get("file");
    if (!(typeof Blob !== "undefined" && fileEntry instanceof Blob)) {
      return errRes(400, "missing_file", "Missing file field 'file'");
    }
    const rawColumn = bodyJson.get("column");
    const columnRef = typeof rawColumn === "string" && rawColumn.trim() ? rawColumn.trim() : null;
    const rawExp = bodyJson.get("expectedGeneration");
    if (typeof rawExp === "string" && rawExp.trim()) {
      const parsedExp = Number(rawExp);
      if (parsedExp !== row.generation) {
        return errRes(
          409,
          "record_generation_conflict",
          `Expected generation ${parsedExp}, but record is at generation ${row.generation}`,
          { record: toRecordDetail(row) },
        );
      }
    }

    const activeCols = getDbColumns(db.id, false);
    const targetCol = columnRef
      ? activeCols.find((c) => c.id === columnRef || c.key === columnRef.toLowerCase())
      : null;
    if (columnRef && !targetCol) {
      return errRes(400, "unknown_column", `Unknown active column "${columnRef}"`);
    }
    if (targetCol && targetCol.kind !== "files") {
      return errRes(422, "invalid_column_kind", `Column "${targetCol.key}" is not a "files" column`);
    }

    const assetId = ctx.nextUuid();
    const ts = ctx.nowIso();
    const filename =
      typeof File !== "undefined" && fileEntry instanceof File && fileEntry.name
        ? fileEntry.name
        : "attachment";
    const contentType = fileEntry.type || "application/octet-stream";
    state.uploadedAssets.set(assetId, {
      assetId,
      filename,
      contentType,
      byteSize: fileEntry.size,
      createdAt: ts,
    });

    const attachment: RecordHydratedAttachment = {
      id: ctx.nextUuid(),
      assetId,
      columnId: targetCol?.id ?? null,
      filename,
      contentType,
      byteSize: fileEntry.size,
      mediaKind: classifyRecordAttachmentMediaKind(contentType),
      contentPath: `/api/assets/${assetId}/content`,
      createdAt: ts,
    };

    if (targetCol) {
      const prevRaw = row.rawValues[targetCol.id];
      const prevIds = Array.isArray(prevRaw)
        ? prevRaw.filter((v): v is string => typeof v === "string")
        : [];
      row.rawValues[targetCol.id] =
        targetCol.config.multiple === false ? [assetId] : [...prevIds, assetId];
      row.generation += 1;
      row.updatedAt = ts;
      row.updatedByUserId = actor.userId;
      row.updatedByAgentId = actor.agentId;
    } else {
      const list = state.inlineRecordAttachments.get(row.id) ?? [];
      list.push(attachment);
      state.inlineRecordAttachments.set(row.id, list);
    }

    return jsonRes({ attachment, record: toRecordDetail(row) }, 201);
  }

  // DELETE /records/:recordId/attachments/:assetId
  if (recSegments.length === 3 && recSegments[1] === "attachments" && method === "DELETE") {
    const denied = assertPermission(db, actor, "update");
    if (denied) return denied;
    const targetAssetId = decodeURIComponent(recSegments[2]!).toLowerCase();
    const columnRef = url.searchParams.get("column")?.trim() || null;
    const activeCols = getDbColumns(db.id, false).filter((c) => c.kind === "files");
    const colsToCheck = columnRef
      ? activeCols.filter((c) => c.id === columnRef || c.key === columnRef.toLowerCase())
      : activeCols;

    let changed = false;
    for (const col of colsToCheck) {
      const prevRaw = row.rawValues[col.id];
      const prevIds = Array.isArray(prevRaw)
        ? prevRaw.filter((v): v is string => typeof v === "string")
        : [];
      const nextIds = prevIds.filter((id) => id.toLowerCase() !== targetAssetId);
      if (nextIds.length !== prevIds.length) {
        changed = true;
        if (nextIds.length === 0) {
          delete row.rawValues[col.id];
        } else {
          row.rawValues[col.id] = nextIds;
        }
      }
    }
    if (!columnRef) {
      const inline = state.inlineRecordAttachments.get(row.id) ?? [];
      state.inlineRecordAttachments.set(
        row.id,
        inline.filter((item) => item.assetId.toLowerCase() !== targetAssetId),
      );
    }
    if (changed) {
      row.generation += 1;
      row.updatedAt = ctx.nowIso();
      row.updatedByUserId = actor.userId;
      row.updatedByAgentId = actor.agentId;
    }
    return jsonRes(toRecordDetail(row));
  }

  return null;
}

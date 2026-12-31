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
  mergeRecordAttachmentMetadata,
  modifyRecordRelationsSchema,
  normalizeRecordAttachmentMetadata,
  putRecordDocumentBodySchema,
  queryCompanyRecordsSchema,
  recordAttachmentMetadataSchema,
  updateCompanyRecordSchema,
  updateRecordAttachmentMetadataSchema,
  upsertCompanyRecordSchema,
} from "../validators/records.js";
import {
  compareMemoryRecordSortField,
  errRes,
  externalRefSignature,
  jsonRes,
  parseWithSchema,
  type MemoryRecordsActor,
  type StoredRecordRow,
} from "./memory-records.js";
import type { MemoryRecordsState } from "./memory-records-state.js";
import { matchesMemoryRecordClause } from "./records.js";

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
    .filter((rec) =>
      input.filters.every((clause) => matchesMemoryRecordClause(rec, input.dbCols, clause)),
    )
    .sort((a, b) => {
      for (const s of effectiveSorts) {
        const cmp = compareMemoryRecordSortField(a, b, input.dbCols, s);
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

  const validateIssueRefs = (issueRefs?: readonly string[]): Response | null => {
    if (!issueRefs) return null;
    for (const ref of issueRefs) {
      if (!ctx.findIssue(ref)) {
        return errRes(404, "issue_not_found", `Issue "${ref}" not found`);
      }
    }
    return null;
  };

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
      executeRecordQuery(
        db,
        {
          search: q.search ?? q.q,
          filters,
          sorts: [],
          includeBody: q.includeBody,
          includeArchived: q.includeArchived,
          limit: q.limit,
          cursor: q.cursor,
        },
        actor,
      ),
    );
  }

  // POST /record-databases/:dbRef/records/query
  if (segments.length === 3 && segments[2] === "query" && method === "POST") {
    const denied = assertPermission(db, actor, "read");
    if (denied) return denied;
    const parsed = parseWithSchema(queryCompanyRecordsSchema, bodyJson);
    if (!parsed.ok) return parsed.response;
    return jsonRes(executeRecordQuery(db, parsed.data, actor));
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
    const issueCheckErr = validateIssueRefs(input.issueIds);
    if (issueCheckErr) return issueCheckErr;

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

    const relErr = applyRelationOperations(row, activeCols, norm.relations, actor);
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
    return jsonRes(toRecordDetail(row, actor), 201);
  }

  // POST /record-databases/:dbRef/records/upsert
  if (segments.length === 3 && segments[2] === "upsert" && method === "POST") {
    const effPerms = state.computeEffectivePermissions(db, actor);
    if (!effPerms.create && !effPerms.update) {
      const denied = assertPermission(db, actor, "update");
      if (denied) return denied;
    }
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
        return errRes(404, "record_not_found", "Record not found");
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

    const createNorm = normalizeRecordPropertiesInput(allCols, input.properties, {
      mode: "create",
    });
    const createNkHash = createNorm.ok
      ? computeRecordNaturalKeyHash({
          useTitleInNaturalKey: db.useTitleInNaturalKey,
          naturalKeyColumnIds: db.naturalKeyColumnIds,
          title: input.title,
          values: createNorm.values,
          columns: activeCols,
        })
      : null;
    if (!matched && createNkHash && createNkHash !== candidateNkHash) {
      matched = dbRecords.find((r) => r.naturalKeyHash === createNkHash);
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
            record: toRecordDetail(matched, actor),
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
      const issueCheckErr = validateIssueRefs(input.issueIds);
      if (issueCheckErr) return issueCheckErr;

      const relErr = applyRelationOperations(matched, activeCols, patchNorm.relations, actor);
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

      return jsonRes({ record: toRecordDetail(matched, actor), created: false }, 200);
    }

    const denied = assertPermission(db, actor, "create");
    if (denied) return denied;

    if (!createNorm.ok) {
      return errRes(
        400,
        "invalid_record_properties",
        createNorm.errors[0]?.message ?? "Invalid record properties",
        { errors: createNorm.errors },
      );
    }
    const nkHash = createNkHash;
    const uniqueErr = checkUniqueRecordConstraints(db.id, {
      recordKey: input.recordKey ?? null,
      naturalKeyHash: nkHash,
      externalRef: input.externalRef ?? null,
    });
    if (uniqueErr) return uniqueErr;
    const issueCheckErr = validateIssueRefs(input.issueIds);
    if (issueCheckErr) return issueCheckErr;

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

    const relErr = applyRelationOperations(createdRow, activeCols, createNorm.relations, actor);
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
    return jsonRes({ record: toRecordDetail(createdRow, actor), created: true }, 201);
  }

  // GET /record-databases/:dbRef/records/:recordRef
  if (segments.length === 3 && method === "GET") {
    const denied = assertPermission(db, actor, "read");
    if (denied) return denied;
    const includeArchived =
      url.searchParams.get("includeArchived") === "true" ||
      url.searchParams.get("includeArchived") === "1";
    const recordRef = decodeURIComponent(segments[2]!);
    const dbRows = [...records.values()].filter((r) => r.databaseId === db.id);
    const found =
      dbRows.find(
        (r) =>
          r.archivedAt === null &&
          (r.id === recordRef || (r.recordKey !== null && r.recordKey === recordRef)),
      ) ??
      (includeArchived
        ? dbRows
            .filter(
              (r) => r.id === recordRef || (r.recordKey !== null && r.recordKey === recordRef),
            )
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
        : undefined);
    if (!found) {
      return errRes(
        404,
        "record_not_found",
        `Record "${recordRef}" not found in database "${db.path}"`,
      );
    }
    return jsonRes(toRecordDetail(found, actor));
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
    const includeArchived =
      url.searchParams.get("includeArchived") === "true" ||
      url.searchParams.get("includeArchived") === "1";
    if (row.archivedAt !== null && !includeArchived) {
      return errRes(404, "record_not_found", `Record "${recordId}" not found`);
    }
    const denied = assertPermission(db, actor, "read");
    if (denied) return denied;
    return jsonRes(toRecordDetail(row, actor));
  }

  // PATCH /records/:recordId
  if (recSegments.length === 1 && method === "PATCH") {
    const parsed = parseWithSchema(updateCompanyRecordSchema, bodyJson);
    if (!parsed.ok) return parsed.response;
    const input = parsed.data;
    if (row.archivedAt !== null && input.archived !== false) {
      return errRes(404, "record_not_found", `Record "${recordId}" not found`);
    }
    const touchesArchive = input.archived !== undefined;
    const touchesOtherFields = Object.entries(input).some(
      ([k, v]) => v !== undefined && k !== "archived" && k !== "expectedGeneration",
    );
    if (touchesArchive) {
      const denied = assertPermission(db, actor, "delete");
      if (denied) return denied;
    }
    if (touchesOtherFields || !touchesArchive) {
      const denied = assertPermission(db, actor, "update");
      if (denied) return denied;
    }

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
          record: toRecordDetail(row, actor),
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
      const relErr = applyRelationOperations(row, activeCols, relationOps, actor);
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

    return jsonRes(toRecordDetail(row, actor));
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
          record: toRecordDetail(row, actor),
        },
      );
    }

    applyDocumentWrite(row, input.body, actor, true);
    row.generation += 1;
    row.updatedAt = ctx.nowIso();
    row.updatedByUserId = actor.userId;
    row.updatedByAgentId = actor.agentId;

    return jsonRes({
      record: toRecordDetail(row, actor),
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
          record: toRecordDetail(row, actor),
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
    const relErr = applyRelationOperations(row, activeCols, { [col.id]: op }, actor);
    if (relErr) return relErr;

    row.generation += 1;
    row.updatedAt = ctx.nowIso();
    row.updatedByUserId = actor.userId;
    row.updatedByAgentId = actor.agentId;
    return jsonRes(toRecordDetail(row, actor));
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
    return jsonRes(toRecordDetail(row, actor));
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
    return jsonRes(toRecordDetail(row, actor));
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
    let parsedMetadata: import("../types/records.js").RecordAttachmentMetadata = {};
    const rawMetadata = bodyJson.get("metadata");
    if (typeof rawMetadata === "string" && rawMetadata.trim()) {
      let decoded: unknown;
      try {
        decoded = JSON.parse(rawMetadata);
      } catch {
        return errRes(400, "invalid_attachment_metadata", "metadata must be valid JSON");
      }
      const metaParsed = parseWithSchema(recordAttachmentMetadataSchema, decoded);
      if ("response" in metaParsed) return metaParsed.response;
      parsedMetadata = normalizeRecordAttachmentMetadata(metaParsed.data);
    }
    const rawExp = bodyJson.get("expectedGeneration");
    if (typeof rawExp === "string" && rawExp.trim()) {
      const parsedExp = Number(rawExp);
      if (parsedExp !== row.generation) {
        return errRes(
          409,
          "record_generation_conflict",
          `Expected generation ${parsedExp}, but record is at generation ${row.generation}`,
          { record: toRecordDetail(row, actor) },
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
      metadata: parsedMetadata,
      createdAt: ts,
    };

    if (targetCol) {
      const prevRaw = row.rawValues[targetCol.id];
      const prevIds = Array.isArray(prevRaw)
        ? prevRaw.filter((v): v is string => typeof v === "string")
        : [];
      row.rawValues[targetCol.id] =
        targetCol.config.multiple === false ? [assetId] : [...prevIds, assetId];
      state.recordAttachmentMeta.set(`${row.id}:${targetCol.id}:${assetId}`, {
        id: attachment.id,
        metadata: parsedMetadata,
        createdAt: ts,
      });
      row.generation += 1;
      row.updatedAt = ts;
      row.updatedByUserId = actor.userId;
      row.updatedByAgentId = actor.agentId;
    } else {
      const list = state.inlineRecordAttachments.get(row.id) ?? [];
      list.push(attachment);
      state.inlineRecordAttachments.set(row.id, list);
    }

    return jsonRes({ attachment, record: toRecordDetail(row, actor) }, 201);
  }

  // PATCH /records/:recordId/attachments/:attachmentId
  if (recSegments.length === 3 && recSegments[1] === "attachments" && method === "PATCH") {
    const denied = assertPermission(db, actor, "update");
    if (denied) return denied;
    const parsed = parseWithSchema(updateRecordAttachmentMetadataSchema, bodyJson ?? {});
    if ("response" in parsed) return parsed.response;
    const targetRef = decodeURIComponent(recSegments[2]!).trim().toLowerCase();
    if (parsed.data.expectedGeneration !== undefined && parsed.data.expectedGeneration !== row.generation) {
      return errRes(
        409,
        "record_generation_conflict",
        `Expected generation ${parsed.data.expectedGeneration}, but record is at generation ${row.generation}`,
        { record: toRecordDetail(row, actor) },
      );
    }

    const activeCols = getDbColumns(db.id, false).filter((c) => c.kind === "files");
    const colRef = parsed.data.column?.trim() || null;
    const matchedCols = colRef
      ? activeCols.filter((c) => c.id === colRef || c.key === colRef.toLowerCase())
      : activeCols;
    if (colRef && matchedCols.length === 0) {
      return errRes(400, "unknown_column", `Unknown active "files" column "${colRef}"`);
    }

    let updatedAttachment: RecordHydratedAttachment | null = null;
    for (const col of matchedCols) {
      const prevRaw = row.rawValues[col.id];
      const ids = Array.isArray(prevRaw) ? prevRaw.filter((v): v is string => typeof v === "string") : [];
      for (const assetId of ids) {
        const key = `${row.id}:${col.id}:${assetId}`;
        const binding = state.recordAttachmentMeta.get(key);
        const idMatches =
          assetId.toLowerCase() === targetRef || binding?.id.toLowerCase() === targetRef;
        if (!idMatches) continue;
        const nextMetadata = parsed.data.merge
          ? mergeRecordAttachmentMetadata(binding?.metadata ?? {}, parsed.data.metadata)
          : normalizeRecordAttachmentMetadata(parsed.data.metadata);
        const ts = ctx.nowIso();
        const nextId = binding?.id ?? assetId;
        state.recordAttachmentMeta.set(key, {
          id: nextId,
          metadata: nextMetadata,
          createdAt: binding?.createdAt ?? ts,
        });
        const assetMeta = state.uploadedAssets.get(assetId);
        const contentType = assetMeta?.contentType ?? "application/octet-stream";
        updatedAttachment = {
          id: nextId,
          assetId,
          columnId: col.id,
          filename: assetMeta?.filename ?? assetId,
          contentType,
          byteSize: assetMeta?.byteSize ?? 0,
          mediaKind: classifyRecordAttachmentMediaKind(contentType),
          contentPath: `/api/assets/${assetId}/content`,
          metadata: nextMetadata,
          createdAt: binding?.createdAt ?? assetMeta?.createdAt ?? ts,
        };
        break;
      }
      if (updatedAttachment) break;
    }

    if (!updatedAttachment && !colRef) {
      const inline = state.inlineRecordAttachments.get(row.id) ?? [];
      const found = inline.find(
        (item) => item.id.toLowerCase() === targetRef || item.assetId.toLowerCase() === targetRef,
      );
      if (found) {
        const nextMetadata = parsed.data.merge
          ? mergeRecordAttachmentMetadata(found.metadata ?? {}, parsed.data.metadata)
          : normalizeRecordAttachmentMetadata(parsed.data.metadata);
        found.metadata = nextMetadata;
        updatedAttachment = { ...found };
      }
    }

    if (!updatedAttachment) {
      return errRes(404, "attachment_not_found", `Attachment "${recSegments[2]}" not found on record`);
    }

    row.generation += 1;
    row.updatedAt = ctx.nowIso();
    row.updatedByUserId = actor.userId;
    row.updatedByAgentId = actor.agentId;
    return jsonRes({ attachment: updatedAttachment, record: toRecordDetail(row, actor) }, 200);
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
        if (col.required && nextIds.length === 0) {
          return errRes(
            400,
            "invalid_record_properties",
            `Column "${col.name}" (${col.key}) is required and cannot be left empty`,
            {
              errors: [
                {
                  path: `properties.${col.key}`,
                  columnKey: col.key,
                  columnId: col.id,
                  code: "required",
                  message: `Column "${col.name}" (${col.key}) is required and cannot be left empty`,
                },
              ],
            },
          );
        }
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
    return jsonRes(toRecordDetail(row, actor));
  }

  return null;
}

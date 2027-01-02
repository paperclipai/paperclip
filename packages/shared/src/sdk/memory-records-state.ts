import type { HeadlessIssueView } from "../headless/index.js";
import {
  classifyRecordAttachmentMediaKind,
  deriveRecordDatabaseJsonSchema,
  projectRecordPropertiesOutput,
  projectRecordViewFilters,
  projectRecordViewSorts,
  type RecordRelationInputOperation,
} from "../records-schema.js";
import type {
  CompanyRecord,
  CompanyRecordDetail,
  QueryCompanyRecordsResponse,
  RecordColumn,
  RecordColumnConfig,
  RecordColumnConfigInput,
  RecordDatabase,
  RecordDatabaseDetail,
  RecordDatabasePermission,
  RecordExternalRef,
  RecordFilterClause,
  RecordHydratedAttachment,
  RecordHydratedRelationItem,
  RecordIssueLinkRelationship,
  RecordLinkedIssueSummary,
  RecordPermissionAction,
  RecordSelectOption,
  RecordSortClause,
  RecordStatusOption,
  RecordView,
} from "../types/records.js";
import {
  slugifyRecordColumnKey,
  type CreateRecordColumnInput,
} from "../validators/records.js";
import {
  errRes,
  externalRefSignature,
  inferStatusGroup,
  slugifyOptionKey,
  type MemoryRecordsActor,
  type MemoryRecordsContext,
  type StoredIssueLink,
  type StoredRecordRow,
  type StoredRelationEdge,
} from "./memory-records.js";
import { buildMemoryRecordColumnConfig } from "./records.js";
import { executeMemoryRecordQuery } from "./memory-records-routes.js";

export function createMemoryRecordsState(ctx: MemoryRecordsContext) {
  const databases = new Map<string, RecordDatabase>();
  const columns = new Map<string, RecordColumn>();
  const views = new Map<string, RecordView>();
  const permissions = new Map<string, RecordDatabasePermission[]>();
  const records = new Map<string, StoredRecordRow>();
  const relations: StoredRelationEdge[] = [];
  const issueLinks: StoredIssueLink[] = [];
  const uploadedAssets = new Map<
    string,
    {
      assetId: string;
      filename: string;
      contentType: string;
      byteSize: number;
      createdAt: string;
    }
  >();
  const recordAttachmentMeta = new Map<
    string,
    { id: string; metadata: import("../types/records.js").RecordAttachmentMetadata; createdAt: string }
  >();
  const inlineRecordAttachments = new Map<string, RecordHydratedAttachment[]>();

  const activeDatabases = () =>
    [...databases.values()].filter((db) => db.archivedAt === null);

  const findDatabase = (rawRef: string, includeArchived = true): RecordDatabase | null => {
    const trimmed = rawRef.trim();
    if (!trimmed) return null;
    const byId = databases.get(trimmed);
    if (byId && (includeArchived || byId.archivedAt === null)) return byId;
    const lower = trimmed.toLowerCase();
    for (const db of databases.values()) {
      if (!includeArchived && db.archivedAt !== null) continue;
      if (db.path === lower) return db;
    }
    return null;
  };

  const getDbColumns = (databaseId: string, includeArchived = false): RecordColumn[] =>
    [...columns.values()]
      .filter((col) => col.databaseId === databaseId && (includeArchived || col.archivedAt === null))
      .sort((a, b) => a.position - b.position || a.key.localeCompare(b.key))
      .map((col) => {
        const targetDb = col.relationTargetDatabaseId
          ? databases.get(col.relationTargetDatabaseId)
          : null;
        const paired = col.pairedColumnId ? columns.get(col.pairedColumnId) : null;
        return {
          ...col,
          relationTargetDatabasePath: targetDb?.path ?? null,
          relationTargetDatabaseName: targetDb?.name ?? null,
          pairedColumnKey: paired?.key ?? null,
        };
      });

  const getDbViews = (databaseId: string): RecordView[] => {
    const activeCols = getDbColumns(databaseId, false);
    return [...views.values()]
      .filter((v) => v.databaseId === databaseId)
      .sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt))
      .map((v) => ({
        ...v,
        filters: projectRecordViewFilters(v.filters, activeCols),
        sorts: projectRecordViewSorts(v.sorts, activeCols),
      }));
  };

  const countActiveRecords = (databaseId: string): number => {
    let count = 0;
    for (const rec of records.values()) {
      if (rec.databaseId === databaseId && rec.archivedAt === null) count += 1;
    }
    return count;
  };

  const computeEffectivePermissions = (
    db: RecordDatabase,
    actor: MemoryRecordsActor,
  ): Record<RecordPermissionAction, boolean> => {
    const isPrivilegedOwner =
      actor.principalType === "local_trusted" ||
      (actor.principalType === "user" &&
        Boolean(actor.userId && db.createdByUserId === actor.userId));

    if (db.accessMode === "restricted" && isPrivilegedOwner) {
      return {
        read: true,
        create: true,
        update: true,
        delete: true,
        manage_schema: true,
      };
    }

    const dbPerms = permissions.get(db.id) ?? [];
    const match = dbPerms.find(
      (p) =>
        (p.principalType === "agent" && actor.agentId && p.principalId === actor.agentId) ||
        (p.principalType === "user" && actor.userId && p.principalId === actor.userId),
    );
    if (match) {
      return {
        read: match.canRead,
        create: match.canCreate,
        update: match.canUpdate,
        delete: match.canDelete,
        manage_schema: match.canManageSchema,
      };
    }

    const candidateRoles = new Set<string>(["*"]);
    if (actor.principalType === "user" || actor.principalType === "local_trusted") {
      candidateRoles.add("user");
    } else {
      candidateRoles.add("agent");
      const agentRole = actor.agentId ? ctx.findAgentRole?.(actor.agentId) : null;
      if (agentRole) {
        candidateRoles.add(agentRole.toLowerCase());
      }
    }
    const roleRows = dbPerms.filter(
      (p) => p.principalType === "role" && candidateRoles.has(p.principalId.toLowerCase()),
    );
    if (roleRows.length > 0) {
      if (db.accessMode === "restricted") {
        return {
          read: roleRows.some((r) => r.canRead),
          create: roleRows.some((r) => r.canCreate),
          update: roleRows.some((r) => r.canUpdate),
          delete: roleRows.some((r) => r.canDelete),
          manage_schema: roleRows.some((r) => r.canManageSchema),
        };
      }
      return {
        read: roleRows.every((r) => r.canRead),
        create: roleRows.every((r) => r.canCreate),
        update: roleRows.every((r) => r.canUpdate),
        delete: roleRows.every((r) => r.canDelete),
        manage_schema: roleRows.every((r) => r.canManageSchema),
      };
    }

    if (db.accessMode === "company_open" || isPrivilegedOwner) {
      return {
        read: true,
        create: true,
        update: true,
        delete: true,
        manage_schema: true,
      };
    }
    return {
      read: false,
      create: false,
      update: false,
      delete: false,
      manage_schema: false,
    };
  };

  const assertPermission = (
    db: RecordDatabase,
    actor: MemoryRecordsActor,
    action: RecordPermissionAction,
  ): Response | null => {
    const eff = computeEffectivePermissions(db, actor);
    if (!eff[action]) {
      return errRes(
        403,
        "record_permission_denied",
        `Actor lacks "${action}" permission on record database "${db.path}"`,
      );
    }
    return null;
  };

  const toDatabaseSummary = (db: RecordDatabase): RecordDatabase => {
    const activeCols = getDbColumns(db.id, false);
    const dbViews = getDbViews(db.id);
    const defaultView = dbViews.find((v) => v.isDefault) ?? dbViews[0] ?? null;
    return {
      ...db,
      columns: activeCols,
      views: dbViews,
      defaultViewId: defaultView?.id ?? null,
      recordCount: countActiveRecords(db.id),
      columnCount: activeCols.length,
    };
  };

  const toDatabaseDetail = (
    db: RecordDatabase,
    actor: MemoryRecordsActor,
    includeArchivedCols = false,
  ): RecordDatabaseDetail => {
    const activeCols = getDbColumns(db.id, false);
    const allCols = includeArchivedCols ? getDbColumns(db.id, true) : activeCols;
    const archivedCols = includeArchivedCols
      ? allCols.filter((c) => c.archivedAt !== null)
      : undefined;
    const dbViews = getDbViews(db.id);
    const defaultView = dbViews.find((v) => v.isDefault) ?? dbViews[0] ?? null;
    return {
      ...db,
      columns: activeCols,
      ...(archivedCols ? { archivedColumns: archivedCols } : {}),
      views: dbViews,
      defaultViewId: defaultView?.id ?? null,
      derivedJsonSchema: deriveRecordDatabaseJsonSchema(db, activeCols),
      recordCount: countActiveRecords(db.id),
      columnCount: activeCols.length,
      permissions: permissions.get(db.id) ?? [],
      effectivePermissions: computeEffectivePermissions(db, actor),
    };
  };

  const buildColumnConfig = (
    kind: RecordColumn["kind"],
    inputCfg: RecordColumnConfigInput | undefined,
    existingCfg?: RecordColumnConfig,
  ): RecordColumnConfig =>
    buildMemoryRecordColumnConfig({
      kind,
      inputCfg,
      existingCfg,
      nextUuid: ctx.nextUuid,
      slugifyOptionKey,
      inferStatusGroup,
    });

  const uniqueColumnKey = (databaseId: string, baseSlug: string): string => {
    const activeKeys = new Set(getDbColumns(databaseId, false).map((c) => c.key));
    if (!activeKeys.has(baseSlug)) return baseSlug;
    let suffix = 2;
    while (activeKeys.has(`${baseSlug}_${suffix}`)) {
      suffix += 1;
    }
    return `${baseSlug}_${suffix}`;
  };

  const addColumnInternal = (
    db: RecordDatabase,
    input: CreateRecordColumnInput,
    bumpVersion = true,
    actor?: MemoryRecordsActor,
  ):
    | { ok: true; column: RecordColumn; pairedColumn: RecordColumn | null }
    | { ok: false; response: Response } => {
    const colKey = input.key ?? slugifyRecordColumnKey(input.name);
    const activeCols = getDbColumns(db.id, false);
    if (activeCols.some((c) => c.key === colKey)) {
      return {
        ok: false,
        response: errRes(
          409,
          "record_column_key_conflict",
          `Column key "${colKey}" already exists on database "${db.path}"`,
        ),
      };
    }

    let targetDb: RecordDatabase | null = null;
    if (input.kind === "relation") {
      const targetRef = input.relationTargetDatabaseId ?? input.relationTargetDatabase ?? "";
      targetDb = findDatabase(targetRef, false);
      if (!targetDb) {
        return {
          ok: false,
          response: errRes(
            404,
            "record_database_not_found",
            `Target relation database "${targetRef}" not found`,
          ),
        };
      }
      if (actor && targetDb.id !== db.id) {
        const targetDenied = assertPermission(targetDb, actor, "manage_schema");
        if (targetDenied) {
          return { ok: false, response: targetDenied };
        }
      }
    }

    const ts = ctx.nowIso();
    const colId = ctx.nextUuid();
    const position = input.position ?? activeCols.length;
    const forwardCol: RecordColumn = {
      id: colId,
      companyId: ctx.companyId,
      databaseId: db.id,
      key: colKey,
      name: input.name.trim(),
      description: input.description ?? null,
      kind: input.kind,
      config: buildColumnConfig(input.kind, input.config),
      required: input.required ?? false,
      position,
      relationTargetDatabaseId: targetDb?.id ?? null,
      pairedColumnId: null,
      isCanonicalEdgeOwner: input.kind === "relation",
      archivedAt: null,
      createdAt: ts,
      updatedAt: ts,
    };
    columns.set(forwardCol.id, forwardCol);

    let pairedCol: RecordColumn | null = null;
    if (input.kind === "relation" && targetDb) {
      const leafBase = slugifyRecordColumnKey(db.path.split("/").pop() || db.name);
      const desiredReverseKey = input.reverseColumnKey ?? uniqueColumnKey(targetDb.id, leafBase);
      const targetActiveCols = getDbColumns(targetDb.id, false);
      if (targetActiveCols.some((c) => c.key === desiredReverseKey)) {
        columns.delete(forwardCol.id);
        return {
          ok: false,
          response: errRes(
            409,
            "record_column_key_conflict",
            `Reverse column key "${desiredReverseKey}" already exists on target database "${targetDb.path}"`,
          ),
        };
      }
      const reverseName =
        input.reverseColumnName?.trim() ||
        (targetDb.id === db.id ? `${input.name.trim()} (Reverse)` : db.name);
      pairedCol = {
        id: ctx.nextUuid(),
        companyId: ctx.companyId,
        databaseId: targetDb.id,
        key: desiredReverseKey,
        name: reverseName,
        description: null,
        kind: "relation",
        config: { cardinality: input.reverseCardinality ?? "many" },
        required: false,
        position: targetActiveCols.length,
        relationTargetDatabaseId: db.id,
        pairedColumnId: forwardCol.id,
        isCanonicalEdgeOwner: false,
        archivedAt: null,
        createdAt: ts,
        updatedAt: ts,
      };
      forwardCol.pairedColumnId = pairedCol.id;
      columns.set(pairedCol.id, pairedCol);
      if (targetDb.id !== db.id) {
        targetDb.schemaVersion += 1;
        targetDb.updatedAt = ts;
      }
    }

    if (bumpVersion) {
      db.schemaVersion += 1;
      db.updatedAt = ts;
    }

    const hydratedCols = getDbColumns(db.id, true);
    const hydratedForward = hydratedCols.find((c) => c.id === forwardCol.id) ?? forwardCol;
    const hydratedPaired =
      pairedCol && targetDb
        ? getDbColumns(targetDb.id, true).find((c) => c.id === pairedCol!.id) ?? pairedCol
        : null;
    return { ok: true, column: hydratedForward, pairedColumn: hydratedPaired };
  };

  const resolveNaturalKeyConfig = (
    databaseId: string,
    useTitleFlag: boolean | undefined,
    colNames: string[] | undefined,
    colIds: string[] | undefined,
    fallback: { useTitle: boolean; colIds: string[] },
  ): { ok: true; useTitle: boolean; colIds: string[] } | { ok: false; response: Response } => {
    let useTitle = useTitleFlag ?? fallback.useTitle;
    if (colNames === undefined && colIds === undefined) {
      return { ok: true, useTitle, colIds: fallback.colIds };
    }
    const dbCols = getDbColumns(databaseId, false);
    const resolvedIds: string[] = [];
    const seen = new Set<string>();

    for (const raw of [...(colNames ?? []), ...(colIds ?? [])]) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (trimmed.toLowerCase() === "title") {
        useTitle = true;
        continue;
      }
      const match = dbCols.find((c) => c.id === trimmed || c.key === trimmed.toLowerCase());
      if (!match) {
        return {
          ok: false,
          response: errRes(
            400,
            "unknown_natural_key_column",
            `Natural key column "${trimmed}" does not match any active column`,
          ),
        };
      }
      if (match.kind === "relation" || match.kind === "files") {
        return {
          ok: false,
          response: errRes(
            400,
            "invalid_natural_key_column",
            `Column "${match.key}" of kind "${match.kind}" cannot be part of a natural key`,
          ),
        };
      }
      if (!seen.has(match.id)) {
        seen.add(match.id);
        resolvedIds.push(match.id);
      }
    }
    if (colNames !== undefined && colNames.length === 0 && useTitleFlag === undefined) {
      useTitle = false;
    }
    return { ok: true, useTitle, colIds: resolvedIds };
  };

  const hydrateRelationsByColumnId = (
    recordId: string,
    dbCols: readonly RecordColumn[],
    actor?: MemoryRecordsActor,
  ): Record<string, RecordHydratedRelationItem[]> => {
    const out: Record<string, RecordHydratedRelationItem[]> = {};
    for (const col of dbCols) {
      if (col.kind !== "relation") continue;
      const canonicalColId = col.isCanonicalEdgeOwner ? col.id : col.pairedColumnId;
      if (!canonicalColId) {
        out[col.id] = [];
        continue;
      }
      const matching = col.isCanonicalEdgeOwner
        ? relations
            .filter((e) => e.canonicalColumnId === canonicalColId && e.fromRecordId === recordId)
            .sort((a, b) => a.fromPosition - b.fromPosition)
            .map((e) => records.get(e.toRecordId))
        : relations
            .filter((e) => e.canonicalColumnId === canonicalColId && e.toRecordId === recordId)
            .sort((a, b) => a.toPosition - b.toPosition)
            .map((e) => records.get(e.fromRecordId));

      const items: RecordHydratedRelationItem[] = [];
      for (const target of matching) {
        if (!target || target.archivedAt !== null) continue;
        const targetDb = databases.get(target.databaseId);
        const canReadTarget =
          !actor || !targetDb || computeEffectivePermissions(targetDb, actor).read;
        if (!canReadTarget) {
          items.push({
            id: target.id,
            recordKey: null,
            title: "Private record",
            databaseId: target.databaseId,
            databasePath: undefined,
            redacted: true,
          });
        } else {
          items.push({
            id: target.id,
            recordKey: target.recordKey,
            title: target.title,
            databaseId: target.databaseId,
            databasePath: targetDb?.path,
          });
        }
      }
      out[col.id] = items;
    }
    return out;
  };

  const hydrateLinkedIssues = (recordId: string): RecordLinkedIssueSummary[] => {
    const result: RecordLinkedIssueSummary[] = [];
    for (const link of issueLinks) {
      if (link.recordId !== recordId) continue;
      const issue = ctx.findIssue(link.issueId);
      if (!issue) continue;
      result.push({
        linkId: link.id,
        issueId: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        status: issue.status,
        priority: issue.priority,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
        relationship: link.relationship,
        note: link.note,
        createdAt: link.createdAt,
      });
    }
    return result;
  };

  const hydrateAttachmentsForRecord = (
    row: StoredRecordRow,
    dbCols: readonly RecordColumn[],
  ): {
    attachmentsByColumnId: Record<string, RecordHydratedAttachment[]>;
    allAttachments: RecordHydratedAttachment[];
  } => {
    const attachmentsByColumnId: Record<string, RecordHydratedAttachment[]> = {};
    const allAttachments: RecordHydratedAttachment[] = [];

    for (const col of dbCols) {
      if (col.kind !== "files") continue;
      const raw = row.rawValues[col.id];
      const ids = Array.isArray(raw)
        ? raw.filter((v): v is string => typeof v === "string")
        : typeof raw === "string" && raw
          ? [raw]
          : [];
      const items: RecordHydratedAttachment[] = ids.map((assetId) => {
        const meta = uploadedAssets.get(assetId);
        const binding = recordAttachmentMeta.get(`${row.id}:${col.id}:${assetId}`);
        const contentType = meta?.contentType ?? "application/octet-stream";
        return {
          id: binding?.id ?? assetId,
          assetId,
          columnId: col.id,
          filename: meta?.filename ?? assetId,
          contentType,
          byteSize: meta?.byteSize ?? 0,
          mediaKind: classifyRecordAttachmentMediaKind(contentType),
          contentPath: `/api/assets/${assetId}/content`,
          metadata: binding?.metadata ? { ...binding.metadata } : {},
          createdAt: binding?.createdAt ?? meta?.createdAt ?? row.updatedAt,
        };
      });
      attachmentsByColumnId[col.id] = items;
      allAttachments.push(...items);
    }

    const inlineItems = inlineRecordAttachments.get(row.id) ?? [];
    allAttachments.push(...inlineItems);
    return { attachmentsByColumnId, allAttachments };
  };

  const toCompanyRecord = (
    row: StoredRecordRow,
    includeBody: boolean,
    actor?: MemoryRecordsActor,
  ): CompanyRecord => {
    const db = databases.get(row.databaseId);
    const dbCols = getDbColumns(row.databaseId, false);
    const rels = hydrateRelationsByColumnId(row.id, dbCols, actor);
    const { attachmentsByColumnId } = hydrateAttachmentsForRecord(row, dbCols);
    const props = projectRecordPropertiesOutput(
      dbCols,
      row.rawValues,
      rels,
      attachmentsByColumnId,
    );
    const linkedCount = issueLinks.filter((l) => l.recordId === row.id && ctx.findIssue(l.issueId)).length;
    const hasBody = Boolean(row.document && row.document.body.length > 0);
    return {
      id: row.id,
      companyId: row.companyId,
      databaseId: row.databaseId,
      databasePath: db?.path,
      title: row.title,
      properties: props,
      rawValues: { ...row.rawValues },
      relationsByColumnId: rels,
      attachmentsByColumnId,
      recordKey: row.recordKey,
      naturalKeyHash: row.naturalKeyHash,
      documentId: row.document?.documentId ?? null,
      hasBody,
      ...(includeBody ? { body: row.document?.body ?? null } : {}),
      externalRef: row.externalRef ? { ...row.externalRef } : null,
      generation: row.generation,
      position: row.position,
      linkedIssueCount: linkedCount,
      createdByUserId: row.createdByUserId,
      createdByAgentId: row.createdByAgentId,
      updatedByUserId: row.updatedByUserId,
      updatedByAgentId: row.updatedByAgentId,
      archivedAt: row.archivedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  };

  const toRecordDetail = (row: StoredRecordRow, actor?: MemoryRecordsActor): CompanyRecordDetail => {
    const dbCols = getDbColumns(row.databaseId, false);
    const { allAttachments } = hydrateAttachmentsForRecord(row, dbCols);
    return {
      ...toCompanyRecord(row, true, actor),
      body: row.document?.body ?? null,
      document: row.document ? { ...row.document } : null,
      linkedIssues: hydrateLinkedIssues(row.id),
      attachments: allAttachments,
    };
  };

  const resolveTargetRecordsInDb = (
    sourceDbId: string,
    targetDbId: string,
    targetRefs: readonly string[],
    actor?: MemoryRecordsActor,
    unlinkOnly = false,
  ): { ok: true; targets: StoredRecordRow[] } | { ok: false; response: Response } => {
    if (targetRefs.length === 0) return { ok: true, targets: [] };
    const targetDb = databases.get(targetDbId);
    if (!targetDb || targetDb.archivedAt !== null) {
      return {
        ok: false,
        response: errRes(404, "record_database_not_found", "Relation target database not found"),
      };
    }
    const canReadTarget =
      !actor || targetDbId === sourceDbId || computeEffectivePermissions(targetDb, actor).read;
    if (!canReadTarget && !unlinkOnly) {
      return {
        ok: false,
        response: errRes(
          403,
          "record_database_permission_denied",
          `Actor lacks "read" permission on relation target database`,
        ),
      };
    }
    const candidates = [...records.values()].filter(
      (r) => r.databaseId === targetDbId && r.archivedAt === null,
    );
    const resolved: StoredRecordRow[] = [];
    const seen = new Set<string>();

    for (const rawRef of targetRefs) {
      const ref = rawRef.trim();
      const byId = candidates.find((r) => r.id === ref);
      const matched = !canReadTarget
        ? byId
        : (byId ??
          candidates.find((r) => r.recordKey !== null && r.recordKey === ref) ??
          candidates.find((r) => r.recordKey !== null && r.recordKey.toLowerCase() === ref.toLowerCase()) ??
          candidates.find((r) => r.title === ref) ??
          candidates.find((r) => r.title.toLowerCase() === ref.toLowerCase()));
      if (!matched) {
        return {
          ok: false,
          response: errRes(400, "invalid_relation_target", `Target record "${ref}" not found`),
        };
      }
      if (!seen.has(matched.id)) {
        seen.add(matched.id);
        resolved.push(matched);
      }
    }
    return { ok: true, targets: resolved };
  };

  const applyRelationOperations = (
    recordRow: StoredRecordRow,
    dbCols: readonly RecordColumn[],
    opsByColId: Readonly<Record<string, RecordRelationInputOperation>>,
    actor?: MemoryRecordsActor,
  ): Response | null => {
    const resolvedOps: Array<{
      col: RecordColumn;
      canonicalColumnId: string;
      isForward: boolean;
      op: RecordRelationInputOperation;
      addRows: StoredRecordRow[];
      removeIds: Set<string>;
    }> = [];

    for (const [colId, op] of Object.entries(opsByColId)) {
      const col = dbCols.find((c) => c.id === colId);
      if (!col || col.kind !== "relation" || !col.relationTargetDatabaseId) continue;
      const canonicalColumnId = col.isCanonicalEdgeOwner ? col.id : col.pairedColumnId;
      if (!canonicalColumnId) continue;
      const isForward = col.isCanonicalEdgeOwner;
      const currentIds = relations
        .filter((e) =>
          e.canonicalColumnId === canonicalColumnId &&
          (isForward ? e.fromRecordId === recordRow.id : e.toRecordId === recordRow.id),
        )
        .map((e) => (isForward ? e.toRecordId : e.fromRecordId));

      if (op.mode === "replace") {
        const check = resolveTargetRecordsInDb(recordRow.databaseId, col.relationTargetDatabaseId, op.targets, actor);
        if (!check.ok) return check.response;
        if (col.required && check.targets.length === 0) {
          return errRes(400, "required", `Required relation column "${col.key}" cannot be empty`);
        }
        if ((col.config.cardinality ?? "many") === "one" && check.targets.length > 1) {
          return errRes(400, "cardinality_exceeded", `Relation column "${col.key}" accepts at most one target record`);
        }
        resolvedOps.push({ col, canonicalColumnId, isForward, op, addRows: check.targets, removeIds: new Set() });
      } else {
        const addCheck = resolveTargetRecordsInDb(recordRow.databaseId, col.relationTargetDatabaseId, op.add, actor);
        if (!addCheck.ok) return addCheck.response;
        const rmCheck = resolveTargetRecordsInDb(recordRow.databaseId, col.relationTargetDatabaseId, op.remove, actor, true);
        if (!rmCheck.ok) return rmCheck.response;
        const rmIds = new Set(rmCheck.targets.map((t) => t.id));
        const finalIds = new Set(currentIds.filter((id) => !rmIds.has(id)));
        for (const t of addCheck.targets) finalIds.add(t.id);
        if (col.required && finalIds.size === 0) {
          return errRes(400, "required", `Required relation column "${col.key}" cannot be empty`);
        }
        if ((col.config.cardinality ?? "many") === "one" && addCheck.targets.length > 1) {
          return errRes(400, "cardinality_exceeded", `Relation column "${col.key}" accepts at most one target record`);
        }
        resolvedOps.push({ col, canonicalColumnId, isForward, op, addRows: addCheck.targets, removeIds: rmIds });
      }
    }

    const ts = ctx.nowIso();
    for (const item of resolvedOps) {
      const { col, canonicalColumnId, isForward, op, addRows, removeIds } = item;
      const pairedCol = col.pairedColumnId ? columns.get(col.pairedColumnId) : null;
      const selfIsOne = (col.config.cardinality ?? "many") === "one";
      const targetIsOne = (pairedCol?.config.cardinality ?? "many") === "one";

      if (op.mode === "replace" || (selfIsOne && addRows.length === 1)) {
        for (let i = relations.length - 1; i >= 0; i -= 1) {
          const edge = relations[i]!;
          if (edge.canonicalColumnId !== canonicalColumnId) continue;
          const matchesSelf = isForward
            ? edge.fromRecordId === recordRow.id
            : edge.toRecordId === recordRow.id;
          if (matchesSelf) relations.splice(i, 1);
        }
      } else if (removeIds.size > 0) {
        for (let i = relations.length - 1; i >= 0; i -= 1) {
          const edge = relations[i]!;
          if (edge.canonicalColumnId !== canonicalColumnId) continue;
          const matchesPair = isForward
            ? edge.fromRecordId === recordRow.id && removeIds.has(edge.toRecordId)
            : edge.toRecordId === recordRow.id && removeIds.has(edge.fromRecordId);
          if (matchesPair) relations.splice(i, 1);
        }
      }

      for (let idx = 0; idx < addRows.length; idx += 1) {
        const target = addRows[idx]!;
        if (targetIsOne) {
          for (let i = relations.length - 1; i >= 0; i -= 1) {
            const edge = relations[i]!;
            if (edge.canonicalColumnId !== canonicalColumnId) continue;
            const matchesTarget = isForward
              ? edge.toRecordId === target.id
              : edge.fromRecordId === target.id;
            if (matchesTarget) relations.splice(i, 1);
          }
        }
        const fromId = isForward ? recordRow.id : target.id;
        const toId = isForward ? target.id : recordRow.id;
        const exists = relations.some(
          (e) =>
            e.canonicalColumnId === canonicalColumnId &&
            e.fromRecordId === fromId &&
            e.toRecordId === toId,
        );
        if (!exists) {
          relations.push({
            id: ctx.nextUuid(),
            canonicalColumnId,
            fromRecordId: fromId,
            toRecordId: toId,
            fromPosition: relations.length + idx,
            toPosition: relations.length + idx,
            createdAt: ts,
          });
        }
      }
    }
    return null;
  };

  const applyDocumentWrite = (
    row: StoredRecordRow,
    body: string | null | undefined,
    actor: MemoryRecordsActor,
    forceAllocate = false,
  ): void => {
    if (body === undefined) return;
    const ts = ctx.nowIso();
    const nextBody = body ?? "";
    if (!row.document) {
      if (!forceAllocate && nextBody.length === 0) return;
      row.document = {
        documentId: ctx.nextUuid(),
        format: "markdown",
        body: nextBody,
        latestRevisionId: ctx.nextUuid(),
        latestRevisionNumber: 1,
        updatedAt: ts,
        updatedByUserId: actor.userId,
        updatedByAgentId: actor.agentId,
      };
      return;
    }
    row.document = {
      ...row.document,
      body: nextBody,
      latestRevisionId: ctx.nextUuid(),
      latestRevisionNumber: row.document.latestRevisionNumber + 1,
      updatedAt: ts,
      updatedByUserId: actor.userId,
      updatedByAgentId: actor.agentId,
    };
  };

  const linkIssuesToRecord = (
    recordId: string,
    issueRefs: readonly string[],
    relationship: RecordIssueLinkRelationship = "related",
    note: string | null = null,
  ): Response | null => {
    const resolvedIssues: HeadlessIssueView[] = [];
    for (const ref of issueRefs) {
      const found = ctx.findIssue(ref);
      if (!found) {
        return errRes(404, "issue_not_found", `Issue "${ref}" not found`);
      }
      resolvedIssues.push(found);
    }
    const ts = ctx.nowIso();
    for (const issue of resolvedIssues) {
      const existing = issueLinks.find(
        (l) => l.recordId === recordId && l.issueId === issue.id,
      );
      if (existing) {
        existing.relationship = relationship;
        existing.note = note;
      } else {
        issueLinks.push({
          id: ctx.nextUuid(),
          recordId,
          issueId: issue.id,
          relationship,
          note,
          createdAt: ts,
        });
      }
    }
    return null;
  };

  const checkUniqueRecordConstraints = (
    databaseId: string,
    candidate: {
      ignoreRecordId?: string;
      recordKey: string | null;
      naturalKeyHash: string | null;
      externalRef: RecordExternalRef | null;
    },
  ): Response | null => {
    const extSig = externalRefSignature(candidate.externalRef);
    for (const row of records.values()) {
      if (row.databaseId !== databaseId || row.archivedAt !== null) continue;
      if (candidate.ignoreRecordId && row.id === candidate.ignoreRecordId) continue;
      if (candidate.recordKey && row.recordKey === candidate.recordKey) {
        return errRes(
          409,
          "record_key_conflict",
          `A record with recordKey "${candidate.recordKey}" already exists in this database`,
        );
      }
      if (extSig && externalRefSignature(row.externalRef) === extSig) {
        return errRes(
          409,
          "record_external_ref_conflict",
          "A record with the same external reference already exists in this database",
        );
      }
      if (candidate.naturalKeyHash && row.naturalKeyHash === candidate.naturalKeyHash) {
        return errRes(
          409,
          "record_natural_key_conflict",
          "A record with the same natural key already exists in this database",
        );
      }
    }
    return null;
  };

  const executeRecordQuery = (
    db: RecordDatabase,
    opts: {
      search?: string;
      filters: RecordFilterClause[];
      sorts: RecordSortClause[];
      includeBody: boolean;
      includeArchived: boolean;
      limit: number;
      cursor?: string | null;
    },
    actor?: MemoryRecordsActor,
  ): QueryCompanyRecordsResponse =>
    executeMemoryRecordQuery({
      rows: [...records.values()].filter((r) => r.databaseId === db.id),
      dbCols: getDbColumns(db.id, false),
      toCompanyRecord: (r, inc) => toCompanyRecord(r, inc, actor),
      ...opts,
    });

  return {
    ctx,
    databases,
    columns,
    views,
    permissions,
    records,
    relations,
    issueLinks,
    uploadedAssets,
    recordAttachmentMeta,
    inlineRecordAttachments,
    activeDatabases,
    findDatabase,
    getDbColumns,
    getDbViews,
    countActiveRecords,
    computeEffectivePermissions,
    assertPermission,
    toDatabaseSummary,
    toDatabaseDetail,
    buildColumnConfig,
    addColumnInternal,
    resolveNaturalKeyConfig,
    toCompanyRecord,
    toRecordDetail,
    applyRelationOperations,
    applyDocumentWrite,
    linkIssuesToRecord,
    checkUniqueRecordConstraints,
    executeRecordQuery,
  };
}

export type MemoryRecordsState = ReturnType<typeof createMemoryRecordsState>;

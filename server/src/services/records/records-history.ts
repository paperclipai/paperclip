import { and, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import {
  agents,
  authUsers,
  documentRevisions,
  documents,
  heartbeatRuns,
  issues,
  recordChanges,
  recordDatabasePermissions,
  recordDatabases,
  records,
  type CompanyRecordRow,
  type Db,
  type RecordColumnRow,
  type RecordDatabasePermissionRow,
  type RecordDatabaseRow,
} from "@paperclipai/db";
import type {
  ListRecordDocumentRevisionsQueryInput,
  ListRecordDocumentRevisionsResponse,
  ListRecordHistoryQueryInput,
  ListRecordHistoryResponse,
  RecordChangeActorType,
  RecordChangeEntryDiff,
  RecordChangeEventKind,
  RecordChangeIssueRef,
  RecordChangeIssueUpdateRef,
  RecordDocumentRevisionSummary,
  RecordExternalRef,
  RecordHistoryEntry,
  RecordHistoryRelatedRecordTitle,
  RestoreRecordDocumentRevisionInput,
  RestoreRecordDocumentRevisionResponse,
} from "@paperclipai/shared";
import { badRequest, conflict, notFound } from "../../errors.js";
import { issueReadSqlCondition } from "../authorization.js";
import { reconstructDocumentRevisionBodiesInTx } from "../document-revision-delta.js";
import {
  flushCoordinationUnblocksAfterRecordTx,
  onRecordPatchedInTx,
} from "../coordination/index.js";
import {
  assertDatabasePermission,
  decodeRefParam,
  evaluateEffectivePermissions,
  isUuid,
  RecordGenerationConflictError,
  toAuthorizationActorForRecords,
  type DbOrTx,
  type RecordServiceActor,
} from "./common.js";
import { findRecordWithDatabaseByIdOrThrow } from "./records-crud.js";
import {
  hydrateCompanyRecordDetailInTx,
  loadActiveColumnsForDatabase,
  upsertRecordDocumentInTx,
} from "./records-hydrate.js";
import { buildLowTrustSourceTrust, LOW_TRUST_QUARANTINED_BODY } from "../source-trust.js";
import {
  isUnreviewedPrePromotionTimestamp,
  redactQuarantinedDocumentSummary,
  redactQuarantinedHistoryChanges,
  resolveRecordWriteSourceTrust,
  shouldRedactQuarantinedRecordForActor,
  shouldRedactRecordDocumentRevisionForActor,
  shouldRedactRecordHistoryEntryForActor,
} from "./trust-policy.js";

// ---------------------------------------------------------------------------
// Value Equality & Sparse Diff Computation
// ---------------------------------------------------------------------------

function stableJsonValue(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJsonValue(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJsonValue(v)}`).join(",")}}`;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
  return stableJsonValue(a) === stableJsonValue(b);
}

function extractExternalRefFromRow(row: CompanyRecordRow): RecordExternalRef | null {
  if (!row.externalProvider || !row.externalId) return null;
  return {
    provider: row.externalProvider,
    objectType: row.externalObjectType ?? null,
    externalId: row.externalId,
    url: row.externalUrl ?? null,
    syncedAt: row.externalSyncedAt ? row.externalSyncedAt.toISOString() : null,
  };
}

function diffStringArrays(before: readonly string[], after: readonly string[]): {
  added: string[];
  removed: string[];
} {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  const added = after.filter((item) => !beforeSet.has(item));
  const removed = before.filter((item) => !afterSet.has(item));
  return { added, removed };
}

export function extractRelationTargetIdsByColId(
  relations:
    | Record<string, { id: string } | ReadonlyArray<{ id: string }> | null>
    | undefined,
  columns: readonly RecordColumnRow[],
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (!relations) return map;
  for (const col of columns) {
    if (col.kind !== "relation") continue;
    const raw = relations[col.key];
    if (!raw) {
      map.set(col.id, []);
    } else if (Array.isArray(raw)) {
      map.set(
        col.id,
        raw.map((item) => item.id),
      );
    } else if (typeof raw === "object" && "id" in raw && typeof raw.id === "string") {
      map.set(col.id, [raw.id]);
    }
  }
  return map;
}

export function computeRecordCreationChanges(params: {
  title: string;
  values: Record<string, unknown>;
  columns: readonly RecordColumnRow[];
  recordKey?: string | null;
  documentRevisionNumber?: number | null;
  relations?: ReadonlyMap<string, readonly string[]>;
  addedIssues?: readonly RecordChangeIssueRef[];
}): RecordChangeEntryDiff[] {
  const changes: RecordChangeEntryDiff[] = [
    { field: "title", from: null, to: params.title },
  ];
  if (params.recordKey) {
    changes.push({ field: "recordKey", from: null, to: params.recordKey });
  }
  const colById = new Map(params.columns.map((c) => [c.id, c]));
  for (const [colId, val] of Object.entries(params.values ?? {})) {
    if (val === null || val === undefined) continue;
    if (Array.isArray(val) && val.length === 0) continue;
    const col = colById.get(colId);
    if (!col) continue;
    if (col.kind === "multi_select" && Array.isArray(val)) {
      changes.push({
        colId: col.id,
        colKey: col.key,
        colName: col.name,
        kind: col.kind,
        added: val,
        removed: [],
      });
    } else {
      changes.push({
        colId: col.id,
        colKey: col.key,
        colName: col.name,
        kind: col.kind,
        from: null,
        to: val,
      });
    }
  }
  if (params.relations) {
    for (const [colId, targetIds] of params.relations.entries()) {
      if (targetIds.length === 0) continue;
      const col = colById.get(colId);
      changes.push({
        colId,
        colKey: col?.key ?? colId,
        ...(col?.name ? { colName: col.name } : {}),
        kind: "relation",
        added: [...targetIds],
        removed: [],
      });
    }
  }
  if (params.addedIssues && params.addedIssues.length > 0) {
    changes.push({
      field: "issues",
      added: [...params.addedIssues],
      removed: [],
    });
  }
  if (params.documentRevisionNumber) {
    changes.push({
      field: "document",
      fromRevisionNumber: null,
      toRevisionNumber: params.documentRevisionNumber,
    });
  }
  return changes;
}

export function computeRecordPatchChanges(params: {
  beforeRow: CompanyRecordRow;
  afterRow: CompanyRecordRow;
  allColumns: readonly RecordColumnRow[];
  beforeRelations?: ReadonlyMap<string, readonly string[]>;
  afterRelations?: ReadonlyMap<string, readonly string[]>;
  issueChanges?: {
    added: readonly RecordChangeIssueRef[];
    updated?: readonly RecordChangeIssueUpdateRef[];
  } | null;
  documentChange?: {
    fromRevisionNumber: number | null;
    toRevisionNumber: number;
    restoredFromRevisionNumber?: number | null;
    changeSummary?: string | null;
  } | null;
}): {
  eventKind: RecordChangeEventKind;
  changes: RecordChangeEntryDiff[];
} {
  const {
    beforeRow,
    afterRow,
    allColumns,
    beforeRelations,
    afterRelations,
    issueChanges,
    documentChange,
  } = params;
  const changes: RecordChangeEntryDiff[] = [];

  if (beforeRow.title !== afterRow.title) {
    changes.push({ field: "title", from: beforeRow.title, to: afterRow.title });
  }
  if ((beforeRow.recordKey ?? null) !== (afterRow.recordKey ?? null)) {
    changes.push({
      field: "recordKey",
      from: beforeRow.recordKey ?? null,
      to: afterRow.recordKey ?? null,
    });
  }
  const beforeExt = extractExternalRefFromRow(beforeRow);
  const afterExt = extractExternalRefFromRow(afterRow);
  if (!valuesEqual(beforeExt, afterExt)) {
    changes.push({ field: "externalRef", from: beforeExt, to: afterExt });
  }
  const beforeArchived = beforeRow.archivedAt !== null;
  const afterArchived = afterRow.archivedAt !== null;
  if (beforeArchived !== afterArchived) {
    changes.push({ field: "archived", from: beforeArchived, to: afterArchived });
  }

  const colById = new Map(allColumns.map((c) => [c.id, c]));
  const beforeValues = beforeRow.values ?? {};
  const afterValues = afterRow.values ?? {};
  const allColIds = new Set([...Object.keys(beforeValues), ...Object.keys(afterValues)]);

  for (const colId of allColIds) {
    const beforeVal = beforeValues[colId] ?? null;
    const afterVal = afterValues[colId] ?? null;
    if (valuesEqual(beforeVal, afterVal)) continue;

    const col = colById.get(colId);
    const colKey = col?.key ?? colId;
    const colName = col?.name;
    const kind = col?.kind ?? "text";

    if (kind === "multi_select") {
      const beforeArr = Array.isArray(beforeVal)
        ? beforeVal.filter((v): v is string => typeof v === "string")
        : [];
      const afterArr = Array.isArray(afterVal)
        ? afterVal.filter((v): v is string => typeof v === "string")
        : [];
      const { added, removed } = diffStringArrays(beforeArr, afterArr);
      if (added.length > 0 || removed.length > 0) {
        changes.push({
          colId,
          colKey,
          ...(colName ? { colName } : {}),
          kind,
          added,
          removed,
        });
      }
    } else {
      changes.push({
        colId,
        colKey,
        ...(colName ? { colName } : {}),
        kind,
        from: beforeVal,
        to: afterVal,
      });
    }
  }

  if (beforeRelations && afterRelations) {
    const relColIds = new Set([...beforeRelations.keys(), ...afterRelations.keys()]);
    for (const colId of relColIds) {
      const beforeIds = beforeRelations.get(colId) ?? [];
      const afterIds = afterRelations.get(colId) ?? [];
      const { added, removed } = diffStringArrays(beforeIds, afterIds);
      if (added.length === 0 && removed.length === 0) continue;
      const col = colById.get(colId);
      changes.push({
        colId,
        colKey: col?.key ?? colId,
        ...(col?.name ? { colName: col.name } : {}),
        kind: "relation",
        added,
        removed,
      });
    }
  }

  if (
    issueChanges &&
    (issueChanges.added.length > 0 || (issueChanges.updated?.length ?? 0) > 0)
  ) {
    changes.push({
      field: "issues",
      added: [...issueChanges.added],
      removed: [],
      ...(issueChanges.updated && issueChanges.updated.length > 0
        ? { updated: [...issueChanges.updated] }
        : {}),
    });
  }

  if (documentChange) {
    changes.push({
      field: "document",
      fromRevisionNumber: documentChange.fromRevisionNumber,
      toRevisionNumber: documentChange.toRevisionNumber,
      ...(documentChange.restoredFromRevisionNumber != null
        ? { restoredFromRevisionNumber: documentChange.restoredFromRevisionNumber }
        : {}),
      ...(documentChange.changeSummary ? { changeSummary: documentChange.changeSummary } : {}),
    });
  }

  // Classify eventKind from the actual changes produced
  let eventKind: RecordChangeEventKind = "updated";
  if (changes.length === 1) {
    const only = changes[0]!;
    if ("field" in only && only.field === "archived") {
      eventKind = only.to === true ? "archived" : "restored";
    } else if ("field" in only && only.field === "document") {
      eventKind = "document_updated";
    } else if ("field" in only && only.field === "issues") {
      eventKind = "issues_changed";
    } else if ("kind" in only && only.kind === "relation") {
      eventKind = "relations_changed";
    }
  } else if (
    changes.length > 0 &&
    changes.every((c) => "kind" in c && c.kind === "relation")
  ) {
    eventKind = "relations_changed";
  }

  return { eventKind, changes };
}

// ---------------------------------------------------------------------------
// Atomic Audit Log Writer
// ---------------------------------------------------------------------------

async function resolveValidRunIdForAuditInTx(
  tx: DbOrTx,
  companyId: string,
  runId: string | null | undefined,
): Promise<string | null> {
  if (!runId || !isUuid(runId)) return null;
  const [found] = await tx
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)))
    .limit(1);
  return found?.id ?? null;
}

export async function appendRecordChangeInTx(params: {
  tx: DbOrTx;
  companyId: string;
  databaseId: string;
  recordId: string;
  generation: number;
  eventKind: RecordChangeEventKind;
  changes: RecordChangeEntryDiff[];
  documentRevisionId?: string | null;
  actor?: RecordServiceActor;
  createdAt?: Date;
}): Promise<void> {
  const {
    tx,
    companyId,
    databaseId,
    recordId,
    generation,
    eventKind,
    changes,
    documentRevisionId,
    actor,
    createdAt,
  } = params;

  // No-op suppression: never persist an empty audit row for updates.
  if (eventKind !== "created" && changes.length === 0 && !documentRevisionId) {
    return;
  }

  const actorType: RecordChangeActorType =
    actor?.actorType === "agent"
      ? "agent"
      : actor?.actorType === "user"
        ? "user"
        : "system";
  const actorUserId = actor?.userId ?? null;
  const actorAgentId = actor?.agentId ?? null;
  const actorRunId = await resolveValidRunIdForAuditInTx(tx, companyId, actor?.runId);

  await tx.insert(recordChanges).values({
    companyId,
    databaseId,
    recordId,
    generation,
    eventKind,
    actorType,
    actorUserId,
    actorAgentId,
    actorRunId,
    changes,
    documentRevisionId: documentRevisionId ?? null,
    createdAt: createdAt ?? new Date(),
  });
}

// ---------------------------------------------------------------------------
// Cursor Helpers
// ---------------------------------------------------------------------------

function encodeCursor(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeHistoryCursor(raw: string): { g: number; t: Date | null; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as {
      g?: unknown;
      t?: unknown;
      id?: unknown;
    };
    if (
      typeof parsed?.g === "number" &&
      Number.isInteger(parsed.g) &&
      typeof parsed?.id === "string" &&
      isUuid(parsed.id)
    ) {
      let t: Date | null = null;
      if (typeof parsed.t === "string") {
        const d = new Date(parsed.t);
        if (Number.isNaN(d.getTime())) {
          throw new Error("Invalid timestamp");
        }
        t = d;
      }
      return { g: parsed.g, t, id: parsed.id };
    }
  } catch {
    // fall through
  }
  throw badRequest("Invalid history cursor");
}

function decodeRevisionCursor(raw: string): { r: number } {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as {
      r?: unknown;
    };
    if (typeof parsed?.r === "number" && Number.isInteger(parsed.r) && parsed.r > 0) {
      return { r: parsed.r };
    }
  } catch {
    // fall through
  }
  throw badRequest("Invalid revision cursor");
}

// ---------------------------------------------------------------------------
// Phase 2: Read Record Property Change Audit Log
// ---------------------------------------------------------------------------

export async function listRecordHistory(
  db: Db,
  companyId: string,
  recordId: string,
  query: ListRecordHistoryQueryInput,
  actor?: RecordServiceActor,
): Promise<ListRecordHistoryResponse> {
  const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
    db,
    companyId,
    recordId,
    { includeArchived: true },
  );
  await assertDatabasePermission(db, databaseRow, actor, "read");

  const limit = Math.min(Math.max(query.limit ?? 30, 1), 100);
  const conditions = [
    eq(recordChanges.companyId, companyId),
    eq(recordChanges.recordId, recordRow.id),
  ];

  if (query.kind) {
    if (query.kind === "document_updated") {
      conditions.push(
        or(
          eq(recordChanges.eventKind, "document_updated"),
          isNotNull(recordChanges.documentRevisionId),
          sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${recordChanges.changes}) AS elem WHERE elem->>'field' = 'document')`,
        )!,
      );
    } else if (query.kind === "relations_changed") {
      conditions.push(
        or(
          eq(recordChanges.eventKind, "relations_changed"),
          sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${recordChanges.changes}) AS elem WHERE elem->>'kind' = 'relation')`,
        )!,
      );
    } else if (query.kind === "issues_changed") {
      conditions.push(
        or(
          eq(recordChanges.eventKind, "issues_changed"),
          sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${recordChanges.changes}) AS elem WHERE elem->>'field' = 'issues')`,
        )!,
      );
    } else if (query.kind === "attachments_changed") {
      conditions.push(
        or(
          eq(recordChanges.eventKind, "attachments_changed"),
          sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${recordChanges.changes}) AS elem WHERE elem->>'field' = 'attachments')`,
        )!,
      );
    } else if (query.kind === "updated") {
      conditions.push(
        or(
          eq(recordChanges.eventKind, "updated"),
          sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${recordChanges.changes}) AS elem WHERE (elem ? 'colId' AND elem->>'kind' <> 'relation') OR elem->>'field' IN ('title', 'recordKey', 'externalRef', 'archived', 'position'))`,
        )!,
      );
    } else {
      conditions.push(eq(recordChanges.eventKind, query.kind));
    }
  }
  if (query.actorType) {
    conditions.push(eq(recordChanges.actorType, query.actorType));
  }
  if (query.columnId) {
    const containment = JSON.stringify([{ colId: query.columnId }]);
    conditions.push(sql`${recordChanges.changes} @> ${containment}::jsonb`);
  }
  if (query.cursor) {
    const cur = decodeHistoryCursor(query.cursor);
    if (cur.t) {
      conditions.push(
        or(
          lt(recordChanges.generation, cur.g),
          and(eq(recordChanges.generation, cur.g), lt(recordChanges.createdAt, cur.t)),
          and(
            eq(recordChanges.generation, cur.g),
            eq(recordChanges.createdAt, cur.t),
            lt(recordChanges.id, cur.id),
          ),
        )!,
      );
    } else {
      conditions.push(
        or(
          lt(recordChanges.generation, cur.g),
          and(eq(recordChanges.generation, cur.g), lt(recordChanges.id, cur.id)),
        )!,
      );
    }
  }

  const rows = await db
    .select({
      change: recordChanges,
      documentRevisionNumber: documentRevisions.revisionNumber,
    })
    .from(recordChanges)
    .leftJoin(
      documentRevisions,
      eq(documentRevisions.id, recordChanges.documentRevisionId),
    )
    .where(and(...conditions))
    .orderBy(desc(recordChanges.generation), desc(recordChanges.createdAt), desc(recordChanges.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;

  // Hydrate actor labels in parallel batch queries
  const userIds = [
    ...new Set(
      pageRows
        .map((r) => r.change.actorUserId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
  const agentIds = [
    ...new Set(
      pageRows
        .map((r) => r.change.actorAgentId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];

  // Collect relation target record IDs and linked issue IDs referenced in sparse diffs
  const relatedRecordIds = new Set<string>();
  const referencedIssueIds = new Set<string>();
  for (const row of pageRows) {
    for (const diff of row.change.changes ?? []) {
      if ("kind" in diff && diff.kind === "relation") {
        for (const id of diff.added ?? []) {
          if (typeof id === "string" && isUuid(id)) relatedRecordIds.add(id);
        }
        for (const id of diff.removed ?? []) {
          if (typeof id === "string" && isUuid(id)) relatedRecordIds.add(id);
        }
      } else if ("field" in diff && diff.field === "issues") {
        for (const ref of diff.added ?? []) {
          if (typeof ref.issueId === "string" && isUuid(ref.issueId)) {
            referencedIssueIds.add(ref.issueId);
          }
        }
        for (const ref of diff.removed ?? []) {
          if (typeof ref.issueId === "string" && isUuid(ref.issueId)) {
            referencedIssueIds.add(ref.issueId);
          }
        }
        for (const ref of diff.updated ?? []) {
          if (typeof ref.issueId === "string" && isUuid(ref.issueId)) {
            referencedIssueIds.add(ref.issueId);
          }
        }
      }
    }
  }

  const issueReadCond =
    referencedIssueIds.size > 0 && actor
      ? await issueReadSqlCondition(db, toAuthorizationActorForRecords(actor, companyId))
      : undefined;

  const [userRows, agentRows, targetRecordRows, visibleIssueRows] = await Promise.all([
    userIds.length > 0
      ? db
          .select({ id: authUsers.id, name: authUsers.name, email: authUsers.email })
          .from(authUsers)
          .where(inArray(authUsers.id, userIds))
      : Promise.resolve([]),
    agentIds.length > 0
      ? db
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), inArray(agents.id, agentIds)))
      : Promise.resolve([]),
    relatedRecordIds.size > 0
      ? db
          .select({
            id: records.id,
            title: records.title,
            sourceTrust: records.sourceTrust,
            databaseId: records.databaseId,
            databaseAccessMode: recordDatabases.accessMode,
            databaseCreatedByUserId: recordDatabases.createdByUserId,
          })
          .from(records)
          .innerJoin(recordDatabases, eq(recordDatabases.id, records.databaseId))
          .where(
            and(
              eq(records.companyId, companyId),
              inArray(records.id, [...relatedRecordIds]),
            ),
          )
      : Promise.resolve([]),
    referencedIssueIds.size > 0
      ? db
          .select({ id: issues.id })
          .from(issues)
          .where(
            and(
              eq(issues.companyId, companyId),
              inArray(issues.id, [...referencedIssueIds]),
              isNull(issues.hiddenAt),
              ...(issueReadCond ? [issueReadCond] : []),
            ),
          )
      : Promise.resolve([]),
  ]);

  const visibleIssueIdSet = new Set(visibleIssueRows.map((r) => r.id));

  const userLabelMap = new Map(
    userRows.map((u) => [u.id, (u.name && u.name.trim()) || u.email || u.id]),
  );
  const agentLabelMap = new Map(agentRows.map((a) => [a.id, a.name]));

  // Permission-check relation targets so restricted-database titles are never leaked
  const relatedTitleMap = new Map<string, RecordHistoryRelatedRecordTitle>();
  if (targetRecordRows.length > 0) {
    const unreadableDbIds = new Set<string>();
    if (actor) {
      const targetDbMeta = new Map<
        string,
        { accessMode: RecordDatabaseRow["accessMode"]; createdByUserId: string | null }
      >();
      for (const tr of targetRecordRows) {
        targetDbMeta.set(tr.databaseId, {
          accessMode: tr.databaseAccessMode,
          createdByUserId: tr.databaseCreatedByUserId ?? null,
        });
      }
      const permRows = await db
        .select()
        .from(recordDatabasePermissions)
        .where(
          and(
            eq(recordDatabasePermissions.companyId, companyId),
            inArray(recordDatabasePermissions.databaseId, [...targetDbMeta.keys()]),
          ),
        );
      const permsByDbId = new Map<string, RecordDatabasePermissionRow[]>();
      for (const p of permRows) {
        const list = permsByDbId.get(p.databaseId) ?? [];
        list.push(p);
        permsByDbId.set(p.databaseId, list);
      }
      for (const [dbId, meta] of targetDbMeta.entries()) {
        if (!evaluateEffectivePermissions(actor, meta, permsByDbId.get(dbId) ?? []).read) {
          unreadableDbIds.add(dbId);
        }
      }
    }

    for (const tr of targetRecordRows) {
      if (unreadableDbIds.has(tr.databaseId)) {
        relatedTitleMap.set(tr.id, { title: "Private record", redacted: true });
      } else if (shouldRedactQuarantinedRecordForActor(tr.sourceTrust, actor)) {
        relatedTitleMap.set(tr.id, { title: LOW_TRUST_QUARANTINED_BODY, redacted: true });
      } else {
        relatedTitleMap.set(tr.id, { title: tr.title, redacted: false });
      }
    }
  }

  const entries: RecordHistoryEntry[] = pageRows.map(({ change, documentRevisionNumber }) => {
    let actorLabel: string | null = null;
    if (change.actorType === "agent" && change.actorAgentId) {
      actorLabel = agentLabelMap.get(change.actorAgentId) ?? "Agent";
    } else if (change.actorType === "user" && change.actorUserId) {
      actorLabel = userLabelMap.get(change.actorUserId) ?? "User";
    } else {
      actorLabel = "System";
    }

    const entryRelatedTitles: Record<string, RecordHistoryRelatedRecordTitle> = {};
    const sanitizedChanges: RecordChangeEntryDiff[] = (change.changes ?? []).map((diff) => {
      if ("kind" in diff && diff.kind === "relation") {
        for (const id of [...(diff.added ?? []), ...(diff.removed ?? [])]) {
          if (typeof id === "string") {
            const resolved = relatedTitleMap.get(id);
            if (resolved) {
              entryRelatedTitles[id] = resolved;
            }
          }
        }
        return diff;
      }
      if ("field" in diff && diff.field === "issues") {
        const sanitizeIssueRef = (ref: RecordChangeIssueRef): RecordChangeIssueRef => {
          if (!ref.issueId || !visibleIssueIdSet.has(ref.issueId)) {
            return { issueId: null, identifier: null, redacted: true };
          }
          return ref;
        };
        const sanitizeIssueUpdateRef = (
          ref: RecordChangeIssueUpdateRef,
        ): RecordChangeIssueUpdateRef => {
          if (!ref.issueId || !visibleIssueIdSet.has(ref.issueId)) {
            return { issueId: null, identifier: null, redacted: true };
          }
          return ref;
        };
        return {
          field: "issues",
          added: (diff.added ?? []).map(sanitizeIssueRef),
          removed: (diff.removed ?? []).map(sanitizeIssueRef),
          ...(diff.updated && diff.updated.length > 0
            ? { updated: diff.updated.map(sanitizeIssueUpdateRef) }
            : {}),
        };
      }
      return diff;
    });

    const finalChanges = shouldRedactRecordHistoryEntryForActor(
      recordRow.sourceTrust,
      change.createdAt,
      actor,
    )
      ? redactQuarantinedHistoryChanges(sanitizedChanges)
      : sanitizedChanges;

    return {
      id: change.id,
      companyId: change.companyId,
      databaseId: change.databaseId,
      recordId: change.recordId,
      generation: change.generation,
      eventKind: change.eventKind,
      actorType: change.actorType,
      actorUserId: change.actorUserId ?? null,
      actorAgentId: change.actorAgentId ?? null,
      actorRunId: change.actorRunId ?? null,
      actorLabel,
      changes: finalChanges,
      documentRevisionId: change.documentRevisionId ?? null,
      documentRevisionNumber: documentRevisionNumber ?? null,
      createdAt: change.createdAt.toISOString(),
      ...(Object.keys(entryRelatedTitles).length > 0
        ? { relatedRecordTitles: entryRelatedTitles }
        : {}),
    };
  });

  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && lastRow
      ? encodeCursor({
          g: lastRow.change.generation,
          t: lastRow.change.createdAt.toISOString(),
          id: lastRow.change.id,
        })
      : null;

  return { entries, nextCursor };
}

// ---------------------------------------------------------------------------
// Phase 1: Record Document Revision List / Get / Restore
// ---------------------------------------------------------------------------

export async function listRecordDocumentRevisions(
  db: Db,
  companyId: string,
  recordId: string,
  query: ListRecordDocumentRevisionsQueryInput,
  actor?: RecordServiceActor,
): Promise<ListRecordDocumentRevisionsResponse> {
  const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
    db,
    companyId,
    recordId,
    { includeArchived: true },
  );
  await assertDatabasePermission(db, databaseRow, actor, "read");

  if (!recordRow.documentId) {
    return {
      documentId: null,
      latestRevisionId: null,
      latestRevisionNumber: 0,
      revisions: [],
      nextCursor: null,
    };
  }

  const [docRow] = await db
    .select({
      id: documents.id,
      latestRevisionId: documents.latestRevisionId,
      latestRevisionNumber: documents.latestRevisionNumber,
    })
    .from(documents)
    .where(and(eq(documents.companyId, companyId), eq(documents.id, recordRow.documentId)))
    .limit(1);

  if (!docRow) {
    return {
      documentId: null,
      latestRevisionId: null,
      latestRevisionNumber: 0,
      revisions: [],
      nextCursor: null,
    };
  }

  const limit = Math.min(Math.max(query.limit ?? 30, 1), 100);
  const includeBody = query.includeBody === true;
  const conditions = [
    eq(documentRevisions.companyId, companyId),
    eq(documentRevisions.documentId, docRow.id),
  ];
  if (query.cursor) {
    const cur = decodeRevisionCursor(query.cursor);
    conditions.push(lt(documentRevisions.revisionNumber, cur.r));
  }

  const rows = await db
    .select({
      id: documentRevisions.id,
      documentId: documentRevisions.documentId,
      revisionNumber: documentRevisions.revisionNumber,
      title: documentRevisions.title,
      format: documentRevisions.format,
      body: includeBody ? documentRevisions.body : sql<string>`''`,
      storageMode: documentRevisions.storageMode,
      baseRevisionNumber: documentRevisions.baseRevisionNumber,
      bodyLength: sql<number>`coalesce(${documentRevisions.bodyLength}, char_length(${documentRevisions.body}))::int`,
      changeSummary: documentRevisions.changeSummary,
      createdByAgentId: documentRevisions.createdByAgentId,
      createdByUserId: documentRevisions.createdByUserId,
      createdByRunId: documentRevisions.createdByRunId,
      createdAt: documentRevisions.createdAt,
    })
    .from(documentRevisions)
    .where(and(...conditions))
    .orderBy(desc(documentRevisions.revisionNumber))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;

  const redactByRowId = new Map<string, boolean>();
  for (const row of pageRows) {
    redactByRowId.set(
      row.id,
      shouldRedactRecordDocumentRevisionForActor(
        recordRow.sourceTrust,
        row.createdAt,
        docRow.latestRevisionId === row.id,
        actor,
      ),
    );
  }
  const unredactedRows = pageRows.filter((row) => !redactByRowId.get(row.id));
  const reconstructedBodies =
    includeBody && unredactedRows.length > 0
      ? await reconstructDocumentRevisionBodiesInTx(db, docRow.id, unredactedRows)
      : null;

  const revisions: RecordDocumentRevisionSummary[] = pageRows.map((row) => {
    const redactRow = redactByRowId.get(row.id) ?? false;
    return {
      id: row.id,
      documentId: row.documentId,
      revisionNumber: row.revisionNumber,
      title: redactRow ? LOW_TRUST_QUARANTINED_BODY : (row.title ?? null),
      format: row.format,
      ...(includeBody
        ? {
            body: redactRow
              ? LOW_TRUST_QUARANTINED_BODY
              : (reconstructedBodies?.get(row.id) ?? row.body),
          }
        : {}),
      bodyLength: redactRow ? LOW_TRUST_QUARANTINED_BODY.length : row.bodyLength,
      changeSummary: redactRow ? null : (row.changeSummary ?? null),
      createdByAgentId: row.createdByAgentId ?? null,
      createdByUserId: row.createdByUserId ?? null,
      createdByRunId: row.createdByRunId ?? null,
      createdAt: row.createdAt.toISOString(),
      isLatest: docRow.latestRevisionId === row.id,
    };
  });

  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && lastRow ? encodeCursor({ r: lastRow.revisionNumber }) : null;

  return {
    documentId: docRow.id,
    latestRevisionId: docRow.latestRevisionId ?? null,
    latestRevisionNumber: docRow.latestRevisionNumber,
    revisions,
    nextCursor,
  };
}

function buildDocumentRevisionRefCondition(decodedRef: string) {
  if (isUuid(decodedRef)) {
    return eq(documentRevisions.id, decodedRef);
  }
  if (/^[1-9]\d*$/.test(decodedRef)) {
    const revNum = Number(decodedRef);
    if (Number.isSafeInteger(revNum) && revNum > 0) {
      return eq(documentRevisions.revisionNumber, revNum);
    }
  }
  return null;
}

export async function getRecordDocumentRevision(
  db: Db,
  companyId: string,
  recordId: string,
  revisionId: string,
  actor?: RecordServiceActor,
): Promise<RecordDocumentRevisionSummary> {
  const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
    db,
    companyId,
    recordId,
    { includeArchived: true },
  );
  await assertDatabasePermission(db, databaseRow, actor, "read");

  const decodedRevId = decodeRefParam(revisionId);
  const revRefCond = buildDocumentRevisionRefCondition(decodedRevId);
  if (!recordRow.documentId || !revRefCond) {
    throw notFound("Document revision not found");
  }

  const [row] = await db
    .select({
      id: documentRevisions.id,
      documentId: documentRevisions.documentId,
      revisionNumber: documentRevisions.revisionNumber,
      title: documentRevisions.title,
      format: documentRevisions.format,
      body: documentRevisions.body,
      storageMode: documentRevisions.storageMode,
      baseRevisionNumber: documentRevisions.baseRevisionNumber,
      bodyLength: sql<number>`coalesce(${documentRevisions.bodyLength}, char_length(${documentRevisions.body}))::int`,
      changeSummary: documentRevisions.changeSummary,
      createdByAgentId: documentRevisions.createdByAgentId,
      createdByUserId: documentRevisions.createdByUserId,
      createdByRunId: documentRevisions.createdByRunId,
      createdAt: documentRevisions.createdAt,
      latestRevisionId: documents.latestRevisionId,
    })
    .from(documentRevisions)
    .innerJoin(documents, eq(documents.id, documentRevisions.documentId))
    .where(
      and(
        eq(documentRevisions.companyId, companyId),
        eq(documentRevisions.documentId, recordRow.documentId),
        revRefCond,
      ),
    )
    .limit(1);

  if (!row) {
    throw notFound("Document revision not found");
  }

  const isLatest = row.latestRevisionId === row.id;
  const redactRevision = shouldRedactRecordDocumentRevisionForActor(
    recordRow.sourceTrust,
    row.createdAt,
    isLatest,
    actor,
  );
  const bodies = redactRevision
    ? null
    : await reconstructDocumentRevisionBodiesInTx(db, row.documentId, [row]);
  const body = redactRevision
    ? LOW_TRUST_QUARANTINED_BODY
    : (bodies?.get(row.id) ?? row.body);

  return {
    id: row.id,
    documentId: row.documentId,
    revisionNumber: row.revisionNumber,
    title: redactRevision ? LOW_TRUST_QUARANTINED_BODY : (row.title ?? null),
    format: row.format,
    body,
    bodyLength: body.length,
    changeSummary: redactRevision ? null : (row.changeSummary ?? null),
    createdByAgentId: row.createdByAgentId ?? null,
    createdByUserId: row.createdByUserId ?? null,
    createdByRunId: row.createdByRunId ?? null,
    createdAt: row.createdAt.toISOString(),
    isLatest,
  };
}

export async function restoreRecordDocumentRevision(
  db: Db,
  companyId: string,
  recordId: string,
  revisionId: string,
  input: RestoreRecordDocumentRevisionInput,
  actor?: RecordServiceActor,
): Promise<RestoreRecordDocumentRevisionResponse> {
  const newlySatisfiedIds: string[] = [];
  const res = await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const prelim = await findRecordWithDatabaseByIdOrThrow(tx, companyId, recordId);
    await assertDatabasePermission(tx, prelim.databaseRow, actor, "update");
    const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(
      tx,
      companyId,
      recordId,
      { forUpdate: true },
    );

    const activeColumns = await loadActiveColumnsForDatabase(tx, companyId, databaseRow.id);

    if (
      input.expectedGeneration !== undefined &&
      recordRow.generation !== input.expectedGeneration
    ) {
      const currentDetail = await hydrateCompanyRecordDetailInTx({
        tx,
        companyId,
        database: databaseRow,
        recordRow,
        activeColumns,
        actor,
      });
      throw new RecordGenerationConflictError(currentDetail);
    }

    const decodedRevId = decodeRefParam(revisionId);
    const revRefCond = buildDocumentRevisionRefCondition(decodedRevId);
    if (!recordRow.documentId || !revRefCond) {
      throw notFound("Document revision not found");
    }

    const [docRow] = await tx
      .select()
      .from(documents)
      .where(and(eq(documents.companyId, companyId), eq(documents.id, recordRow.documentId)))
      .for("update")
      .limit(1);

    if (!docRow) {
      throw notFound("Document not found");
    }

    const [targetRev] = await tx
      .select({
        id: documentRevisions.id,
        documentId: documentRevisions.documentId,
        revisionNumber: documentRevisions.revisionNumber,
        body: documentRevisions.body,
        storageMode: documentRevisions.storageMode,
        baseRevisionNumber: documentRevisions.baseRevisionNumber,
        createdAt: documentRevisions.createdAt,
      })
      .from(documentRevisions)
      .where(
        and(
          eq(documentRevisions.companyId, companyId),
          eq(documentRevisions.documentId, docRow.id),
          revRefCond,
        ),
      )
      .limit(1);

    if (!targetRev) {
      throw notFound("Document revision not found");
    }
    if (docRow.latestRevisionId === targetRev.id) {
      throw conflict("Selected revision is already the latest revision", {
        currentRevisionId: docRow.latestRevisionId,
      });
    }

    const bodies = await reconstructDocumentRevisionBodiesInTx(tx, docRow.id, [targetRev]);
    const restoredBody = bodies.get(targetRev.id) ?? targetRev.body;
    const changeSummary = `Restored from revision ${targetRev.revisionNumber}`;

    const beforeDocMeta = {
      latestBody: docRow.latestBody,
      latestRevisionNumber: docRow.latestRevisionNumber,
    };

    const upserted = await upsertRecordDocumentInTx({
      tx,
      companyId,
      existingDocumentId: docRow.id,
      title: recordRow.title,
      body: restoredBody,
      changeSummary,
      actor,
    });

    const now = new Date();
    const restoredPrePromotionTrust = isUnreviewedPrePromotionTimestamp(
      recordRow.sourceTrust,
      targetRev.createdAt,
    )
      ? buildLowTrustSourceTrust({
          issueId: recordRow.sourceTrust?.sourceIssueId ?? null,
          runId: recordRow.sourceTrust?.sourceRunId ?? null,
          agentId: recordRow.sourceTrust?.sourceAgentId ?? null,
        })
      : null;
    const writeSourceTrust = resolveRecordWriteSourceTrust(actor) ?? restoredPrePromotionTrust;
    if (restoredPrePromotionTrust) {
      await tx
        .update(documents)
        .set({
          sourceTrust: restoredPrePromotionTrust,
          updatedByUserId: actor?.userId ?? null,
          updatedByAgentId: actor?.agentId ?? null,
          updatedAt: now,
        })
        .where(eq(documents.id, upserted.documentId));
    }
    const [updatedRow] = await tx
      .update(records)
      .set({
        documentId: upserted.documentId,
        generation: recordRow.generation + 1,
        ...(writeSourceTrust ? { sourceTrust: writeSourceTrust } : {}),
        updatedByUserId: actor?.userId ?? null,
        updatedByAgentId: actor?.agentId ?? null,
        updatedAt: now,
      })
      .where(
        and(
          eq(records.id, recordRow.id),
          eq(records.generation, recordRow.generation),
        ),
      )
      .returning();

    if (!updatedRow) {
      const [freshRow] = await tx
        .select()
        .from(records)
        .where(eq(records.id, recordRow.id))
        .limit(1);
      const currentDetail = await hydrateCompanyRecordDetailInTx({
        tx,
        companyId,
        database: databaseRow,
        recordRow: freshRow ?? recordRow,
        activeColumns,
        actor,
      });
      throw new RecordGenerationConflictError(currentDetail);
    }

    if (upserted.changed) {
      await appendRecordChangeInTx({
        tx,
        companyId,
        databaseId: databaseRow.id,
        recordId: updatedRow.id,
        generation: updatedRow.generation,
        eventKind: "document_updated",
        documentRevisionId: upserted.revisionId,
        changes: [
          {
            field: "document",
            fromRevisionNumber: beforeDocMeta.latestRevisionNumber,
            toRevisionNumber: upserted.revisionNumber,
            restoredFromRevisionNumber: targetRev.revisionNumber,
            changeSummary,
          },
        ],
        actor,
        createdAt: now,
      });
    }

    const coordRes = await onRecordPatchedInTx({
      tx,
      companyId,
      database: databaseRow,
      beforeRow: recordRow,
      beforeDocMeta,
      afterRow: updatedRow,
      activeColumns,
    });
    newlySatisfiedIds.push(...coordRes.newlySatisfiedRecordRequirementIds);

    const recordDetail = await hydrateCompanyRecordDetailInTx({
      tx,
      companyId,
      database: databaseRow,
      recordRow: updatedRow,
      activeColumns,
      actor,
    });

    return {
      restoredFromRevisionId: targetRev.id,
      restoredFromRevisionNumber: targetRev.revisionNumber,
      record: recordDetail,
      document: shouldRedactQuarantinedRecordForActor(updatedRow.sourceTrust, actor)
        ? redactQuarantinedDocumentSummary(upserted.document)!
        : upserted.document,
    };
  });

  await flushCoordinationUnblocksAfterRecordTx({
    db,
    companyId,
    newlySatisfiedRecordRequirementIds: newlySatisfiedIds,
  });
  return res;
}

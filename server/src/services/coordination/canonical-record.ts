import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import {
  documents,
  recordColumns,
  recordDatabases,
  recordRelations,
  records,
  type CompanyRecordRow,
  type RecordColumnRow,
} from "@paperclipai/db";
import type {
  ApprovedRequirementSnapshot,
  CanonicalRecordView,
  CoordinationCollectionSource,
  RecordFilterClause,
  RequirementReviewConfig,
} from "@paperclipai/shared";
import type { DbOrTx } from "../records/common.js";

export function normalizeValuesToCanonicalProps(
  rawValues: Readonly<Record<string, unknown>> | null | undefined,
  activeColumns: readonly RecordColumnRow[],
): Record<string, unknown> {
  const values = rawValues ?? {};
  const props: Record<string, unknown> = {};

  for (const col of activeColumns) {
    if (col.kind === "relation") continue;
    const raw = values[col.id];
    if (raw === undefined || raw === null) {
      props[col.key] = null;
      continue;
    }

    if (col.kind === "status" || col.kind === "select") {
      const options = col.config?.options ?? [];
      const strVal = typeof raw === "string" ? raw : String(raw);
      const matched = options.find(
        (opt) => opt.id === strVal || opt.key.toLowerCase() === strVal.toLowerCase(),
      );
      props[col.key] = matched ? matched.key : strVal;
      if (col.kind === "status") {
        const group =
          matched && "group" in matched && typeof matched.group === "string"
            ? matched.group
            : null;
        props[`${col.key}Group`] = group;
        if (col.key !== "status" && props.statusGroup === undefined && group) {
          props.statusGroup = group;
        }
      }
      continue;
    }

    if (col.kind === "multi_select") {
      const options = col.config?.options ?? [];
      const arr = Array.isArray(raw) ? raw : [];
      props[col.key] = arr.map((entry) => {
        const strVal = typeof entry === "string" ? entry : String(entry);
        const matched = options.find(
          (opt) => opt.id === strVal || opt.key.toLowerCase() === strVal.toLowerCase(),
        );
        return matched ? matched.key : strVal;
      });
      continue;
    }

    props[col.key] = raw;
  }

  return props;
}

export function buildCanonicalRecordViewFromParts(params: {
  recordRow: Pick<
    CompanyRecordRow,
    | "id"
    | "databaseId"
    | "recordKey"
    | "title"
    | "values"
    | "generation"
    | "createdAt"
    | "updatedAt"
  >;
  databasePath: string;
  activeColumns: readonly RecordColumnRow[];
  documentMeta?: {
    latestBody: string;
    latestRevisionNumber: number;
  } | null;
}): CanonicalRecordView {
  const body = params.documentMeta?.latestBody ?? "";
  const trimmedLen = body.trim().length;
  return {
    id: params.recordRow.id,
    databaseId: params.recordRow.databaseId,
    databasePath: params.databasePath,
    recordKey: params.recordRow.recordKey ?? null,
    title: params.recordRow.title,
    hasBody: trimmedLen > 0,
    bodyRevision: params.documentMeta?.latestRevisionNumber ?? 0,
    bodyLength: body.length,
    generation: params.recordRow.generation,
    createdAt: params.recordRow.createdAt.toISOString(),
    updatedAt: params.recordRow.updatedAt.toISOString(),
    props: normalizeValuesToCanonicalProps(params.recordRow.values, params.activeColumns),
  };
}

export async function loadCanonicalRecordViewsBatchInTx(
  tx: DbOrTx,
  companyId: string,
  recordIds: readonly string[],
  options: { includeArchived?: boolean } = {},
): Promise<Map<string, { view: CanonicalRecordView; row: CompanyRecordRow; activeColumns: RecordColumnRow[] }>> {
  const uniqueIds = [...new Set(recordIds.filter(Boolean))];
  const out = new Map<
    string,
    { view: CanonicalRecordView; row: CompanyRecordRow; activeColumns: RecordColumnRow[] }
  >();
  if (uniqueIds.length === 0) return out;

  const whereClauses = [
    eq(records.companyId, companyId),
    inArray(records.id, uniqueIds),
    ...(options.includeArchived ? [] : [isNull(records.archivedAt)]),
  ];

  const rows = await tx
    .select()
    .from(records)
    .where(and(...whereClauses));
  if (rows.length === 0) return out;

  const dbIds = [...new Set(rows.map((r) => r.databaseId))];
  const docIds = [...new Set(rows.map((r) => r.documentId).filter((id): id is string => Boolean(id)))];

  const [dbRows, colRows, docRows] = await Promise.all([
    tx
      .select({ id: recordDatabases.id, path: recordDatabases.path })
      .from(recordDatabases)
      .where(and(eq(recordDatabases.companyId, companyId), inArray(recordDatabases.id, dbIds))),
    tx
      .select()
      .from(recordColumns)
      .where(
        and(
          eq(recordColumns.companyId, companyId),
          inArray(recordColumns.databaseId, dbIds),
          isNull(recordColumns.archivedAt),
        ),
      )
      .orderBy(asc(recordColumns.position)),
    docIds.length > 0
      ? tx
          .select({
            id: documents.id,
            latestBody: documents.latestBody,
            latestRevisionNumber: documents.latestRevisionNumber,
          })
          .from(documents)
          .where(and(eq(documents.companyId, companyId), inArray(documents.id, docIds)))
      : Promise.resolve([]),
  ]);

  const dbPathById = new Map(dbRows.map((d) => [d.id, d.path]));
  const colsByDbId = new Map<string, RecordColumnRow[]>();
  for (const col of colRows) {
    const list = colsByDbId.get(col.databaseId) ?? [];
    list.push(col);
    colsByDbId.set(col.databaseId, list);
  }
  const docById = new Map(docRows.map((d) => [d.id, d]));

  for (const row of rows) {
    const activeColumns = colsByDbId.get(row.databaseId) ?? [];
    const databasePath = dbPathById.get(row.databaseId) ?? row.databaseId;
    const docMeta = row.documentId ? (docById.get(row.documentId) ?? null) : null;
    out.set(row.id, {
      row,
      activeColumns,
      view: buildCanonicalRecordViewFromParts({
        recordRow: row,
        databasePath,
        activeColumns,
        documentMeta: docMeta,
      }),
    });
  }

  return out;
}

export async function loadCanonicalRecordViewInTx(
  tx: DbOrTx,
  companyId: string,
  recordId: string,
  options: { includeArchived?: boolean } = {},
): Promise<{ view: CanonicalRecordView; row: CompanyRecordRow; activeColumns: RecordColumnRow[] } | null> {
  const map = await loadCanonicalRecordViewsBatchInTx(tx, companyId, [recordId], options);
  return map.get(recordId) ?? null;
}

export async function loadOneHopRelationsInTx(
  tx: DbOrTx,
  companyId: string,
  sourceRecordId: string,
  activeColumns: readonly RecordColumnRow[],
): Promise<Record<string, CanonicalRecordView | CanonicalRecordView[] | null>> {
  const relationCols = activeColumns.filter((c) => c.kind === "relation");
  const result: Record<string, CanonicalRecordView | CanonicalRecordView[] | null> = {};
  if (relationCols.length === 0) return result;

  const targetIdsByColKey = new Map<string, string[]>();
  const allTargetIds = new Set<string>();

  for (const col of relationCols) {
    const isForward = col.isCanonicalEdgeOwner;
    const canonicalColumnId = isForward ? col.id : col.pairedColumnId;
    if (!canonicalColumnId) {
      result[col.key] = (col.config?.cardinality ?? "many") === "one" ? null : [];
      continue;
    }

    const linkedRows = isForward
      ? await tx
          .select({ targetId: recordRelations.toRecordId })
          .from(recordRelations)
          .innerJoin(records, and(eq(records.id, recordRelations.toRecordId), isNull(records.archivedAt)))
          .where(
            and(
              eq(recordRelations.companyId, companyId),
              eq(recordRelations.canonicalColumnId, canonicalColumnId),
              eq(recordRelations.fromRecordId, sourceRecordId),
            ),
          )
          .orderBy(asc(recordRelations.fromPosition), asc(recordRelations.createdAt))
      : await tx
          .select({ targetId: recordRelations.fromRecordId })
          .from(recordRelations)
          .innerJoin(records, and(eq(records.id, recordRelations.fromRecordId), isNull(records.archivedAt)))
          .where(
            and(
              eq(recordRelations.companyId, companyId),
              eq(recordRelations.canonicalColumnId, canonicalColumnId),
              eq(recordRelations.toRecordId, sourceRecordId),
            ),
          )
          .orderBy(asc(recordRelations.toPosition), asc(recordRelations.createdAt));

    const ids = linkedRows.map((r) => r.targetId);
    targetIdsByColKey.set(col.key, ids);
    ids.forEach((id) => allTargetIds.add(id));
  }

  const targetViews = await loadCanonicalRecordViewsBatchInTx(tx, companyId, [...allTargetIds]);

  for (const col of relationCols) {
    const ids = targetIdsByColKey.get(col.key) ?? [];
    const views = ids
      .map((id) => targetViews.get(id)?.view)
      .filter((v): v is CanonicalRecordView => Boolean(v));
    if ((col.config?.cardinality ?? "many") === "one") {
      result[col.key] = views[0] ?? null;
    } else {
      result[col.key] = views;
    }
  }

  return result;
}

function matchesFilterClause(view: CanonicalRecordView, clause: RecordFilterClause): boolean {
  const fieldKey = clause.field;
  if (!fieldKey) return true;
  const actual =
    fieldKey === "title"
      ? view.title
      : fieldKey === "recordKey"
        ? view.recordKey
        : fieldKey === "createdAt"
          ? view.createdAt
          : fieldKey === "updatedAt"
            ? view.updatedAt
            : view.props[fieldKey];

  switch (clause.operator) {
    case "eq":
      return actual === clause.value;
    case "neq":
      return actual !== clause.value;
    case "in":
      return Array.isArray(clause.value) && clause.value.includes(actual);
    case "not_in":
      return Array.isArray(clause.value) && !clause.value.includes(actual);
    case "is_empty":
      return (
        actual === null ||
        actual === undefined ||
        actual === "" ||
        (Array.isArray(actual) && actual.length === 0)
      );
    case "is_not_empty":
      return !(
        actual === null ||
        actual === undefined ||
        actual === "" ||
        (Array.isArray(actual) && actual.length === 0)
      );
    case "contains":
      if (typeof actual === "string" && typeof clause.value === "string") {
        return actual.toLowerCase().includes(clause.value.toLowerCase());
      }
      if (Array.isArray(actual)) {
        return actual.includes(clause.value);
      }
      return false;
    case "not_contains":
      if (typeof actual === "string" && typeof clause.value === "string") {
        return !actual.toLowerCase().includes(clause.value.toLowerCase());
      }
      if (Array.isArray(actual)) {
        return !actual.includes(clause.value);
      }
      return true;
    case "gt":
      return typeof actual === "number" && typeof clause.value === "number" && actual > clause.value;
    case "gte":
      return typeof actual === "number" && typeof clause.value === "number" && actual >= clause.value;
    case "lt":
      return typeof actual === "number" && typeof clause.value === "number" && actual < clause.value;
    case "lte":
      return typeof actual === "number" && typeof clause.value === "number" && actual <= clause.value;
    default:
      return true;
  }
}

export const MAX_COLLECTION_EVAL_RECORDS = 5_000;

export class CollectionLimitExceededError extends Error {
  readonly limit: number;
  constructor(limit: number) {
    super(`Collection exceeds ${limit.toLocaleString()} active records; narrow source filters.`);
    this.name = "CollectionLimitExceededError";
    this.limit = limit;
  }
}

export async function loadCollectionCanonicalViewsInTx(
  tx: DbOrTx,
  companyId: string,
  subjectRecordId: string,
  source: CoordinationCollectionSource,
): Promise<CanonicalRecordView[]> {
  if (source.kind === "relation") {
    const fromId = source.fromRecordId === "self" ? subjectRecordId : source.fromRecordId;
    const loadedFrom = await loadCanonicalRecordViewInTx(tx, companyId, fromId);
    if (!loadedFrom) return [];
    const relCol = loadedFrom.activeColumns.find(
      (c) => c.kind === "relation" && c.key === source.columnKey,
    );
    if (!relCol) return [];
    const relMap = await loadOneHopRelationsInTx(tx, companyId, fromId, [relCol]);
    const val = relMap[relCol.key];
    if (!val) return [];
    return Array.isArray(val) ? val : [val];
  }

  // Database collection source: evaluate the complete active collection up to MAX_COLLECTION_EVAL_RECORDS
  // and fail closed explicitly if exceeded, never returning a silently truncated subset.
  const dbRecordIds = await tx
    .select({ id: records.id })
    .from(records)
    .where(
      and(
        eq(records.companyId, companyId),
        eq(records.databaseId, source.databaseId),
        isNull(records.archivedAt),
      ),
    )
    .orderBy(asc(records.position), asc(records.createdAt))
    .limit(MAX_COLLECTION_EVAL_RECORDS + 1);

  if (dbRecordIds.length > MAX_COLLECTION_EVAL_RECORDS) {
    throw new CollectionLimitExceededError(MAX_COLLECTION_EVAL_RECORDS);
  }

  const batch = await loadCanonicalRecordViewsBatchInTx(
    tx,
    companyId,
    dbRecordIds.map((r) => r.id),
  );
  const views = dbRecordIds
    .map((r) => batch.get(r.id)?.view)
    .filter((v): v is CanonicalRecordView => Boolean(v));

  if (!source.filters || source.filters.length === 0) {
    return views;
  }
  return views.filter((view) => source.filters!.every((clause) => matchesFilterClause(view, clause)));
}

export function hashCanonicalColumnValue(value: unknown): string {
  const normalized = value === undefined ? null : value;
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

export function computeWatchedColumnHashes(
  view: CanonicalRecordView,
  columns: readonly string[] | undefined,
): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const colKey of columns ?? []) {
    const value = colKey === "title" ? view.title : view.props[colKey];
    hashes[colKey] = hashCanonicalColumnValue(value);
  }
  return hashes;
}

export function isApprovedSnapshotStale(params: {
  view: CanonicalRecordView;
  snapshot: ApprovedRequirementSnapshot | null;
  reviewConfig: RequirementReviewConfig | null;
}): boolean {
  const { view, snapshot, reviewConfig } = params;
  if (!snapshot || !reviewConfig) return false;
  const inv = reviewConfig.invalidateOnChange;
  if (inv.body && (snapshot.bodyRevision ?? 0) !== view.bodyRevision) {
    return true;
  }
  for (const colKey of inv.columns ?? []) {
    const expectedHash = snapshot.columnHashes?.[colKey];
    const currentHash = hashCanonicalColumnValue(colKey === "title" ? view.title : view.props[colKey]);
    if (expectedHash !== undefined && expectedHash !== currentHash) {
      return true;
    }
  }
  return false;
}

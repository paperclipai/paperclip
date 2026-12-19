import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import {
  agents, companyMemberships, documents, instanceUserRoles, issueRelations, issues,
  recordColumns, recordDatabasePermissions, recordDatabases, recordRelations, records,
  type CompanyRecordRow, type Db, type RecordColumnRow, type RecordDatabaseRow, type RequirementRow,
} from "@paperclipai/db";
import {
  AGENT_ROLES, BUILTIN_RECORD_ID_FILTER_FIELD, COMPANY_MEMBERSHIP_ROLES, inspectAndValidateCelExpression,
  type ApprovedRequirementSnapshot, type CanonicalRecordView, type CoordinationCollectionSource,
  type CoordinationPredicate, type CreateCoordinatedTasksInput, type RecordFilterClause, type RequirementReviewConfig,
} from "@paperclipai/shared";
import { badRequest, forbidden } from "../../errors.js";
import { issueReadSqlCondition } from "../authorization.js";
import {
  evaluateEffectivePermissions, isUuid, toAuthorizationActorForRecords,
  type DbOrTx, type EvaluableRecordDatabasePermission, type RecordServiceActor,
} from "../records/common.js";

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
    "id" | "databaseId" | "recordKey" | "title" | "values" | "generation" | "createdAt" | "updatedAt"
  >;
  databasePath: string;
  activeColumns: readonly RecordColumnRow[];
  documentMeta?: { latestBody: string; latestRevisionNumber: number } | null;
}): CanonicalRecordView {
  const body = params.documentMeta?.latestBody ?? "";
  return {
    id: params.recordRow.id,
    databaseId: params.recordRow.databaseId,
    databasePath: params.databasePath,
    recordKey: params.recordRow.recordKey ?? null,
    title: params.recordRow.title,
    hasBody: body.trim().length > 0,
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
  const out = new Map<string, { view: CanonicalRecordView; row: CompanyRecordRow; activeColumns: RecordColumnRow[] }>();
  if (uniqueIds.length === 0) return out;

  const whereClauses = [
    eq(records.companyId, companyId),
    inArray(records.id, uniqueIds),
    ...(options.includeArchived ? [] : [isNull(records.archivedAt)]),
  ];
  const rows = await tx.select().from(records).where(and(...whereClauses));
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
      .where(and(eq(recordColumns.companyId, companyId), inArray(recordColumns.databaseId, dbIds), isNull(recordColumns.archivedAt)))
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
          .where(and(eq(recordRelations.companyId, companyId), eq(recordRelations.canonicalColumnId, canonicalColumnId), eq(recordRelations.fromRecordId, sourceRecordId)))
          .orderBy(asc(recordRelations.fromPosition), asc(recordRelations.createdAt))
      : await tx
          .select({ targetId: recordRelations.fromRecordId })
          .from(recordRelations)
          .innerJoin(records, and(eq(records.id, recordRelations.fromRecordId), isNull(records.archivedAt)))
          .where(and(eq(recordRelations.companyId, companyId), eq(recordRelations.canonicalColumnId, canonicalColumnId), eq(recordRelations.toRecordId, sourceRecordId)))
          .orderBy(asc(recordRelations.toPosition), asc(recordRelations.createdAt));

    const ids = linkedRows.map((r) => r.targetId);
    targetIdsByColKey.set(col.key, ids);
    ids.forEach((id) => allTargetIds.add(id));
  }

  const targetViews = await loadCanonicalRecordViewsBatchInTx(tx, companyId, [...allTargetIds]);
  for (const col of relationCols) {
    const ids = targetIdsByColKey.get(col.key) ?? [];
    const views = ids.map((id) => targetViews.get(id)?.view).filter((v): v is CanonicalRecordView => Boolean(v));
    result[col.key] = (col.config?.cardinality ?? "many") === "one" ? (views[0] ?? null) : views;
  }
  return result;
}

export function matchesFilterClause(view: CanonicalRecordView, clause: RecordFilterClause): boolean {
  const fieldKey = clause.field.trim();
  if (!fieldKey) return true;
  const lowerField = fieldKey.toLowerCase();
  const isBuiltInRecordId =
    fieldKey === BUILTIN_RECORD_ID_FILTER_FIELD ||
    ((lowerField === "id" || lowerField === "recordid" || lowerField === "record_id") &&
      !Object.prototype.hasOwnProperty.call(view.props, fieldKey) &&
      !Object.prototype.hasOwnProperty.call(view.props, lowerField));

  if (isBuiltInRecordId) {
    const actualId = view.id.trim().toLowerCase();
    switch (clause.operator) {
      case "is_empty":
        return false;
      case "is_not_empty":
        return true;
      case "eq": {
        if (clause.value === null) return false;
        const target = String(clause.value ?? "").trim().toLowerCase();
        return isUuid(target) && actualId === target;
      }
      case "neq": {
        if (clause.value === null) return true;
        const target = String(clause.value ?? "").trim().toLowerCase();
        return !isUuid(target) || actualId !== target;
      }
      case "in": {
        if (!Array.isArray(clause.value)) return false;
        return clause.value.some((v) => {
          const target = String(v ?? "").trim().toLowerCase();
          return isUuid(target) && actualId === target;
        });
      }
      case "not_in": {
        if (!Array.isArray(clause.value)) return true;
        return !clause.value.some((v) => {
          const target = String(v ?? "").trim().toLowerCase();
          return isUuid(target) && actualId === target;
        });
      }
      default:
        return false;
    }
  }

  const actual =
    fieldKey === "title" ? view.title
      : fieldKey === "recordKey" ? view.recordKey
      : fieldKey === "createdAt" ? view.createdAt
      : fieldKey === "updatedAt" ? view.updatedAt
      : view.props[fieldKey];
  const isEmpty = actual === null || actual === undefined || actual === "" || (Array.isArray(actual) && actual.length === 0);

  switch (clause.operator) {
    case "eq": return actual === clause.value;
    case "neq": return actual !== clause.value;
    case "in": return Array.isArray(clause.value) && clause.value.includes(actual);
    case "not_in": return Array.isArray(clause.value) && !clause.value.includes(actual);
    case "is_empty": return isEmpty;
    case "is_not_empty": return !isEmpty;
    case "contains":
      if (typeof actual === "string" && typeof clause.value === "string") return actual.toLowerCase().includes(clause.value.toLowerCase());
      return Array.isArray(actual) ? actual.includes(clause.value) : false;
    case "not_contains":
      if (typeof actual === "string" && typeof clause.value === "string") return !actual.toLowerCase().includes(clause.value.toLowerCase());
      return Array.isArray(actual) ? !actual.includes(clause.value) : true;
    case "gt": return typeof actual === "number" && typeof clause.value === "number" && actual > clause.value;
    case "gte": return typeof actual === "number" && typeof clause.value === "number" && actual >= clause.value;
    case "lt": return typeof actual === "number" && typeof clause.value === "number" && actual < clause.value;
    case "lte": return typeof actual === "number" && typeof clause.value === "number" && actual <= clause.value;
    default: return true;
  }
}

export const MAX_COLLECTION_EVAL_RECORDS = 5_000;
export const MAX_RECONCILE_DB_COLLECTION_ROWS_LOADED = 50_000;
export const MAX_RECONCILE_COLLECTION_ROWS_EVALUATED = 2_500_000;

export interface CollectionSnapshotCache {
  baseViewsByDatabaseId: Map<string, Promise<CanonicalRecordView[]>>;
  baseRowCountByDatabaseId: Map<string, number>;
  filteredViewsByKey: Map<string, CanonicalRecordView[]>;
  dbRowsLoaded: number;
  maxDbRowsLoaded: number;
  maxSingleReqDbRowsLoaded: number;
  collectionRowsEvaluated: number;
  maxCollectionRowsEvaluated: number;
  maxSingleReqCollectionRowsEvaluated: number;
}

export interface SingleEvalCollectionBudget {
  loadedDbRowsByDbId: Map<string, number>;
  maxDbRowsLoaded: number;
  evaluatedRows: number;
  maxCollectionRowsEvaluated: number;
}

export function createCollectionSnapshotCache(
  maxCollectionRowsEvaluated = MAX_RECONCILE_COLLECTION_ROWS_EVALUATED,
  maxDbRowsLoaded = MAX_RECONCILE_DB_COLLECTION_ROWS_LOADED,
  singleReqLimits?: { maxDbRowsLoaded?: number; maxCollectionRowsEvaluated?: number },
): CollectionSnapshotCache {
  return {
    baseViewsByDatabaseId: new Map(),
    baseRowCountByDatabaseId: new Map(),
    filteredViewsByKey: new Map(),
    dbRowsLoaded: 0,
    maxDbRowsLoaded,
    maxSingleReqDbRowsLoaded: singleReqLimits?.maxDbRowsLoaded ?? maxDbRowsLoaded,
    collectionRowsEvaluated: 0,
    maxCollectionRowsEvaluated,
    maxSingleReqCollectionRowsEvaluated:
      singleReqLimits?.maxCollectionRowsEvaluated ?? MAX_RECONCILE_COLLECTION_ROWS_EVALUATED,
  };
}

export class CollectionBudgetDeferredError extends Error {
  readonly isCollectionBudgetDeferred = true as const;
  constructor() {
    super("Collection evaluation deferred to background worker.");
    this.name = "CollectionBudgetDeferredError";
  }
}

export class CollectionFootprintExceededError extends Error {
  constructor(kind: "db_load" | "eval_rows", limit: number) {
    super(
      kind === "db_load"
        ? `Requirement collection footprint exceeds ${limit.toLocaleString()} database rows; narrow source filters.`
        : `Requirement collection evaluation exceeds ${limit.toLocaleString()} rows; narrow source filters.`,
    );
    this.name = "CollectionFootprintExceededError";
  }
}

export class CollectionLimitExceededError extends Error {
  readonly limit: number;
  constructor(limit: number) {
    super(`Collection exceeds ${limit.toLocaleString()} active records; narrow source filters.`);
    this.name = "CollectionLimitExceededError";
    this.limit = limit;
  }
}

function recordSingleEvalDbRows(budget: SingleEvalCollectionBudget | undefined, databaseId: string, rowCount: number): void {
  if (!budget || budget.loadedDbRowsByDbId.has(databaseId)) return;
  let total = rowCount;
  for (const c of budget.loadedDbRowsByDbId.values()) total += c;
  if (total > budget.maxDbRowsLoaded) throw new CollectionFootprintExceededError("db_load", budget.maxDbRowsLoaded);
  budget.loadedDbRowsByDbId.set(databaseId, rowCount);
}

export async function loadCollectionCanonicalViewsInTx(
  tx: DbOrTx,
  companyId: string,
  subjectRecordId: string,
  source: CoordinationCollectionSource,
  snapshotCache?: CollectionSnapshotCache,
  evalBudget?: SingleEvalCollectionBudget,
): Promise<CanonicalRecordView[]> {
  let result: CanonicalRecordView[];
  if (source.kind === "relation") {
    const fromId = source.fromRecordId === "self" ? subjectRecordId : source.fromRecordId;
    const loadedFrom = await loadCanonicalRecordViewInTx(tx, companyId, fromId);
    if (!loadedFrom) return [];
    const relCol = loadedFrom.activeColumns.find((c) => c.kind === "relation" && c.key === source.columnKey);
    if (!relCol) return [];
    const relMap = await loadOneHopRelationsInTx(tx, companyId, fromId, [relCol]);
    const val = relMap[relCol.key];
    result = !val ? [] : Array.isArray(val) ? val : [val];
  } else {
    const filterKey = `${source.databaseId}:${source.filters?.length ? JSON.stringify(source.filters) : ""}`;
    const cachedFiltered = snapshotCache?.filteredViewsByKey.get(filterKey);
    if (cachedFiltered) {
      recordSingleEvalDbRows(evalBudget, source.databaseId, snapshotCache?.baseRowCountByDatabaseId.get(source.databaseId) ?? cachedFiltered.length);
      result = cachedFiltered;
    } else {
      let basePromise = snapshotCache?.baseViewsByDatabaseId.get(source.databaseId);
      if (!basePromise) {
        const p = (async () => {
          const dbRecordIds = await tx
            .select({ id: records.id })
            .from(records)
            .where(and(eq(records.companyId, companyId), eq(records.databaseId, source.databaseId), isNull(records.archivedAt)))
            .orderBy(asc(records.position), asc(records.createdAt))
            .limit(MAX_COLLECTION_EVAL_RECORDS + 1);
          if (dbRecordIds.length > MAX_COLLECTION_EVAL_RECORDS) throw new CollectionLimitExceededError(MAX_COLLECTION_EVAL_RECORDS);
          recordSingleEvalDbRows(evalBudget, source.databaseId, dbRecordIds.length);
          if (snapshotCache) {
            if (snapshotCache.dbRowsLoaded + dbRecordIds.length > snapshotCache.maxDbRowsLoaded) throw new CollectionBudgetDeferredError();
            snapshotCache.dbRowsLoaded += dbRecordIds.length;
            snapshotCache.baseRowCountByDatabaseId.set(source.databaseId, dbRecordIds.length);
          }
          const batch = await loadCanonicalRecordViewsBatchInTx(tx, companyId, dbRecordIds.map((r) => r.id));
          return dbRecordIds.map((r) => batch.get(r.id)?.view).filter((v): v is CanonicalRecordView => Boolean(v));
        })();
        basePromise = p.catch((err) => {
          if (err instanceof CollectionBudgetDeferredError || err instanceof CollectionFootprintExceededError) {
            snapshotCache?.baseViewsByDatabaseId.delete(source.databaseId);
          }
          throw err;
        });
        snapshotCache?.baseViewsByDatabaseId.set(source.databaseId, basePromise);
      }
      const views = await basePromise;
      recordSingleEvalDbRows(evalBudget, source.databaseId, snapshotCache?.baseRowCountByDatabaseId.get(source.databaseId) ?? views.length);
      result = !source.filters?.length ? views : views.filter((view) => source.filters!.every((clause) => matchesFilterClause(view, clause)));
      snapshotCache?.filteredViewsByKey.set(filterKey, result);
    }
  }

  if (evalBudget) {
    if (evalBudget.evaluatedRows + result.length > evalBudget.maxCollectionRowsEvaluated) {
      throw new CollectionFootprintExceededError("eval_rows", evalBudget.maxCollectionRowsEvaluated);
    }
    evalBudget.evaluatedRows += result.length;
  }
  if (snapshotCache) {
    if (snapshotCache.collectionRowsEvaluated + result.length > snapshotCache.maxCollectionRowsEvaluated) {
      throw new CollectionBudgetDeferredError();
    }
    snapshotCache.collectionRowsEvaluated += result.length;
  }
  return result;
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

export async function validateCelPropertyKeysForDatabaseInTx(params: {
  tx: DbOrTx;
  companyId: string;
  databaseId: string;
  expressions: readonly (string | null | undefined)[];
}): Promise<void> {
  const propKeys = new Set<string>();
  for (const expr of params.expressions) {
    if (!expr || !expr.trim()) continue;
    for (const k of inspectAndValidateCelExpression(expr).referencedPropertyKeys) {
      propKeys.add(k);
    }
  }
  if (propKeys.size === 0) return;

  const cols = await params.tx
    .select({ key: recordColumns.key, kind: recordColumns.kind })
    .from(recordColumns)
    .where(
      and(
        eq(recordColumns.companyId, params.companyId),
        eq(recordColumns.databaseId, params.databaseId),
        isNull(recordColumns.archivedAt),
      ),
    );
  const allowed = new Set<string>();
  for (const col of cols) {
    if (col.kind === "relation") continue;
    allowed.add(col.key);
    if (col.kind === "status") {
      allowed.add(`${col.key}Group`);
      allowed.add("statusGroup");
    }
  }
  for (const key of propKeys) {
    if (!allowed.has(key)) {
      throw badRequest(`Unknown record property '${key}' on target database`, {
        code: "unknown_cel_property_key",
        propertyKey: key,
      });
    }
  }
}

function collectSelfRecordCelExpressions(
  predicate: CoordinationPredicate | null | undefined,
  out: string[],
): void {
  if (!predicate) return;
  switch (predicate.kind) {
    case "record":
      if (predicate.recordId === "self") out.push(predicate.cel);
      break;
    case "all":
    case "any":
      for (const child of predicate.predicates) collectSelfRecordCelExpressions(child, out);
      break;
    case "not":
      collectSelfRecordCelExpressions(predicate.predicate, out);
      break;
    default:
      break;
  }
}

export async function validateRequirementPropertyKeysInTx(params: {
  tx: DbOrTx;
  companyId: string;
  subjectDatabaseIds: readonly (string | null | undefined)[];
  blocksWhenCel?: string | null;
  predicate?: CoordinationPredicate | null;
}): Promise<void> {
  const selfPredExprs: string[] = [];
  collectSelfRecordCelExpressions(params.predicate, selfPredExprs);
  const exprs: (string | null | undefined)[] = [params.blocksWhenCel, ...selfPredExprs];
  const uniqueDbIds = [
    ...new Set(params.subjectDatabaseIds.filter((id): id is string => Boolean(id))),
  ];
  for (const databaseId of uniqueDbIds) {
    await validateCelPropertyKeysForDatabaseInTx({
      tx: params.tx,
      companyId: params.companyId,
      databaseId,
      expressions: exprs,
    });
  }
}

export function defaultRequirementScopeFinalized(
  req: Pick<RequirementRow, "predicate">,
): boolean {
  return !(req.predicate?.kind === "collection" && req.predicate.requireScopeFinalized === true);
}

export function assertAgentCannotWeakenProtectedRequirement(
  existing: RequirementRow,
  patch: {
    title?: string;
    description?: string | null;
    ownerResponsibilityId?: string | null;
    ownerDatabaseId?: string | null;
    kind?: string;
    strength?: string;
    blocksWhenCel?: string | null;
    predicate?: unknown;
    reviewConfig?: unknown;
    archived?: boolean;
  },
  actor?: RecordServiceActor,
): void {
  if (actor?.actorType !== "agent") return;
  const isProtected =
    existing.strength === "required" || existing.reviewConfig?.reviewerKind === "human";
  if (!isProtected) return;

  const weakens =
    patch.archived === true ||
    (patch.title !== undefined && patch.title !== existing.title) ||
    (patch.description !== undefined && (patch.description ?? null) !== (existing.description ?? null)) ||
    (patch.ownerResponsibilityId !== undefined &&
      (patch.ownerResponsibilityId ?? null) !== (existing.ownerResponsibilityId ?? null)) ||
    (patch.ownerDatabaseId !== undefined &&
      (patch.ownerDatabaseId ?? null) !== (existing.ownerDatabaseId ?? null)) ||
    (patch.kind !== undefined && patch.kind !== existing.kind) ||
    (patch.strength !== undefined && patch.strength !== existing.strength) ||
    (patch.blocksWhenCel !== undefined &&
      (patch.blocksWhenCel ?? null) !== (existing.blocksWhenCel ?? null)) ||
    (patch.predicate !== undefined &&
      JSON.stringify(patch.predicate ?? null) !== JSON.stringify(existing.predicate ?? null)) ||
    (patch.reviewConfig !== undefined &&
      JSON.stringify(patch.reviewConfig ?? null) !== JSON.stringify(existing.reviewConfig ?? null));

  if (weakens) {
    throw forbidden(
      "Only a human user can archive, weaken, or alter the enforced gate, guidance, or reviewer of an existing required or human-reviewed requirement",
      { code: "human_gate_invariant" },
    );
  }
}

export function createSubjectDatabaseScopeGuard(params: {
  tx: DbOrTx;
  companyId: string;
  subjectDatabaseId: string;
}) {
  const { tx, companyId, subjectDatabaseId } = params;
  type DbMeta = Pick<RecordDatabaseRow, "id" | "accessMode" | "createdByUserId">;
  const dbMetaCache = new Map<string, DbMeta | null>();
  const permCache = new Map<string, EvaluableRecordDatabasePermission[]>();
  const scopeDecisionCache = new Map<string, boolean>();

  const loadDbMeta = async (dbId: string): Promise<DbMeta | null> => {
    if (dbMetaCache.has(dbId)) return dbMetaCache.get(dbId) ?? null;
    const [row] = await tx
      .select({ id: recordDatabases.id, accessMode: recordDatabases.accessMode, createdByUserId: recordDatabases.createdByUserId })
      .from(recordDatabases)
      .where(and(eq(recordDatabases.companyId, companyId), eq(recordDatabases.id, dbId)))
      .limit(1);
    const val = row ?? null;
    dbMetaCache.set(dbId, val);
    return val;
  };

  const loadPermissionRows = async (dbId: string): Promise<EvaluableRecordDatabasePermission[]> => {
    const cached = permCache.get(dbId);
    if (cached) return cached;
    const rows = await tx
      .select({ principalType: recordDatabasePermissions.principalType, principalId: recordDatabasePermissions.principalId, canRead: recordDatabasePermissions.canRead })
      .from(recordDatabasePermissions)
      .where(and(eq(recordDatabasePermissions.companyId, companyId), eq(recordDatabasePermissions.databaseId, dbId)));
    const evaluable: EvaluableRecordDatabasePermission[] = rows.map((r) => ({
      ...r, canCreate: false, canUpdate: false, canDelete: false, canManageSchema: false,
    }));
    permCache.set(dbId, evaluable);
    return evaluable;
  };

  const USER_ROLE_TOKENS = new Set<string>(["user", ...COMPANY_MEMBERSHIP_ROLES]);
  const AGENT_ROLE_TOKENS = new Set<string>(["agent", ...AGENT_ROLES]);
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const NIL_AGENT_ID = "00000000-0000-0000-0000-000000000000";
  const makeUserActor = (uid: string, membershipRole?: string, isInstanceAdmin = false, isLocalImplicit = false): RecordServiceActor => ({
    actorType: "user", actorId: uid, userId: uid, agentId: null, membershipRole, isInstanceAdmin, isLocalImplicit,
  });
  const makeAgentActor = (aid: string, agentRole?: string): RecordServiceActor => ({
    actorType: "agent", actorId: aid, userId: null, agentId: aid, agentRole, isInstanceAdmin: false, isLocalImplicit: false,
  });

  const canReadTargetAudience = async (params: {
    cacheKey: string;
    isOpenWithoutDenials?: boolean;
    canReadTarget: (actor: RecordServiceActor) => boolean;
    targetConcreteUserIds?: readonly string[];
    targetConcreteAgentIds?: readonly string[];
    targetRoleTokens?: readonly string[];
  }): Promise<boolean> => {
    const cached = scopeDecisionCache.get(params.cacheKey);
    if (cached !== undefined) return cached;
    const subjectDb = await loadDbMeta(subjectDatabaseId);
    if (!subjectDb) {
      scopeDecisionCache.set(params.cacheKey, false);
      return false;
    }
    const subjectPerms = await loadPermissionRows(subjectDb.id);
    if (params.isOpenWithoutDenials) {
      scopeDecisionCache.set(params.cacheKey, true);
      return true;
    }

    const impliesRead = (actor: RecordServiceActor): boolean =>
      !evaluateEffectivePermissions(actor, subjectDb, subjectPerms).read || params.canReadTarget(actor);

    if (!impliesRead(makeUserActor("__coordination_local_implicit__", undefined, false, true))) {
      scopeDecisionCache.set(params.cacheKey, false);
      return false;
    }

    const concreteUserSet = new Set<string>(params.targetConcreteUserIds ?? []);
    const concreteAgentSet = new Set<string>(params.targetConcreteAgentIds ?? []);
    if (subjectDb.createdByUserId) concreteUserSet.add(subjectDb.createdByUserId);
    const customRoleTokens = new Set<string>();
    const addRoleToken = (raw: string | null | undefined) => {
      const tok = raw?.toLowerCase();
      if (tok && tok !== "*" && tok !== "user" && tok !== "agent") customRoleTokens.add(tok);
    };
    for (const tok of params.targetRoleTokens ?? []) addRoleToken(tok);
    for (const p of subjectPerms) {
      if (p.principalType === "user" && p.principalId) concreteUserSet.add(p.principalId);
      else if (p.principalType === "agent" && p.principalId) concreteAgentSet.add(p.principalId);
      else if (p.principalType === "role" && p.principalId) addRoleToken(p.principalId);
    }

    const concreteUserIds = [...concreteUserSet];
    const concreteAgentIds = [...concreteAgentSet];
    const uuidAgentIds = concreteAgentIds.filter((id) => UUID_RE.test(id));
    const [membershipRows, adminRows, agentRows] = await Promise.all([
      concreteUserIds.length > 0
        ? tx
            .select({ principalId: companyMemberships.principalId, membershipRole: companyMemberships.membershipRole })
            .from(companyMemberships)
            .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"), inArray(companyMemberships.principalId, concreteUserIds), eq(companyMemberships.status, "active")))
        : Promise.resolve([]),
      concreteUserIds.length > 0
        ? tx.select({ userId: instanceUserRoles.userId }).from(instanceUserRoles).where(and(inArray(instanceUserRoles.userId, concreteUserIds), eq(instanceUserRoles.role, "instance_admin")))
        : Promise.resolve([]),
      uuidAgentIds.length > 0
        ? tx.select({ id: agents.id, role: agents.role }).from(agents).where(and(eq(agents.companyId, companyId), inArray(agents.id, uuidAgentIds)))
        : Promise.resolve([]),
    ]);

    const membershipByUser = new Map(membershipRows.map((r) => [r.principalId, r.membershipRole?.toLowerCase() ?? undefined]));
    const adminUserIds = new Set(adminRows.map((r) => r.userId));
    const roleByAgent = new Map(agentRows.map((r) => [r.id, r.role?.toLowerCase() ?? undefined]));

    for (const uid of concreteUserIds) {
      if (!impliesRead(makeUserActor(uid, membershipByUser.get(uid), adminUserIds.has(uid)))) {
        scopeDecisionCache.set(params.cacheKey, false);
        return false;
      }
    }
    for (const aid of concreteAgentIds) {
      if (!impliesRead(makeAgentActor(aid, roleByAgent.get(aid)))) {
        scopeDecisionCache.set(params.cacheKey, false);
        return false;
      }
    }

    const userRoleCandidates: Array<string | undefined> = [
      undefined, ...COMPANY_MEMBERSHIP_ROLES, "__unlisted_user_role__",
      ...[...customRoleTokens].filter((t) => !AGENT_ROLE_TOKENS.has(t)),
    ];
    for (const isAdmin of [false, true]) {
      for (const membershipRole of userRoleCandidates) {
        if (!impliesRead(makeUserActor("__unlisted_user__", membershipRole, isAdmin))) {
          scopeDecisionCache.set(params.cacheKey, false);
          return false;
        }
      }
    }

    const agentRoleCandidates: Array<string | undefined> = [
      undefined, "__unlisted_agent_role__", ...AGENT_ROLES,
      ...[...customRoleTokens].filter((t) => !USER_ROLE_TOKENS.has(t)),
    ];
    for (const agentRole of agentRoleCandidates) {
      if (!impliesRead(makeAgentActor(NIL_AGENT_ID, agentRole))) {
        scopeDecisionCache.set(params.cacheKey, false);
        return false;
      }
    }

    scopeDecisionCache.set(params.cacheKey, true);
    return true;
  };

  const canReadDatabase = async (targetDbId: string): Promise<boolean> => {
    if (targetDbId === subjectDatabaseId) return true;
    const cacheKey = `db:${targetDbId}`;
    const cached = scopeDecisionCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const targetDb = await loadDbMeta(targetDbId);
    if (!targetDb) {
      scopeDecisionCache.set(cacheKey, false);
      return false;
    }
    const targetPerms = await loadPermissionRows(targetDb.id);
    return canReadTargetAudience({
      cacheKey,
      isOpenWithoutDenials: targetDb.accessMode === "company_open" && targetPerms.every((p) => p.canRead),
      canReadTarget: (actor) => evaluateEffectivePermissions(actor, targetDb, targetPerms).read,
      targetConcreteUserIds: [
        ...(targetDb.createdByUserId ? [targetDb.createdByUserId] : []),
        ...targetPerms.filter((p) => p.principalType === "user" && p.principalId).map((p) => p.principalId),
      ],
      targetConcreteAgentIds: targetPerms.filter((p) => p.principalType === "agent" && p.principalId).map((p) => p.principalId),
      targetRoleTokens: targetPerms.filter((p) => p.principalType === "role" && p.principalId).map((p) => p.principalId),
    });
  };

  let audienceActorsPromise: Promise<RecordServiceActor[]> | null = null;
  const getSubjectAudienceActors = (): Promise<RecordServiceActor[]> => {
    if (!audienceActorsPromise) {
      audienceActorsPromise = (async () => {
        const subjectDb = await loadDbMeta(subjectDatabaseId);
        if (!subjectDb) return [];
        const [subjectPerms, activeUserMembers, adminRows, companyAgents] = await Promise.all([
          loadPermissionRows(subjectDb.id),
          tx
            .select({ principalId: companyMemberships.principalId, membershipRole: companyMemberships.membershipRole })
            .from(companyMemberships)
            .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"), eq(companyMemberships.status, "active"))),
          tx.select({ userId: instanceUserRoles.userId }).from(instanceUserRoles).where(eq(instanceUserRoles.role, "instance_admin")),
          tx.select({ id: agents.id, role: agents.role }).from(agents).where(eq(agents.companyId, companyId)),
        ]);
        const canReadSubject = (actor: RecordServiceActor): boolean =>
          evaluateEffectivePermissions(actor, subjectDb, subjectPerms).read;
        const customRoles = subjectPerms
          .filter((p) => p.principalType === "role" && p.principalId)
          .map((p) => p.principalId.toLowerCase())
          .filter((t) => t !== "*" && t !== "user" && t !== "agent");
        const nonOwnerUserRoles: Array<string | undefined> = [
          undefined,
          ...COMPANY_MEMBERSHIP_ROLES.filter((r) => r !== "owner"),
          "__unlisted_user_role__",
          ...customRoles.filter((t) => t !== "owner" && !AGENT_ROLE_TOKENS.has(t)),
        ];
        const admitsUnlistedNonOwnerUsers = nonOwnerUserRoles.some((role) =>
          canReadSubject(makeUserActor("__coordination_company_reader__", role)),
        );
        const unlistedAgentRoles: Array<string | undefined> = [
          undefined,
          "__unlisted_agent_role__",
          ...AGENT_ROLES,
          ...customRoles.filter((t) => !USER_ROLE_TOKENS.has(t)),
        ];
        const admitsUnlistedAgents = unlistedAgentRoles.some((role) =>
          canReadSubject(makeAgentActor(NIL_AGENT_ID, role)),
        );
        const audienceActors: RecordServiceActor[] = [];
        const genericInstanceAdmin = makeUserActor("__coordination_instance_admin__", undefined, true, false);
        if (canReadSubject(genericInstanceAdmin)) audienceActors.push(genericInstanceAdmin);
        const localImplicitActor = makeUserActor("__coordination_local_implicit__", undefined, false, true);
        if (canReadSubject(localImplicitActor)) audienceActors.push(localImplicitActor);
        if (admitsUnlistedNonOwnerUsers) {
          audienceActors.push(makeUserActor("__coordination_company_reader__", "viewer"));
        } else {
          const membershipByUser = new Map(activeUserMembers.map((r) => [r.principalId, r.membershipRole?.toLowerCase() ?? undefined]));
          const adminUserIds = new Set(adminRows.map((r) => r.userId));
          const candidateUserIds = new Set<string>([
            ...membershipByUser.keys(),
            ...adminUserIds,
            ...(subjectDb.createdByUserId ? [subjectDb.createdByUserId] : []),
            ...subjectPerms.filter((p) => p.principalType === "user" && p.principalId).map((p) => p.principalId),
          ]);
          for (const uid of candidateUserIds) {
            const userActor = makeUserActor(uid, membershipByUser.get(uid), adminUserIds.has(uid));
            if (canReadSubject(userActor)) audienceActors.push(userActor);
          }
        }
        if (admitsUnlistedAgents) {
          audienceActors.push(makeAgentActor(NIL_AGENT_ID));
        } else {
          const roleByAgent = new Map(companyAgents.map((a) => [a.id, a.role?.toLowerCase() ?? undefined]));
          const candidateAgentIds = new Set<string>([
            ...roleByAgent.keys(),
            ...subjectPerms.filter((p) => p.principalType === "agent" && UUID_RE.test(p.principalId)).map((p) => p.principalId),
          ]);
          for (const aid of candidateAgentIds) {
            const agentActor = makeAgentActor(aid, roleByAgent.get(aid));
            if (canReadSubject(agentActor)) audienceActors.push(agentActor);
          }
        }
        return audienceActors;
      })();
    }
    return audienceActorsPromise;
  };

  const assertIssueReadableFromSubjectScope = async (issueId: string): Promise<void> => {
    const audienceActors = await getSubjectAudienceActors();
    if (audienceActors.length === 0) {
      throw new Error("Referenced task is outside this database's read scope.");
    }
    const readConds = await Promise.all(
      audienceActors.map((a) => issueReadSqlCondition(tx as unknown as Db, toAuthorizationActorForRecords(a, companyId))),
    );
    const [readable] = await tx
      .select({ id: issues.id })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId), ...readConds))
      .limit(1);
    if (!readable) {
      throw new Error("Referenced task is outside this database's read scope.");
    }
  };

  return { canReadDatabase, canReadTargetAudience, assertIssueReadableFromSubjectScope };
}

export function computeTopologicalSccs(
  activeNodeIds: ReadonlySet<string>,
  downstreamById: ReadonlyMap<string, ReadonlySet<string>>,
): string[][] {
  const indexById = new Map<string, number>();
  const lowlinkById = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccsReverseTopo: string[][] = [];
  let nextIndex = 0;
  const strongConnect = (v: string) => {
    indexById.set(v, nextIndex);
    lowlinkById.set(v, nextIndex);
    nextIndex += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of downstreamById.get(v) ?? []) {
      if (!activeNodeIds.has(w)) continue;
      if (!indexById.has(w)) {
        strongConnect(w);
        lowlinkById.set(v, Math.min(lowlinkById.get(v)!, lowlinkById.get(w)!));
      } else if (onStack.has(w)) {
        lowlinkById.set(v, Math.min(lowlinkById.get(v)!, indexById.get(w)!));
      }
    }
    if (lowlinkById.get(v) === indexById.get(v)) {
      const comp: string[] = [];
      while (stack.length > 0) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      sccsReverseTopo.push(comp);
    }
  };
  for (const id of activeNodeIds) {
    if (!indexById.has(id)) strongConnect(id);
  }
  return sccsReverseTopo.reverse();
}

export function assertBatchKeysAcyclic(items: CreateCoordinatedTasksInput["tasks"]): void {
  const keyToDeps = new Map<string, string[]>();
  for (const item of items) {
    if (!item.key) continue;
    if (keyToDeps.has(item.key)) {
      throw badRequest(`Duplicate task key '${item.key}' in batch`, { code: "duplicate_task_key" });
    }
    keyToDeps.set(item.key, item.blockedByKeys ?? []);
  }
  for (const item of items) {
    for (const depKey of item.blockedByKeys ?? []) {
      if (!keyToDeps.has(depKey)) {
        throw badRequest(`Unknown blockedByKeys reference '${depKey}'`, { code: "unknown_blocked_by_key" });
      }
    }
  }
  const state = new Map<string, "visiting" | "done">();
  const visit = (key: string) => {
    const cur = state.get(key);
    if (cur === "done") return;
    if (cur === "visiting") {
      throw badRequest(`Dependency cycle detected in batch task keys involving '${key}'`, {
        code: "dependency_cycle_detected",
      });
    }
    state.set(key, "visiting");
    for (const dep of keyToDeps.get(key) ?? []) visit(dep);
    state.set(key, "done");
  };
  for (const key of keyToDeps.keys()) visit(key);
}

export async function assertResolvedIssueGraphAcyclicInTx(
  tx: DbOrTx,
  companyId: string,
  proposedEdges: ReadonlyArray<{ blockerId: string; blockedId: string }>,
): Promise<void> {
  if (proposedEdges.length === 0) return;
  for (const edge of proposedEdges) {
    if (edge.blockerId === edge.blockedId) {
      throw badRequest(
        "Dependency cycle detected across resolved tasks (self-dependency after deduplication)",
        { code: "dependency_cycle_detected" },
      );
    }
  }
  const existingEdges = await tx
    .select({ blockerId: issueRelations.issueId, blockedId: issueRelations.relatedIssueId })
    .from(issueRelations)
    .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks")));
  const blockersByBlocked = new Map<string, Set<string>>();
  const addEdge = (blockerId: string, blockedId: string) => {
    let set = blockersByBlocked.get(blockedId);
    if (!set) {
      set = new Set<string>();
      blockersByBlocked.set(blockedId, set);
    }
    set.add(blockerId);
  };
  for (const e of existingEdges) addEdge(e.blockerId, e.blockedId);
  for (const e of proposedEdges) addEdge(e.blockerId, e.blockedId);
  const state = new Map<string, "visiting" | "done">();
  const visit = (issueId: string) => {
    const cur = state.get(issueId);
    if (cur === "done") return;
    if (cur === "visiting") {
      throw badRequest("Dependency cycle detected across resolved tasks", { code: "dependency_cycle_detected" });
    }
    state.set(issueId, "visiting");
    for (const blockerId of blockersByBlocked.get(issueId) ?? []) visit(blockerId);
    state.set(issueId, "done");
  };
  const candidateRoots = new Set<string>();
  for (const e of proposedEdges) {
    candidateRoots.add(e.blockedId);
    candidateRoots.add(e.blockerId);
  }
  for (const issueId of candidateRoots) visit(issueId);
}

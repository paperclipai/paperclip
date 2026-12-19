import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import {
  documents,
  issues,
  recordDatabases,
  recordIssueLinks,
  recordRelations,
  records,
  type Db,
  type RecordColumnRow,
  type RecordDatabaseRow,
} from "@paperclipai/db";
import {
  isRecordIdFilterField,
  type ListCompanyRecordsQueryInput,
  type QueryCompanyRecordsInput,
  type QueryCompanyRecordsResponse,
  type RecordFilterClause,
  type RecordSelectOption,
  type RecordSortClause,
  type RecordStatusOption,
} from "@paperclipai/shared";
import { badRequest } from "../../errors.js";
import { sqlPositiveIntLiteral } from "../../database-id-filter.js";
import { issueReadSqlCondition } from "../authorization.js";
import {
  assertDatabasePermission,
  evaluateEffectivePermissions,
  isUuid,
  loadDatabasePermissionRows,
  toAuthorizationActorForRecords,
  type DbOrTx,
  type RecordServiceActor,
} from "./common.js";
import { resolveDatabaseOrThrow } from "./databases.js";
import {
  hydrateCompanyRecordsInTx,
  loadActiveColumnsForDatabase,
} from "./records-hydrate.js";

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function resolveOptionIdForFilter(
  options: ReadonlyArray<RecordSelectOption | RecordStatusOption> | undefined,
  rawInput: unknown,
): string {
  const str = String(rawInput ?? "").trim();
  if (!options || options.length === 0 || !str) return str;
  for (const opt of options) {
    if (opt.id === str) return opt.id;
  }
  const lower = str.toLowerCase();
  for (const opt of options) {
    if (opt.key.toLowerCase() === lower) return opt.id;
  }
  for (const opt of options) {
    if (opt.label.trim().toLowerCase() === lower) return opt.id;
  }
  return str;
}

function parseNumericValue(raw: unknown, fieldName: string): number {
  const num = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  if (!Number.isFinite(num)) {
    throw badRequest(`Filter on numeric field "${fieldName}" requires a finite number`);
  }
  return num;
}

function parseBooleanValue(raw: unknown, fieldName: string): boolean {
  if (typeof raw === "boolean") return raw;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw badRequest(`Filter on boolean field "${fieldName}" requires a boolean value`);
}

function parseTimestampIsoValue(raw: unknown, fieldName: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0 || Number.isNaN(Date.parse(raw.trim()))) {
    throw badRequest(`Filter on date/timestamp field "${fieldName}" requires a valid ISO-8601 date or timestamp`);
  }
  return new Date(raw.trim()).toISOString();
}

function buildUuidExpressionCondition(
  expr: SQL,
  clause: RecordFilterClause,
): SQL {
  const op = clause.operator;
  switch (op) {
    case "is_empty":
      return sql`${expr} IS NULL`;
    case "is_not_empty":
      return sql`${expr} IS NOT NULL`;
    case "eq": {
      if (clause.value === null) return sql`${expr} IS NULL`;
      const val = String(clause.value ?? "").trim();
      return isUuid(val) ? sql`${expr} = ${val}::uuid` : sql`false`;
    }
    case "neq": {
      if (clause.value === null) return sql`${expr} IS NOT NULL`;
      const val = String(clause.value ?? "").trim();
      return isUuid(val) ? sql`${expr} IS DISTINCT FROM ${val}::uuid` : sql`true`;
    }
    case "in": {
      const validIds = Array.isArray(clause.value)
        ? clause.value
            .map((v) => String(v ?? "").trim())
            .filter((v) => isUuid(v))
        : [];
      if (validIds.length === 0) return sql`false`;
      return sql`${expr} IN (${sql.join(
        validIds.map((v) => sql`${v}::uuid`),
        sql`, `,
      )})`;
    }
    case "not_in": {
      const validIds = Array.isArray(clause.value)
        ? clause.value
            .map((v) => String(v ?? "").trim())
            .filter((v) => isUuid(v))
        : [];
      if (validIds.length === 0) return sql`true`;
      return sql`(${expr} IS NULL OR ${expr} NOT IN (${sql.join(
        validIds.map((v) => sql`${v}::uuid`),
        sql`, `,
      )}))`;
    }
    default:
      throw badRequest(`Operator "${clause.operator}" is not supported for "${clause.field}"`);
  }
}

function buildTextExpressionCondition(
  expr: SQL,
  clause: RecordFilterClause,
  mapScalar: (v: unknown) => string = (v) => String(v ?? ""),
): SQL {
  const op = clause.operator;
  switch (op) {
    case "is_empty":
      return sql`(${expr} IS NULL OR ${expr} = '')`;
    case "is_not_empty":
      return sql`(${expr} IS NOT NULL AND ${expr} <> '')`;
    case "eq": {
      if (clause.value === null) return sql`${expr} IS NULL`;
      const val = mapScalar(clause.value);
      return sql`${expr} = ${val}::text`;
    }
    case "neq": {
      if (clause.value === null) return sql`${expr} IS NOT NULL`;
      const val = mapScalar(clause.value);
      return sql`${expr} IS DISTINCT FROM ${val}::text`;
    }
    case "in": {
      const arr = Array.isArray(clause.value) ? clause.value.map(mapScalar) : [];
      if (arr.length === 0) return sql`false`;
      return sql`${expr} IN (${sql.join(
        arr.map((v) => sql`${v}::text`),
        sql`, `,
      )})`;
    }
    case "not_in": {
      const arr = Array.isArray(clause.value) ? clause.value.map(mapScalar) : [];
      if (arr.length === 0) return sql`true`;
      return sql`(${expr} IS NULL OR ${expr} NOT IN (${sql.join(
        arr.map((v) => sql`${v}::text`),
        sql`, `,
      )}))`;
    }
    case "contains": {
      const pattern = `%${escapeLikePattern(mapScalar(clause.value))}%`;
      return sql`${expr} ILIKE ${pattern}::text ESCAPE '\\'`;
    }
    case "not_contains": {
      const pattern = `%${escapeLikePattern(mapScalar(clause.value))}%`;
      return sql`(${expr} IS NULL OR ${expr} NOT ILIKE ${pattern}::text ESCAPE '\\')`;
    }
    case "gt":
      return sql`${expr} > ${mapScalar(clause.value)}::text`;
    case "gte":
      return sql`${expr} >= ${mapScalar(clause.value)}::text`;
    case "lt":
      return sql`${expr} < ${mapScalar(clause.value)}::text`;
    case "lte":
      return sql`${expr} <= ${mapScalar(clause.value)}::text`;
  }
}

function buildTimestampExpressionCondition(
  expr: SQL,
  clause: RecordFilterClause,
): SQL {
  const op = clause.operator;
  switch (op) {
    case "is_empty":
      return sql`${expr} IS NULL`;
    case "is_not_empty":
      return sql`${expr} IS NOT NULL`;
    case "eq": {
      if (clause.value === null) return sql`${expr} IS NULL`;
      const iso = parseTimestampIsoValue(clause.value, clause.field);
      return sql`${expr} = ${iso}::timestamptz`;
    }
    case "neq": {
      if (clause.value === null) return sql`${expr} IS NOT NULL`;
      const iso = parseTimestampIsoValue(clause.value, clause.field);
      return sql`${expr} IS DISTINCT FROM ${iso}::timestamptz`;
    }
    case "gt":
      return sql`${expr} > ${parseTimestampIsoValue(clause.value, clause.field)}::timestamptz`;
    case "gte":
      return sql`${expr} >= ${parseTimestampIsoValue(clause.value, clause.field)}::timestamptz`;
    case "lt":
      return sql`${expr} < ${parseTimestampIsoValue(clause.value, clause.field)}::timestamptz`;
    case "lte":
      return sql`${expr} <= ${parseTimestampIsoValue(clause.value, clause.field)}::timestamptz`;
    case "in": {
      const arr = Array.isArray(clause.value)
        ? clause.value.map((v) => parseTimestampIsoValue(v, clause.field))
        : [];
      if (arr.length === 0) return sql`false`;
      return sql`${expr} IN (${sql.join(
        arr.map((v) => sql`${v}::timestamptz`),
        sql`, `,
      )})`;
    }
    case "not_in": {
      const arr = Array.isArray(clause.value)
        ? clause.value.map((v) => parseTimestampIsoValue(v, clause.field))
        : [];
      if (arr.length === 0) return sql`true`;
      return sql`(${expr} IS NULL OR ${expr} NOT IN (${sql.join(
        arr.map((v) => sql`${v}::timestamptz`),
        sql`, `,
      )}))`;
    }
    default:
      throw badRequest(
        `Operator "${op}" is not supported for date/timestamp field "${clause.field}"`,
      );
  }
}

async function resolveFilterTargetIdsInTx(
  tx: DbOrTx,
  companyId: string,
  targetDatabaseId: string,
  rawRefs: readonly string[],
): Promise<string[]> {
  const nonEmpty = [...new Set(rawRefs.map((r) => r.trim()).filter((r) => r.length > 0))];
  if (nonEmpty.length === 0) return [];
  const uuidRefs = [...new Set(nonEmpty.filter((r) => isUuid(r)).map((r) => r.toLowerCase()))];
  const lowerRefs = [...new Set(nonEmpty.map((r) => r.toLowerCase()))];

  const matchOr: SQL[] = [
    inArray(records.recordKey, nonEmpty),
    sql`lower(btrim(${records.title})) IN (${sql.join(
      lowerRefs.map((v) => sql`${v}::text`),
      sql`, `,
    )})`,
  ];
  if (uuidRefs.length > 0) {
    matchOr.unshift(inArray(records.id, uuidRefs));
  }

  const rows = await tx
    .select({ id: records.id })
    .from(records)
    .where(
      and(
        eq(records.companyId, companyId),
        eq(records.databaseId, targetDatabaseId),
        isNull(records.archivedAt),
        or(...matchOr),
      ),
    );

  return [...new Set(rows.map((r) => r.id))];
}

async function canActorReadTargetDatabaseInTx(
  tx: DbOrTx,
  companyId: string,
  targetDatabaseId: string,
  actor?: RecordServiceActor,
): Promise<boolean> {
  if (!actor) return true;
  const [[targetDb], permRows] = await Promise.all([
    tx
      .select()
      .from(recordDatabases)
      .where(
        and(
          eq(recordDatabases.companyId, companyId),
          eq(recordDatabases.id, targetDatabaseId),
        ),
      )
      .limit(1),
    loadDatabasePermissionRows(tx, companyId, targetDatabaseId),
  ]);
  if (!targetDb) return false;
  return evaluateEffectivePermissions(actor, targetDb, permRows).read;
}

function getCanActorReadTargetDatabaseInTx(
  tx: DbOrTx,
  companyId: string,
  targetDatabaseId: string,
  actor: RecordServiceActor | undefined,
  cache: Map<string, Promise<boolean>>,
): Promise<boolean> {
  const existing = cache.get(targetDatabaseId);
  if (existing) return existing;
  const pending = canActorReadTargetDatabaseInTx(tx, companyId, targetDatabaseId, actor);
  cache.set(targetDatabaseId, pending);
  return pending;
}

const UUID_FAST_PATH_RELATION_OPS = new Set(["eq", "in", "neq", "not_in"]);

async function buildRelationFilterConditionInTx(
  tx: DbOrTx,
  companyId: string,
  col: RecordColumnRow,
  clause: RecordFilterClause,
  actor: RecordServiceActor | undefined,
  targetDbReadCache: Map<string, Promise<boolean>>,
): Promise<SQL> {
  const isForward = col.isCanonicalEdgeOwner;
  const canonicalId = isForward ? col.id : col.pairedColumnId;
  if (!canonicalId || !col.relationTargetDatabaseId) {
    return sql`false`;
  }

  const anyActiveEdgeSql = isForward
    ? sql`EXISTS (
        SELECT 1 FROM ${recordRelations} rr
        INNER JOIN ${records} tr ON tr.id = rr.to_record_id AND tr.archived_at IS NULL
        WHERE rr.company_id = ${companyId}::uuid
          AND rr.canonical_column_id = ${canonicalId}::uuid
          AND rr.from_record_id = ${records.id}
      )`
    : sql`EXISTS (
        SELECT 1 FROM ${recordRelations} rr
        INNER JOIN ${records} tr ON tr.id = rr.from_record_id AND tr.archived_at IS NULL
        WHERE rr.company_id = ${companyId}::uuid
          AND rr.canonical_column_id = ${canonicalId}::uuid
          AND rr.to_record_id = ${records.id}
      )`;

  if (clause.operator === "is_empty") {
    return sql`NOT (${anyActiveEdgeSql})`;
  }
  if (clause.operator === "is_not_empty") {
    return anyActiveEdgeSql;
  }

  const positiveOps = new Set(["eq", "in", "contains"]);
  const negativeOps = new Set(["neq", "not_in", "not_contains"]);

  if (!positiveOps.has(clause.operator) && !negativeOps.has(clause.operator)) {
    throw badRequest(`Operator "${clause.operator}" is not supported on relation column "${col.key}"`);
  }

  const rawValues = Array.isArray(clause.value)
    ? clause.value.map((v) => String(v ?? ""))
    : clause.value === null || clause.value === undefined
      ? []
      : [String(clause.value)];
  const nonEmptyValues = [
    ...new Set(rawValues.map((v) => v.trim()).filter((v) => v.length > 0)),
  ];

  const canReadTarget =
    col.relationTargetDatabaseId === col.databaseId
      ? true
      : await getCanActorReadTargetDatabaseInTx(
          tx,
          companyId,
          col.relationTargetDatabaseId,
          actor,
          targetDbReadCache,
        );

  const allTokensAreUuids =
    nonEmptyValues.length > 0 && nonEmptyValues.every((v) => isUuid(v));
  const useUuidFastPath =
    canReadTarget && allTokensAreUuids && UUID_FAST_PATH_RELATION_OPS.has(clause.operator);

  const targetIds =
    nonEmptyValues.length === 0
      ? []
      : !canReadTarget || useUuidFastPath
        ? [...new Set(nonEmptyValues.filter((v) => isUuid(v)).map((v) => v.toLowerCase()))]
        : await resolveFilterTargetIdsInTx(
            tx,
            companyId,
            col.relationTargetDatabaseId,
            nonEmptyValues,
          );

  if (targetIds.length === 0) {
    if (clause.value === null) {
      return positiveOps.has(clause.operator) ? sql`NOT (${anyActiveEdgeSql})` : anyActiveEdgeSql;
    }
    return positiveOps.has(clause.operator) ? sql`false` : sql`true`;
  }

  const targetIdSqlList = sql.join(
    targetIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

  const buildTargetMatchSql = (edgeTargetCol: SQL): SQL => {
    if (!useUuidFastPath) {
      return sql`${edgeTargetCol} IN (${targetIdSqlList})`;
    }
    const rawTokenSqlList = sql.join(
      nonEmptyValues.map((v) => sql`${v}::text`),
      sql`, `,
    );
    const lowerTokenSqlList = sql.join(
      targetIds.map((v) => sql`${v}::text`),
      sql`, `,
    );
    return sql`(${edgeTargetCol} IN (${targetIdSqlList}) OR tr.record_key IN (${rawTokenSqlList}) OR lower(btrim(tr.title)) IN (${lowerTokenSqlList}))`;
  };

  const matchingEdgeSql = isForward
    ? sql`EXISTS (
        SELECT 1 FROM ${recordRelations} rr
        INNER JOIN ${records} tr
          ON tr.id = rr.to_record_id
          AND tr.company_id = ${companyId}::uuid
          AND tr.database_id = ${col.relationTargetDatabaseId}::uuid
          AND tr.archived_at IS NULL
        WHERE rr.company_id = ${companyId}::uuid
          AND rr.canonical_column_id = ${canonicalId}::uuid
          AND rr.from_record_id = ${records.id}
          AND ${buildTargetMatchSql(sql`rr.to_record_id`)}
      )`
    : sql`EXISTS (
        SELECT 1 FROM ${recordRelations} rr
        INNER JOIN ${records} tr
          ON tr.id = rr.from_record_id
          AND tr.company_id = ${companyId}::uuid
          AND tr.database_id = ${col.relationTargetDatabaseId}::uuid
          AND tr.archived_at IS NULL
        WHERE rr.company_id = ${companyId}::uuid
          AND rr.canonical_column_id = ${canonicalId}::uuid
          AND rr.to_record_id = ${records.id}
          AND ${buildTargetMatchSql(sql`rr.from_record_id`)}
      )`;

  return positiveOps.has(clause.operator) ? matchingEdgeSql : sql`NOT (${matchingEdgeSql})`;
}

async function buildFilterConditionInTx(
  tx: DbOrTx,
  companyId: string,
  activeColumns: readonly RecordColumnRow[],
  clause: RecordFilterClause,
  actor: RecordServiceActor | undefined,
  targetDbReadCache: Map<string, Promise<boolean>>,
): Promise<SQL> {
  const field = clause.field.trim();
  const lowerField = field.toLowerCase();

  // Built-in fields
  if (isRecordIdFilterField(field, activeColumns)) {
    return buildUuidExpressionCondition(sql`${records.id}`, clause);
  }
  if (lowerField === "title") {
    return buildTextExpressionCondition(sql`${records.title}`, clause);
  }
  if (lowerField === "recordkey" || lowerField === "record_key") {
    return buildTextExpressionCondition(sql`${records.recordKey}`, clause);
  }
  if (lowerField === "createdat" || lowerField === "created_at") {
    return buildTimestampExpressionCondition(sql`${records.createdAt}`, clause);
  }
  if (lowerField === "updatedat" || lowerField === "updated_at") {
    return buildTimestampExpressionCondition(sql`${records.updatedAt}`, clause);
  }
  if (lowerField === "haslinkedtasks" || lowerField === "has_linked_tasks") {
    const issueReadCond = actor
      ? await issueReadSqlCondition(tx as Db, toAuthorizationActorForRecords(actor, companyId))
      : sql`true`;
    const hasLinkSql = sql`EXISTS (
      SELECT 1 FROM ${recordIssueLinks} ril
      INNER JOIN ${issues} ON ${issues.id} = ril.issue_id AND ${issues.hiddenAt} IS NULL AND (${issueReadCond})
      WHERE ril.company_id = ${companyId}::uuid AND ril.record_id = ${records.id}
    )`;
    if (clause.operator === "is_empty") return sql`NOT (${hasLinkSql})`;
    if (clause.operator === "is_not_empty") return hasLinkSql;
    const boolVal = parseBooleanValue(clause.value, clause.field);
    if (clause.operator === "eq") {
      return boolVal ? hasLinkSql : sql`NOT (${hasLinkSql})`;
    }
    if (clause.operator === "neq") {
      return boolVal ? sql`NOT (${hasLinkSql})` : hasLinkSql;
    }
    throw badRequest(`Operator "${clause.operator}" is not supported for "hasLinkedTasks"`);
  }

  // Active column lookup
  const col = activeColumns.find(
    (c) => (isUuid(field) && c.id === field) || c.key === lowerField,
  );
  if (!col) {
    throw badRequest(`Unknown filter field "${clause.field}"`);
  }

  if (col.kind === "relation") {
    return buildRelationFilterConditionInTx(tx, companyId, col, clause, actor, targetDbReadCache);
  }

  const jsonElem = sql`(${records.values} -> ${col.id}::text)`;
  const jsonText = sql`(${records.values} ->> ${col.id}::text)`;

  if (
    col.kind === "multi_select" ||
    col.kind === "files" ||
    ((col.kind === "user" || col.kind === "agent") && col.config?.multiple === true)
  ) {
    const safeArray = sql`(CASE WHEN jsonb_typeof(${jsonElem}) = 'array' THEN ${jsonElem} ELSE '[]'::jsonb END)`;
    const mapOption =
      col.kind === "multi_select"
        ? (v: unknown) => resolveOptionIdForFilter(col.config?.options, v)
        : (v: unknown) => String(v ?? "").trim();

    switch (clause.operator) {
      case "is_empty":
        return sql`jsonb_array_length(${safeArray}) = 0`;
      case "is_not_empty":
        return sql`jsonb_array_length(${safeArray}) > 0`;
      case "contains":
      case "eq": {
        const items = Array.isArray(clause.value)
          ? clause.value.map(mapOption)
          : [mapOption(clause.value)];
        if (items.length === 0) return sql`jsonb_array_length(${safeArray}) = 0`;
        const subChecks = items.map(
          (item) =>
            sql`EXISTS (SELECT 1 FROM jsonb_array_elements_text(${safeArray}) AS elem WHERE elem = ${item}::text)`,
        );
        return sql`(${sql.join(subChecks, sql` AND `)})`;
      }
      case "not_contains":
      case "neq": {
        const items = Array.isArray(clause.value)
          ? clause.value.map(mapOption)
          : [mapOption(clause.value)];
        if (items.length === 0) return sql`true`;
        return sql`NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(${safeArray}) AS elem
          WHERE elem IN (${sql.join(
            items.map((item) => sql`${item}::text`),
            sql`, `,
          )})
        )`;
      }
      case "in": {
        const items = Array.isArray(clause.value) ? clause.value.map(mapOption) : [];
        if (items.length === 0) return sql`false`;
        return sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(${safeArray}) AS elem
          WHERE elem IN (${sql.join(
            items.map((item) => sql`${item}::text`),
            sql`, `,
          )})
        )`;
      }
      case "not_in": {
        const items = Array.isArray(clause.value) ? clause.value.map(mapOption) : [];
        if (items.length === 0) return sql`true`;
        return sql`NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(${safeArray}) AS elem
          WHERE elem IN (${sql.join(
            items.map((item) => sql`${item}::text`),
            sql`, `,
          )})
        )`;
      }
      default:
        throw badRequest(
          `Operator "${clause.operator}" is not supported on multi-value column "${col.key}"`,
        );
    }
  }

  if (col.kind === "number") {
    const numExpr = sql`(CASE WHEN jsonb_typeof(${jsonElem}) = 'number' THEN (${jsonText})::numeric ELSE NULL END)`;
    switch (clause.operator) {
      case "is_empty":
        return sql`${numExpr} IS NULL`;
      case "is_not_empty":
        return sql`${numExpr} IS NOT NULL`;
      case "eq":
        if (clause.value === null) return sql`${numExpr} IS NULL`;
        return sql`${numExpr} = ${parseNumericValue(clause.value, col.key)}::numeric`;
      case "neq":
        if (clause.value === null) return sql`${numExpr} IS NOT NULL`;
        return sql`${numExpr} IS DISTINCT FROM ${parseNumericValue(clause.value, col.key)}::numeric`;
      case "gt":
        return sql`${numExpr} > ${parseNumericValue(clause.value, col.key)}::numeric`;
      case "gte":
        return sql`${numExpr} >= ${parseNumericValue(clause.value, col.key)}::numeric`;
      case "lt":
        return sql`${numExpr} < ${parseNumericValue(clause.value, col.key)}::numeric`;
      case "lte":
        return sql`${numExpr} <= ${parseNumericValue(clause.value, col.key)}::numeric`;
      case "in": {
        const nums = Array.isArray(clause.value)
          ? clause.value.map((v) => parseNumericValue(v, col.key))
          : [];
        if (nums.length === 0) return sql`false`;
        return sql`${numExpr} IN (${sql.join(
          nums.map((n) => sql`${n}::numeric`),
          sql`, `,
        )})`;
      }
      case "not_in": {
        const nums = Array.isArray(clause.value)
          ? clause.value.map((v) => parseNumericValue(v, col.key))
          : [];
        if (nums.length === 0) return sql`true`;
        return sql`(${numExpr} IS NULL OR ${numExpr} NOT IN (${sql.join(
          nums.map((n) => sql`${n}::numeric`),
          sql`, `,
        )}))`;
      }
      default:
        throw badRequest(`Operator "${clause.operator}" is not supported on number column "${col.key}"`);
    }
  }

  if (col.kind === "boolean") {
    const boolExpr = sql`(CASE WHEN jsonb_typeof(${jsonElem}) = 'boolean' THEN (${jsonText})::boolean ELSE NULL END)`;
    switch (clause.operator) {
      case "is_empty":
        return sql`${boolExpr} IS NULL`;
      case "is_not_empty":
        return sql`${boolExpr} IS NOT NULL`;
      case "eq":
        if (clause.value === null) return sql`${boolExpr} IS NULL`;
        return sql`${boolExpr} = ${parseBooleanValue(clause.value, col.key)}::boolean`;
      case "neq":
        if (clause.value === null) return sql`${boolExpr} IS NOT NULL`;
        return sql`${boolExpr} IS DISTINCT FROM ${parseBooleanValue(clause.value, col.key)}::boolean`;
      case "in": {
        const bools = Array.isArray(clause.value)
          ? clause.value.map((v) => parseBooleanValue(v, col.key))
          : [];
        if (bools.length === 0) return sql`false`;
        return sql`${boolExpr} IN (${sql.join(
          bools.map((b) => sql`${b}::boolean`),
          sql`, `,
        )})`;
      }
      case "not_in": {
        const bools = Array.isArray(clause.value)
          ? clause.value.map((v) => parseBooleanValue(v, col.key))
          : [];
        if (bools.length === 0) return sql`true`;
        return sql`(${boolExpr} IS NULL OR ${boolExpr} NOT IN (${sql.join(
          bools.map((b) => sql`${b}::boolean`),
          sql`, `,
        )}))`;
      }
      default:
        throw badRequest(`Operator "${clause.operator}" is not supported on boolean column "${col.key}"`);
    }
  }

  if (col.kind === "date") {
    const dateTsExpr = sql`(CASE WHEN ${jsonText} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN (${jsonText})::timestamptz ELSE NULL END)`;
    if (
      clause.operator === "contains" ||
      clause.operator === "not_contains"
    ) {
      return buildTextExpressionCondition(jsonText, clause);
    }
    return buildTimestampExpressionCondition(dateTsExpr, clause);
  }

  if (col.kind === "select" || col.kind === "status") {
    return buildTextExpressionCondition(jsonText, clause, (v) =>
      resolveOptionIdForFilter(col.config?.options, v),
    );
  }

  if (col.kind === "json") {
    switch (clause.operator) {
      case "is_empty":
        return sql`(${jsonElem} IS NULL OR jsonb_typeof(${jsonElem}) = 'null')`;
      case "is_not_empty":
        return sql`(${jsonElem} IS NOT NULL AND jsonb_typeof(${jsonElem}) <> 'null')`;
      case "eq":
        return sql`${jsonElem} = ${JSON.stringify(clause.value ?? null)}::jsonb`;
      case "neq":
        return sql`${jsonElem} IS DISTINCT FROM ${JSON.stringify(clause.value ?? null)}::jsonb`;
      case "contains":
        return sql`(${jsonElem} IS NOT NULL AND ${jsonElem} @> ${JSON.stringify(clause.value ?? null)}::jsonb)`;
      case "not_contains":
        return sql`(${jsonElem} IS NULL OR NOT (${jsonElem} @> ${JSON.stringify(clause.value ?? null)}::jsonb))`;
      default:
        throw badRequest(`Operator "${clause.operator}" is not supported on json column "${col.key}"`);
    }
  }

  return buildTextExpressionCondition(jsonText, clause);
}

function buildOrderByExpressions(
  activeColumns: readonly RecordColumnRow[],
  sorts: readonly RecordSortClause[],
): SQL[] {
  if (sorts.length === 0) {
    return [asc(records.position), asc(records.createdAt), asc(records.id)];
  }

  const orderExprs: SQL[] = [];
  for (const sort of sorts) {
    const field = sort.field.trim();
    const lowerField = field.toLowerCase();
    const isDesc = sort.direction === "desc";

    if (lowerField === "position") {
      orderExprs.push(isDesc ? desc(records.position) : asc(records.position));
      continue;
    }
    if (lowerField === "title") {
      orderExprs.push(isDesc ? desc(records.title) : asc(records.title));
      continue;
    }
    if (lowerField === "createdat" || lowerField === "created_at") {
      orderExprs.push(isDesc ? desc(records.createdAt) : asc(records.createdAt));
      continue;
    }
    if (lowerField === "updatedat" || lowerField === "updated_at") {
      orderExprs.push(isDesc ? desc(records.updatedAt) : asc(records.updatedAt));
      continue;
    }
    if (lowerField === "recordkey" || lowerField === "record_key") {
      orderExprs.push(
        isDesc
          ? sql`${records.recordKey} DESC NULLS LAST`
          : sql`${records.recordKey} ASC NULLS LAST`,
      );
      continue;
    }

    const col = activeColumns.find(
      (c) => (isUuid(field) && c.id === field) || c.key === lowerField,
    );
    if (!col) {
      throw badRequest(`Unknown sort field "${sort.field}"`);
    }
    if (col.kind === "relation" || col.kind === "files") {
      throw badRequest(`Cannot sort directly by ${col.kind} column "${col.key}"`);
    }

    const jsonElem = sql`(${records.values} -> ${col.id}::text)`;
    const jsonText = sql`(${records.values} ->> ${col.id}::text)`;

    if (col.kind === "number") {
      const numExpr = sql`(CASE WHEN jsonb_typeof(${jsonElem}) = 'number' THEN (${jsonText})::numeric ELSE NULL END)`;
      orderExprs.push(isDesc ? sql`${numExpr} DESC NULLS LAST` : sql`${numExpr} ASC NULLS LAST`);
    } else if (col.kind === "boolean") {
      const boolExpr = sql`(CASE WHEN jsonb_typeof(${jsonElem}) = 'boolean' THEN (${jsonText})::boolean ELSE NULL END)`;
      orderExprs.push(isDesc ? sql`${boolExpr} DESC NULLS LAST` : sql`${boolExpr} ASC NULLS LAST`);
    } else if (col.kind === "date") {
      const dateExpr = sql`(CASE WHEN ${jsonText} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN (${jsonText})::timestamptz ELSE NULL END)`;
      orderExprs.push(isDesc ? sql`${dateExpr} DESC NULLS LAST` : sql`${dateExpr} ASC NULLS LAST`);
    } else if ((col.kind === "status" || col.kind === "select") && (col.config?.options?.length ?? 0) > 0) {
      const opts = col.config!.options!;
      const whenBranches = opts.map(
        (opt, idx) => sql`WHEN ${jsonText} = ${opt.id}::text THEN ${idx}::int`,
      );
      const rankExpr = sql`(CASE ${sql.join(whenBranches, sql` `)} ELSE NULL END)`;
      orderExprs.push(isDesc ? sql`${rankExpr} DESC NULLS LAST` : sql`${rankExpr} ASC NULLS LAST`);
    } else {
      orderExprs.push(isDesc ? sql`${jsonText} DESC NULLS LAST` : sql`${jsonText} ASC NULLS LAST`);
    }
  }

  orderExprs.push(asc(records.id));
  return orderExprs;
}

function computeQueryCursorFingerprint(
  databaseId: string,
  input: QueryCompanyRecordsInput,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        databaseId,
        search: input.search?.trim() ?? "",
        filters: input.filters ?? [],
        sorts: input.sorts ?? [],
        includeArchived: input.includeArchived ?? false,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

function encodePaginationCursor(fingerprint: string, offset: number): string {
  return Buffer.from(JSON.stringify({ f: fingerprint, o: offset }), "utf8").toString("base64url");
}

const MAX_PAGINATION_OFFSET = 2_147_483_647;

function decodePaginationCursor(cursor: string, expectedFingerprint: string): number {
  let parsed: { f?: unknown; o?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      f?: unknown;
      o?: unknown;
    };
  } catch {
    throw badRequest("Invalid pagination cursor");
  }
  if (
    parsed.f !== expectedFingerprint ||
    typeof parsed.o !== "number" ||
    !Number.isSafeInteger(parsed.o) ||
    parsed.o < 0 ||
    parsed.o > MAX_PAGINATION_OFFSET
  ) {
    throw badRequest("Pagination cursor is invalid or belongs to a different query");
  }
  return parsed.o;
}

const MAX_QUERY_LIMIT = 200;
const BUILT_IN_SORT_FIELDS = new Set([
  "position", "title", "createdat", "created_at", "updatedat", "updated_at", "recordkey", "record_key",
]);

type SpeculativeRowsFetch = {
  limit: number;
  fingerprint: string;
  offset: number;
  rowsPromise: Promise<Array<{ record: typeof records.$inferSelect }>>;
  countPromise?: Promise<Array<{ cnt: number }>>;
  buildCountQuery: () => Promise<Array<{ cnt: number }>>;
};

function canSpeculateRowsQuery(input: QueryCompanyRecordsInput): boolean {
  return (
    (input.filters?.length ?? 0) === 0 &&
    (input.sorts ?? []).every((sort) => BUILT_IN_SORT_FIELDS.has(sort.field.trim().toLowerCase()))
  );
}

function buildRowsAndCountQueries(
  db: Db,
  companyId: string,
  databaseId: string,
  input: QueryCompanyRecordsInput,
  extraWhereClauses: readonly SQL[],
  orderExprs: readonly SQL[],
  limit: number,
  offset: number,
) {
  const whereClauses: SQL[] = [
    eq(records.companyId, companyId),
    eq(records.databaseId, databaseId),
    ...(input.includeArchived ? [] : [isNull(records.archivedAt)]),
  ];
  const trimmedSearch = input.search?.trim() ?? "";
  const needsDocumentsJoin = trimmedSearch.length > 0;
  if (needsDocumentsJoin) {
    const pattern = `%${escapeLikePattern(trimmedSearch)}%`;
    whereClauses.push(
      sql`(${records.title} ILIKE ${pattern}::text ESCAPE '\\' OR coalesce(${documents.latestBody}, '') ILIKE ${pattern}::text ESCAPE '\\')`,
    );
  }
  if (extraWhereClauses.length > 0) whereClauses.push(...extraWhereClauses);

  const combinedWhere = and(...whereClauses);
  const boundedLimitPlusOne = sqlPositiveIntLiteral(Math.min(limit + 1, MAX_QUERY_LIMIT + 1)) as unknown as number;
  const rowsBase = db.select({ record: records }).from(records);
  const rowsOrdered = (needsDocumentsJoin ? rowsBase.leftJoin(documents, eq(documents.id, records.documentId)) : rowsBase)
    .where(combinedWhere)
    .orderBy(...orderExprs)
    .limit(boundedLimitPlusOne);
  const rowsQuery = offset > 0 ? rowsOrdered.offset(sqlPositiveIntLiteral(offset) as unknown as number) : rowsOrdered;

  const buildCountQuery = () => {
    const countBase = db.select({ cnt: sql<number>`count(*)::int` }).from(records);
    return (needsDocumentsJoin ? countBase.leftJoin(documents, eq(documents.id, records.documentId)) : countBase)
      .where(combinedWhere)
      .execute();
  };
  return { rowsQuery, buildCountQuery };
}

function startSpeculativeRowsFetch(
  db: Db,
  companyId: string,
  databaseId: string,
  input: QueryCompanyRecordsInput,
): SpeculativeRowsFetch | undefined {
  if (!canSpeculateRowsQuery(input)) return undefined;
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), MAX_QUERY_LIMIT);
  const fingerprint = computeQueryCursorFingerprint(databaseId, input);
  let offset = 0;
  if (input.cursor) {
    try {
      offset = decodePaginationCursor(input.cursor, fingerprint);
    } catch {
      return undefined;
    }
  }
  const { rowsQuery, buildCountQuery } = buildRowsAndCountQueries(
    db, companyId, databaseId, input, [], buildOrderByExpressions([], input.sorts ?? []), limit, offset,
  );
  const rowsPromise = rowsQuery.execute();
  rowsPromise.catch(() => {});
  const countPromise = offset > 0 ? buildCountQuery() : undefined;
  countPromise?.catch(() => {});
  return { limit, fingerprint, offset, rowsPromise, countPromise, buildCountQuery };
}

async function loadPermissionsAndColumnsForQuery(
  db: Db,
  companyId: string,
  database: RecordDatabaseRow,
  actor: RecordServiceActor | undefined,
  speculativeInput?: QueryCompanyRecordsInput,
): Promise<{ activeColumns: RecordColumnRow[]; speculative?: SpeculativeRowsFetch }> {
  await assertDatabasePermission(db, database, actor, "read");
  const columnsPromise = loadActiveColumnsForDatabase(db, companyId, database.id);
  const speculative = speculativeInput ? startSpeculativeRowsFetch(db, companyId, database.id, speculativeInput) : undefined;
  return { activeColumns: await columnsPromise, speculative };
}

async function executeQueryForDatabase(
  db: Db,
  companyId: string,
  database: RecordDatabaseRow,
  input: QueryCompanyRecordsInput,
  actor?: RecordServiceActor,
  preloadedActiveColumns?: RecordColumnRow[],
  speculative?: SpeculativeRowsFetch,
): Promise<QueryCompanyRecordsResponse> {
  const activeColumns = preloadedActiveColumns ?? (await loadActiveColumnsForDatabase(db, companyId, database.id));
  const limit = speculative?.limit ?? Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), MAX_QUERY_LIMIT);
  const fingerprint = speculative?.fingerprint ?? computeQueryCursorFingerprint(database.id, input);
  const offset = speculative?.offset ?? (input.cursor ? decodePaginationCursor(input.cursor, fingerprint) : 0);

  let rowsPromise: Promise<Array<{ record: typeof records.$inferSelect }>>;
  let countPromise: Promise<Array<{ cnt: number }>> | undefined;
  let buildCountQuery: () => Promise<Array<{ cnt: number }>>;

  if (speculative) {
    ({ rowsPromise, countPromise, buildCountQuery } = speculative);
  } else {
    const targetDbReadCache = new Map<string, Promise<boolean>>();
    const filterClauses = input.filters ?? [];
    const extraWhereClauses =
      filterClauses.length > 0
        ? await Promise.all(
            filterClauses.map((clause) => buildFilterConditionInTx(db, companyId, activeColumns, clause, actor, targetDbReadCache)),
          )
        : [];
    const orderExprs = buildOrderByExpressions(activeColumns, input.sorts ?? []);
    const built = buildRowsAndCountQueries(db, companyId, database.id, input, extraWhereClauses, orderExprs, limit, offset);
    rowsPromise = built.rowsQuery.execute();
    buildCountQuery = built.buildCountQuery;
  }

  let fetchedRows: Array<{ record: typeof records.$inferSelect }>;
  let totalCount: number;
  let hydrated: QueryCompanyRecordsResponse["records"];

  if (offset > 0) {
    const [rows, countRows] = await Promise.all([rowsPromise, countPromise ?? buildCountQuery()]);
    fetchedRows = rows;
    totalCount = countRows[0]?.cnt ?? 0;
    hydrated = await hydrateCompanyRecordsInTx({
      tx: db, companyId, database, recordRows: fetchedRows.slice(0, limit).map((r) => r.record), activeColumns, includeBody: input.includeBody ?? false, actor,
    });
  } else {
    fetchedRows = await rowsPromise;
    const pageRecordRows = fetchedRows.slice(0, limit).map((r) => r.record);
    const hydratePromise = hydrateCompanyRecordsInTx({
      tx: db, companyId, database, recordRows: pageRecordRows, activeColumns, includeBody: input.includeBody ?? false, actor,
    });
    if (fetchedRows.length > limit) {
      const [hydratedRows, countRows] = await Promise.all([hydratePromise, buildCountQuery()]);
      hydrated = hydratedRows;
      totalCount = countRows[0]?.cnt ?? 0;
    } else {
      hydrated = await hydratePromise;
      totalCount = pageRecordRows.length;
    }
  }

  const hasMore = fetchedRows.length > limit;
  return { records: hydrated, nextCursor: hasMore ? encodePaginationCursor(fingerprint, offset + limit) : null, totalCount };
}

export async function queryRecords(
  db: Db,
  companyId: string,
  dbRef: string,
  input: QueryCompanyRecordsInput,
  actor?: RecordServiceActor,
): Promise<QueryCompanyRecordsResponse> {
  const database = await resolveDatabaseOrThrow(db, companyId, dbRef);
  const { activeColumns, speculative } = await loadPermissionsAndColumnsForQuery(db, companyId, database, actor, input);
  return executeQueryForDatabase(db, companyId, database, input, actor, activeColumns, speculative);
}

export async function listRecords(
  db: Db,
  companyId: string,
  dbRef: string,
  query: ListCompanyRecordsQueryInput,
  actor?: RecordServiceActor,
): Promise<QueryCompanyRecordsResponse> {
  const database = await resolveDatabaseOrThrow(db, companyId, dbRef);
  const baseInput: QueryCompanyRecordsInput = {
    search: query.search ?? query.q,
    filters: [],
    sorts: [],
    includeBody: query.includeBody ?? false,
    includeArchived: query.includeArchived ?? false,
    limit: query.limit ?? 50,
    cursor: query.cursor ?? null,
  };
  const { activeColumns, speculative } = await loadPermissionsAndColumnsForQuery(
    db, companyId, database, actor, query.status ? undefined : baseInput,
  );
  if (query.status) {
    const statusCol =
      activeColumns.find((c) => c.kind === "status" && c.key === "status") ??
      activeColumns.find((c) => c.kind === "status") ??
      activeColumns.find((c) => c.key === "status");
    if (!statusCol) throw badRequest(`Database "${database.path}" has no status column to filter by`);
    baseInput.filters = [{ field: statusCol.key, operator: "eq", value: query.status }];
  }
  return executeQueryForDatabase(db, companyId, database, baseInput, actor, activeColumns, speculative);
}

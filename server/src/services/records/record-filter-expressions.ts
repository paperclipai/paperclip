import { sql, type SQL } from "drizzle-orm";
import {
  BUILTIN_RECORD_ID_FILTER_FIELD,
  type RecordFilterClause,
  type RecordSelectOption,
  type RecordStatusOption,
} from "@paperclipai/shared";
import { badRequest } from "../../errors.js";
import { isUuid } from "./common.js";

export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function resolveOptionIdForFilter(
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

export function parseNumericValue(raw: unknown, fieldName: string): number {
  const num = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  if (!Number.isFinite(num)) {
    throw badRequest(`Filter on numeric field "${fieldName}" requires a finite number`);
  }
  return num;
}

export function parseBooleanValue(raw: unknown, fieldName: string): boolean {
  if (typeof raw === "boolean") return raw;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw badRequest(`Filter on boolean field "${fieldName}" requires a boolean value`);
}

export function parseTimestampIsoValue(raw: unknown, fieldName: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0 || Number.isNaN(Date.parse(raw.trim()))) {
    throw badRequest(`Filter on date/timestamp field "${fieldName}" requires a valid ISO-8601 date or timestamp`);
  }
  return new Date(raw.trim()).toISOString();
}

export function buildUuidExpressionCondition(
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

export function buildTextExpressionCondition(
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

export function buildTimestampExpressionCondition(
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

/**
 * Evaluates a filter clause against a record's built-in UUID when the clause
 * targets the built-in record ID (and not a custom column keyed `id`).
 * Returns `null` if the clause targets a different field.
 */
export function matchesBuiltInRecordIdFilter(
  recordId: string,
  props: Record<string, unknown>,
  clause: RecordFilterClause,
): boolean | null {
  const fieldKey = clause.field.trim();
  if (!fieldKey) return null;
  const lowerField = fieldKey.toLowerCase();
  const isBuiltInRecordId =
    fieldKey === BUILTIN_RECORD_ID_FILTER_FIELD ||
    ((lowerField === "id" || lowerField === "recordid" || lowerField === "record_id") &&
      !Object.prototype.hasOwnProperty.call(props, fieldKey) &&
      !Object.prototype.hasOwnProperty.call(props, lowerField));

  if (!isBuiltInRecordId) return null;

  const actualId = recordId.trim().toLowerCase();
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

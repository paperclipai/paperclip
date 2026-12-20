import type { RecordFilterClause } from "./types/records.js";
import type { RecordSchemaColumnLike } from "./records-properties.js";

export const BUILTIN_RECORD_ID_FILTER_FIELD = "recordId" as const;

/**
 * Guaranteed non-colliding built-in record-ID filter token.
 * Custom column keys must match `RECORD_COLUMN_KEY_REGEX` (`/^[a-z][a-z0-9_]{0,63}$/`),
 * so a `$`-prefixed token can never shadow a user-defined column even when a database
 * defines custom `id`, `recordid`, and `record_id` columns simultaneously.
 */
export const RESERVED_BUILTIN_RECORD_ID_FILTER_FIELD = "$recordId" as const;

export type BuiltinRecordIdFilterField =
  | typeof BUILTIN_RECORD_ID_FILTER_FIELD
  | "record_id"
  | "id"
  | typeof RESERVED_BUILTIN_RECORD_ID_FILTER_FIELD;

const RECORD_ID_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isRecordIdFilterField(
  field: string,
  activeColumns?: readonly Pick<RecordSchemaColumnLike, "id" | "key">[],
): boolean {
  const trimmed = field.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower === RESERVED_BUILTIN_RECORD_ID_FILTER_FIELD.toLowerCase()) {
    return true;
  }
  if (lower !== "id" && lower !== "recordid" && lower !== "record_id") return false;
  if (
    activeColumns?.some(
      (col) => col.id === trimmed || col.key.toLowerCase() === lower,
    )
  ) {
    return false;
  }
  return true;
}

export function resolveBuiltinRecordIdFilterField(
  activeColumns?: readonly Pick<RecordSchemaColumnLike, "id" | "key">[],
): BuiltinRecordIdFilterField {
  if (!activeColumns?.length) return BUILTIN_RECORD_ID_FILTER_FIELD;
  const keys = new Set(activeColumns.map((col) => col.key.toLowerCase()));
  if (!keys.has("recordid")) return BUILTIN_RECORD_ID_FILTER_FIELD;
  if (!keys.has("record_id")) return "record_id";
  if (!keys.has("id")) return "id";
  return RESERVED_BUILTIN_RECORD_ID_FILTER_FIELD;
}

export function matchesRecordIdFilterClause(
  recordId: string,
  clause: Pick<RecordFilterClause, "operator" | "value">,
): boolean {
  const actualId = recordId.trim().toLowerCase();
  switch (clause.operator) {
    case "is_empty":
      return false;
    case "is_not_empty":
      return true;
    case "eq": {
      if (clause.value === null) return false;
      const target = String(clause.value ?? "").trim().toLowerCase();
      return RECORD_ID_UUID_RE.test(target) && actualId === target;
    }
    case "neq": {
      if (clause.value === null) return true;
      const target = String(clause.value ?? "").trim().toLowerCase();
      return !RECORD_ID_UUID_RE.test(target) || actualId !== target;
    }
    case "in":
      return (
        Array.isArray(clause.value) &&
        clause.value.some((v) => {
          const target = String(v ?? "").trim().toLowerCase();
          return RECORD_ID_UUID_RE.test(target) && actualId === target;
        })
      );
    case "not_in":
      return (
        !Array.isArray(clause.value) ||
        !clause.value.some((v) => {
          const target = String(v ?? "").trim().toLowerCase();
          return RECORD_ID_UUID_RE.test(target) && actualId === target;
        })
      );
    default:
      return false;
  }
}

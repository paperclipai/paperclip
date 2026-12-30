import { sql, type SQLWrapper } from "drizzle-orm";

export function uuidArrayParam(ids: readonly string[]) {
  return sql`${sql.param(ids)}::uuid[]`;
}

export function inUuidArray(column: SQLWrapper, ids: readonly string[]) {
  return sql<boolean>`${column} = any(${sql.param(ids)}::uuid[])`;
}

export function inTextArray(column: SQLWrapper, values: readonly string[]) {
  return sql<boolean>`${column} = any(${sql.param(values)}::text[])`;
}

const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isCanonicalUuid(value: string): boolean {
  return CANONICAL_UUID_RE.test(value);
}

// Mirrors Postgres uuid_in: 32 hex digits in any case, an optional hyphen after each group of four
// (never leading or trailing), optionally wrapped in one pair of braces.
const UUID_TEXT_RE = /^(?:[0-9a-f]{4}(?:-?[0-9a-f]{4}){7}|\{[0-9a-f]{4}(?:-?[0-9a-f]{4}){7}\})$/i;

/** True when a request-supplied id can be bound to a Postgres uuid parameter without a cast error. */
export function isUuidText(value: string): boolean {
  return UUID_TEXT_RE.test(value);
}

export function textAsUuid(column: SQLWrapper) {
  return sql<string | null>`case when octet_length(${column}) = 36 and ((${column}) collate "C") like '________-____-____-____-____________' and translate(${column}, '0123456789abcdef', '') = '----' then (${column})::uuid else null end`;
}

export function sqlPositiveIntLiteral(value: number) {
  const normalized = Math.max(1, Math.floor(value));
  if (!Number.isSafeInteger(normalized)) {
    throw new RangeError(`Invalid SQL integer limit: ${value}`);
  }
  return sql.raw(String(normalized));
}

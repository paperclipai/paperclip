import { sql, type SQLWrapper } from "drizzle-orm";

export function inUuidArray(column: SQLWrapper, ids: readonly string[]) {
  return sql<boolean>`${column} = any(${sql.param(ids)}::uuid[])`;
}

export function textAsUuid(column: SQLWrapper) {
  return sql<string | null>`case when octet_length(${column}) = 36 and ((${column}) collate "C") like '________-____-____-____-____________' and translate(${column}, '0123456789abcdef', '') = '----' then ${column}::uuid else null end`;
}

export function sqlPositiveIntLiteral(value: number) {
  const normalized = Math.max(1, Math.floor(value));
  if (!Number.isSafeInteger(normalized)) {
    throw new RangeError(`Invalid SQL integer limit: ${value}`);
  }
  return sql.raw(String(normalized));
}

import { sql, type SQLWrapper } from "drizzle-orm";

const LOWERCASE_UUID_SQL_REGEX = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

export function inUuidArray(column: SQLWrapper, ids: readonly string[]) {
  return sql<boolean>`${column} = any(${sql.param(ids)}::uuid[])`;
}

export function textAsUuid(column: SQLWrapper) {
  return sql<string | null>`case when ${column} ~ ${LOWERCASE_UUID_SQL_REGEX} then ${column}::uuid else null end`;
}

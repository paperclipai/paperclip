import { sql, type SQLWrapper } from "drizzle-orm";

export function inUuidArray(column: SQLWrapper, ids: readonly string[]) {
  return sql<boolean>`${column} = any(${sql.param(ids)}::uuid[])`;
}

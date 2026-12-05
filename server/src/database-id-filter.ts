import { sql, type SQLWrapper } from "drizzle-orm";

/** Bind the whole ID set once, so the SQL text is stable as a history grows. */
export function inUuidArray(column: SQLWrapper, ids: readonly string[]) {
  return sql<boolean>`${column} = any(${sql.param(ids)}::uuid[])`;
}

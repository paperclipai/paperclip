import { sql, type SQL } from "drizzle-orm";

const CANONICAL_EXECUTION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isCanonicalExecutionUuid(value: string): boolean {
  return CANONICAL_EXECUTION_UUID_RE.test(value);
}

export function canonicalExecutionUuid(text: SQL): SQL<string | null> {
  return sql<string | null>`case when ${text} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    then (${text})::uuid end`;
}

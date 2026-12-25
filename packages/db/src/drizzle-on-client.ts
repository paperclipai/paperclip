import type { Logger } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type postgres from "postgres";

/**
 * Builds a Drizzle handle on an existing postgres.js client, such as a
 * connection reserved with `sql.reserve()`.
 *
 * Callers outside this package use this instead of importing
 * `drizzle-orm/postgres-js` themselves. This package pins `drizzle-orm`
 * together with `postgres`, so the driver binding always resolves its
 * `postgres` peer. A consumer whose own `drizzle-orm` copy is hoisted
 * without `postgres` beside it would fail to start.
 */
export function drizzleOnPostgresClient<TSchema extends Record<string, unknown> = Record<string, never>>(
  client: postgres.Sql<any>,
  options: { schema?: TSchema; logger?: Logger } = {},
): PostgresJsDatabase<TSchema> {
  const { schema, logger } = options;
  return schema ? drizzle(client, { schema, logger }) : (drizzle(client, { logger }) as PostgresJsDatabase<TSchema>);
}

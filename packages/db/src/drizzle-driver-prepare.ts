import { PostgresJsPreparedQuery } from "drizzle-orm/postgres-js/session";

type UnsafeClient = { unsafe(query: unknown, params?: unknown, options?: unknown): unknown };

/**
 * Keeps Drizzle's postgres.js queries free of a per-query `prepare` option.
 *
 * Since drizzle-orm 0.45.3, every query a `PostgresJsPreparedQuery` runs calls
 * `client.unsafe(text, params, { prepare: name !== undefined })`. To the
 * driver, and to `installPreparedQueries`, that object is an explicit
 * per-query choice. It would turn every unnamed ORM query into an opt-out
 * under `DATABASE_PREPARED_STATEMENTS=true`, and every named `.prepare(name)`
 * query into a named server-side statement while the setting is unset.
 *
 * `DATABASE_PREPARED_STATEMENTS` is the only preparation policy for ORM queries
 * (see doc/DATABASE.md). So the query sees a view of
 * its client that sends `unsafe(text, params)`, the call drizzle-orm 0.45.2
 * made. The view looks up `unsafe` on the real client at call time, so the
 * wrappers that `installPreparedQueries` and tests put there still apply.
 * Callers that pass their own options to the postgres.js client directly are
 * not affected.
 */
const realClient = Symbol("paperclip.drizzlePostgresJsClient");
const installed = Symbol.for("paperclip.drizzlePostgresJsClientView");
const views = new WeakMap<UnsafeClient, UnsafeClient>();

function clientView(client: UnsafeClient): UnsafeClient {
  if ((typeof client !== "object" || client === null) && typeof client !== "function") return client;
  let view = views.get(client);
  if (!view) {
    view = { unsafe: (query: unknown, params?: unknown) => client.unsafe(query, params) };
    views.set(client, view);
  }
  return view;
}

const prototype = PostgresJsPreparedQuery.prototype as unknown as Record<PropertyKey, unknown>;
if (!Object.prototype.hasOwnProperty.call(prototype, installed)) {
  Object.defineProperty(prototype, installed, { value: true });
  Object.defineProperty(prototype, "client", {
    configurable: true,
    get(this: Record<PropertyKey, unknown>) {
      return clientView(this[realClient] as UnsafeClient);
    },
    set(this: Record<PropertyKey, unknown>, value: unknown) {
      Object.defineProperty(this, realClient, { value, writable: true, configurable: true });
    },
  });
}

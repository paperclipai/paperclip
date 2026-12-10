import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import { performance } from "node:perf_hooks";

type Scope = { token?: object; operation: string };
type State = "queued" | "connecting" | "executing" | "resolved" | "rejected";
type Statement = "select" | "insert" | "update" | "delete" | "begin" | "commit" | "rollback" | "savepoint" | "other";
type Event = { query: object & { strings?: unknown[]; streaming?: boolean; cursorFn?: unknown; forEachFn?: unknown }; state: State; pool?: object };
type Entry = {
  sequence: number;
  scope?: Scope;
  statement: Statement;
  startedMs: number;
  state: State;
  poolWaitMs: number;
  connectionSetupMs: number;
  roundTripMs: number;
  dispatches: number;
  pool?: number;
};
type Pending = { entry: Entry; changedAt: number };
const lifecycle = channel("paperclip.postgres.query.v1");
const scope = new AsyncLocalStorage<Scope>();
let captures = 0;
let retainOperationScopes = false;

export function configureDatabaseQueryScopeTracking(enabled: boolean): void {
  retainOperationScopes = enabled;
}

export function databaseQueryScopeTrackingEnabled(): boolean {
  return retainOperationScopes || captures > 0;
}

export function withDatabaseQueryScope<T>(value: Scope, action: () => T): T {
  return scope.run(value, action);
}

export function databaseQueryDiagnosticsActive(): boolean {
  return captures > 0;
}

function statement(query: Event["query"]): Statement {
  const text = query.strings?.[0];
  if (typeof text !== "string") return "other";
  return (text.slice(0, 32).match(/^\s*(select|insert|update|delete|begin|commit|rollback|savepoint)\b/i)?.[1]?.toLowerCase() as Statement | undefined) ?? "other";
}

export function captureDatabaseQueryTimings(startedAt: number, now = () => performance.now(), priorityToken?: object) {
  const entries: Pending[] = [];
  const queries = new WeakMap<object, Pending>();
  const pools = new WeakMap<object, number>();
  let poolCount = 0;
  let droppedQueries = 0, otherQueries = 0, closed = false;
  let stoppedAt: number | undefined;
  function accrue(pending: Pending, at: number, result = pending.entry) {
    const elapsed = Math.max(0, at - pending.changedAt);
    if (pending.entry.state === "queued") result.poolWaitMs += elapsed;
    if (pending.entry.state === "connecting") result.connectionSetupMs += elapsed;
    if (pending.entry.state === "executing") result.roundTripMs += elapsed;
    return result;
  }
  const observe = (value: unknown) => {
    try {
      const { query, state, pool } = value as Event;
      if (closed || !query || typeof query !== "object") return;
      if (!["queued", "connecting", "executing", "resolved", "rejected"].includes(state)) return;
      let pending = queries.get(query);
      const at = now();
      if (!pending) {
        if (state !== "queued") return;
        if (query.streaming || query.cursorFn || query.forEachFn) return;
        const current = scope.getStore();
        const other = priorityToken !== undefined && current?.token !== priorityToken;
        if (entries.length >= 128 || (other && otherQueries >= 64)) { droppedQueries++; return; }
        if (other) otherQueries++;
        pending = { entry: {
          sequence: entries.length + 1, scope: current && { ...current }, statement: statement(query),
          startedMs: Math.max(0, at - startedAt), state, poolWaitMs: 0,
          connectionSetupMs: 0, roundTripMs: 0, dispatches: 0,
        }, changedAt: at };
        queries.set(query, pending);
        entries.push(pending);
      } else {
        if (pending.entry.state === "resolved" || pending.entry.state === "rejected") return;
        accrue(pending, at);
        pending.changedAt = at;
        pending.entry.state = state;
        if (state === "executing") pending.entry.dispatches++;
      }
      if (pool && typeof pool === "object") {
        if (!pools.has(pool)) pools.set(pool, ++poolCount);
        pending.entry.pool = pools.get(pool);
      }
    } catch {
    }
  };
  lifecycle.subscribe(observe);
  captures++;
  return {
    snapshot() {
      const at = stoppedAt ?? now();
      return {
        droppedQueries,
        queries: entries.map(pending => {
          const entry = accrue(pending, at, { ...pending.entry });
          return { ...entry, totalMs: entry.poolWaitMs + entry.connectionSetupMs + entry.roundTripMs };
        }),
      };
    },
    stop() {
      if (closed) return;
      stoppedAt = now();
      closed = true;
      lifecycle.unsubscribe(observe);
      captures--;
    },
  };
}

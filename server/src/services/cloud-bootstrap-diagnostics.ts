import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { RequestHandler, Response } from "express";
import { captureDatabaseQueryTimings, configureDatabaseQueryScopeTracking, withDatabaseQueryScope } from "@paperclipai/db/query-diagnostics";
import { logger } from "../middleware/logger.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";

const PHASES = [
  "identity.transaction_open", "identity.read", "identity.write", "identity.read_back",
  "identity.transaction_settle", "owner.authentication", "owner.memberships_read",
  "owner.stale_admin_purge", "owner.user_upsert", "owner.company_setup",
  "owner.company_insert", "owner.company_name_repair", "owner.company_defaults_repair",
  "owner.membership_transaction", "owner.permission_grants", "owner.sync_wait",
  "owner.settings_read", "health.database_probe", "health.details",
] as const;
type Phase = typeof PHASES[number];
type Outcome = "ready" | "not_ready" | "failed";
type PhaseStats = {
  calls: number; running: number; failures: number;
  firstStartedMs: number; totalMs: number; maxMs: number;
};
type ProcessSnapshot = ReturnType<typeof processSnapshot>;
type Trace = {
  id: string;
  phases: Map<Phase, PhaseStats>;
  initialProcess: ProcessSnapshot;
  disconnected: boolean;
  outcome: Outcome;
  done: boolean;
  cleanup: () => void;
  database: ReturnType<typeof captureDatabaseQueryTimings>;
};
type Context = { response: Response; started: number; trace?: Trace };
const context = new AsyncLocalStorage<Context>();
const MAX_ACTIVE_TRACES = 8;
let activeTraces = 0;
const BACKGROUND_OPERATIONS = new Set<string>(Object.values(DELIVERY_QUEUES).map(queue => `delivery.${queue}`));

export function initializeCloudBootstrapDiagnostics(env: NodeJS.ProcessEnv = process.env): void {
  configureDatabaseQueryScopeTracking(env.PAPERCLIP_CLOUD_BOOTSTRAP_DIAGNOSTICS === "1");
}

export function createCloudBootstrapIdentityQueryScope() {
  const scope = context.getStore();
  const value = { token: scope, operation: "identity.transaction_open" };
  return {
    run<T>(action: () => T): T {
      return scope?.trace && !scope.trace.done ? withDatabaseQueryScope(value, action) : action();
    },
    settling() { value.operation = "identity.transaction_settle"; },
  };
}

function databaseSnapshot(scope: Context, trace: Trace) {
  const snapshot = trace.database.snapshot();
  return { droppedQueries: snapshot.droppedQueries, queries: snapshot.queries.map(query => {
    const operation = query.scope?.operation;
    const own = query.scope?.token === scope;
    const background = operation !== undefined && BACKGROUND_OPERATIONS.has(operation);
    return {
      sequence: query.sequence, statement: query.statement, pool: query.pool,
      source: own ? "bootstrap" : background ? "background" : query.scope?.token ? "other_bootstrap" : operation === "http.request" ? "other_http" : "unattributed",
      ...(own && PHASES.includes(operation as Phase) ? { phase: operation } : {}),
      ...(background ? { worker: operation } : {}),
      state: query.state, dispatches: query.dispatches,
      startedMs: rounded(query.startedMs), totalMs: rounded(query.totalMs),
      poolWaitMs: rounded(query.poolWaitMs), connectionSetupMs: rounded(query.connectionSetupMs),
      roundTripMs: rounded(query.roundTripMs),
    };
  }) };
}

function processSnapshot() {
  try {
    return {
      resources: process.resourceUsage(),
      loop: performance.eventLoopUtilization(),
      rssBytes: process.memoryUsage.rss(),
    };
  } catch {
    return undefined;
  }
}

function rounded(value: number) {
  return Math.round(Math.max(0, value) * 1000) / 1000;
}

function emit(scope: Context, state: "started" | "client_disconnected" | "completed") {
  const trace = scope.trace;
  if (!trace) return;
  try {
    const initial = trace.initialProcess;
    const current = processSnapshot();
    const database = databaseSnapshot(scope, trace);
    logger.info({
      event: "cloud.bootstrap.diagnostics.v1",
      diagnosticId: trace.id,
      state,
      ...(state === "completed" ? { outcome: trace.outcome } : {}),
      elapsedMs: rounded(performance.now() - scope.started),
      clientDisconnected: trace.disconnected,
      phases: [...trace.phases].map(([name, stats]) => ({ name, ...stats })),
      database: { capturedQueries: database.queries.length, droppedQueries: database.droppedQueries },
      ...(initial && current ? {
        processWindow: {
          cpuUserMs: rounded((current.resources.userCPUTime - initial.resources.userCPUTime) / 1000),
          cpuSystemMs: rounded((current.resources.systemCPUTime - initial.resources.systemCPUTime) / 1000),
          majorPageFaults: Math.max(0, current.resources.majorPageFault - initial.resources.majorPageFault),
          minorPageFaults: Math.max(0, current.resources.minorPageFault - initial.resources.minorPageFault),
          eventLoopActiveMs: rounded(current.loop.active - initial.loop.active),
          eventLoopIdleMs: rounded(current.loop.idle - initial.loop.idle),
          rssBytes: current.rssBytes,
        },
      } : {}),
    }, "Cloud signed bootstrap diagnostics");
    if (state !== "started") for (let offset = 0; offset < database.queries.length; offset += 16) {
      logger.info({ event: "cloud.bootstrap.database.v1", diagnosticId: trace.id, state,
        page: offset / 16, pages: Math.ceil(database.queries.length / 16),
        queries: database.queries.slice(offset, offset + 16),
      }, "Cloud signed bootstrap database timings");
    }
  } catch {
  }
}

export function withCloudBootstrapDiagnostics<T>(response: Response, action: () => T): T {
  if (process.env.PAPERCLIP_CLOUD_BOOTSTRAP_DIAGNOSTICS !== "1") return action();
  const scope: Context = { response, started: performance.now() };
  return withDatabaseQueryScope({ token: scope, operation: "bootstrap" }, () => context.run(scope, action));
}

export function activateCloudBootstrapDiagnostics() {
  const scope = context.getStore();
  if (!scope || scope.trace || activeTraces >= MAX_ACTIVE_TRACES) return;
  try {
    const trace: Trace = {
      id: randomUUID(), phases: new Map(), initialProcess: processSnapshot(),
      disconnected: false, outcome: "not_ready", done: false, cleanup: () => {},
      database: captureDatabaseQueryTimings(scope.started, undefined, scope),
    };
    const onClose = () => {
      if (scope.response.writableFinished || trace.done || trace.disconnected) return;
      trace.disconnected = true;
      emit(scope, "client_disconnected");
    };
    const onFinish = () => finishCloudBootstrapDiagnostics(
      scope.response.statusCode >= 400 ? "failed" : trace.outcome, scope,
    );
    trace.cleanup = () => {
      trace.database.stop();
      scope.response.off("close", onClose);
      scope.response.off("finish", onFinish);
    };
    scope.trace = trace;
    activeTraces++;
    scope.response.once("close", onClose);
    scope.response.once("finish", onFinish);
    emit(scope, "started");
  } catch {
    finishCloudBootstrapDiagnostics("failed", scope);
  }
}

export function beginCloudBootstrapPhase(name: Phase): (failed?: boolean) => void {
  const scope = context.getStore();
  const trace = scope?.trace;
  if (!scope || !trace || trace.done || !PHASES.includes(name)) return () => {};
  const started = performance.now();
  let stats = trace.phases.get(name);
  if (!stats) {
    stats = { calls: 0, running: 0, failures: 0, firstStartedMs: rounded(started - scope.started), totalMs: 0, maxMs: 0 };
    trace.phases.set(name, stats);
  }
  stats.calls++;
  stats.running++;
  let ended = false;
  return (failed = false) => {
    if (ended || trace.done) return;
    ended = true;
    const elapsed = rounded(performance.now() - started);
    stats.running--;
    stats.failures += Number(failed);
    stats.totalMs = rounded(stats.totalMs + elapsed);
    stats.maxMs = Math.max(stats.maxMs, elapsed);
  };
}

export async function measureCloudBootstrapPhase<T>(name: Phase, action: () => PromiseLike<T>): Promise<T> {
  const end = beginCloudBootstrapPhase(name);
  try {
    const scope = context.getStore();
    const result = await (scope?.trace && !scope.trace.done
      ? withDatabaseQueryScope({ token: scope, operation: name }, async () => await action()) : action());
    end();
    return result;
  } catch (error) {
    end(true);
    throw error;
  }
}

export function markCloudBootstrapReady(ready: boolean) {
  const trace = context.getStore()?.trace;
  if (trace && !trace.done) trace.outcome = ready ? "ready" : "not_ready";
}

export function finishCloudBootstrapDiagnostics(outcome?: Outcome, scope = context.getStore()) {
  const trace = scope?.trace;
  if (!scope || !trace || trace.done) return;
  trace.done = true;
  if (outcome) trace.outcome = outcome;
  try {
    emit(scope, "completed");
  } finally {
    trace.cleanup();
    activeTraces--;
  }
}

export function observeCloudBootstrapHealth(handler: RequestHandler): RequestHandler {
  return async (req, res, next) => {
    try {
      await handler(req, res, next);
    } catch (error) {
      finishCloudBootstrapDiagnostics("failed");
      throw error;
    } finally {
      finishCloudBootstrapDiagnostics(res.statusCode >= 400 ? "failed" : undefined);
    }
  };
}

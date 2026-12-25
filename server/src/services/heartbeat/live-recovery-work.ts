import { pendingFailedNativeRetryCancellationCondition } from "../native-runtime/native-cancellation-request.js";
import { legacyWorkspaceRecoveryNotMigrated } from "../legacy-workspace-recovery-migration.js";
import { settledNativeProcessCandidates } from "../native-local-process-stop.js";
import { and, asc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { agents, environmentLeases, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES, type DeliveryQueue } from "../delivery-work-notifications.js";
import type { LiveResourceRecoveryScope, LiveRunRecoveryScope } from "../live-run-recovery-notifications.js";
import { registerScopedDeadlineWork } from "../scoped-deadline-work.js";
import { LEASE_RELEASE_DEFERRAL_KEY, leaseReleaseRetryDueAt, readLeaseReleaseDeferral } from "../environment-lease-release-deferral.js";
import { preparedStatements } from "../prepared-statements.js";

type SettledApiStopShape = `${0 | 1}:${0 | 1}:${0 | 1}`;
type RunScopeShape = `${0 | 1}:${0 | 1}:${0 | 1}`;
type LeaseCandidateShape = `${"orphanLease" | "shutdown"}:${0 | 1}:${0 | 1}:${0 | 1}:${0 | 1}`;

function supportsPreparedStatements(db: Pick<Db, "select">): db is Db {
  return typeof (db as { transaction?: unknown }).transaction === "function" && "_" in db;
}

const leaseRecoveryCandidateStatements = preparedStatements((db: Db, shape: LeaseCandidateShape) => {
  const [kind, hasCompany, hasLease, hasRun, hasAfter] = shape.split(":");
  return db
    .select({
      id: environmentLeases.id,
      companyId: environmentLeases.companyId,
      runId: environmentLeases.heartbeatRunId,
      updatedAt: environmentLeases.updatedAt,
      releaseDeferral: kind === "orphanLease"
        ? sql<unknown>`${environmentLeases.metadata}->${LEASE_RELEASE_DEFERRAL_KEY}`
        : sql<unknown>`null`,
      shutdownDeadlineAt: kind === "shutdown"
        ? sql<string | null>`${environmentLeases.metadata}->'legacyShutdownWorkspaceSettlement'->>'deadlineAt'`
        : sql<string | null>`null`,
    })
    .from(environmentLeases)
    .leftJoin(
      heartbeatRuns,
      and(
        eq(heartbeatRuns.id, environmentLeases.heartbeatRunId),
        eq(heartbeatRuns.companyId, environmentLeases.companyId),
      ),
    )
    .where(
      and(
        hasCompany === "1" ? eq(environmentLeases.companyId, sql.placeholder("companyId")) : undefined,
        hasLease === "1" ? eq(environmentLeases.id, sql.placeholder("leaseId")) : undefined,
        hasRun === "1" ? eq(environmentLeases.heartbeatRunId, sql.placeholder("runId")) : undefined,
        hasAfter === "1" ? gt(environmentLeases.id, sql.placeholder("after")) : undefined,
        kind === "orphanLease"
          ? and(
              sql`${environmentLeases.status} = 'active'`,
              sql`(${environmentLeases.heartbeatRunId} is null or ${heartbeatRuns.status} in ('succeeded', 'failed', 'cancelled', 'timed_out', 'interrupted'))`,
            )
          : sql`${environmentLeases.metadata}->'legacyShutdownWorkspaceSettlement'->>'schema' = 'paperclip.legacy-shutdown-workspace-settlement.v1'
              and ${environmentLeases.metadata}->'legacyShutdownWorkspaceSettlement'->>'state' = 'pending'`,
      ),
    )
    .orderBy(asc(environmentLeases.id))
    .limit(100)
    .prepare(`live_recovery_lease_candidates_${shape.replaceAll(":", "_")}`);
});

function readLeaseRecoveryCandidates(
  db: Pick<Db, "select">,
  kind: "orphanLease" | "shutdown",
  scope: Scope | undefined,
  cursor: string | undefined,
) {
  if (supportsPreparedStatements(db)) {
    const shape: LeaseCandidateShape = `${kind}:${scope ? 1 : 0}:${scope?.leaseId ? 1 : 0}:${scope?.runId ? 1 : 0}:${cursor ? 1 : 0}`;
    const params: Record<string, string> = {};
    if (scope) {
      params.companyId = scope.companyId;
      if (scope.leaseId) params.leaseId = scope.leaseId;
      if (scope.runId) params.runId = scope.runId;
    }
    if (cursor) params.after = cursor;
    return leaseRecoveryCandidateStatements(db, shape).execute(params);
  }
  return db
    .select({
      id: environmentLeases.id,
      companyId: environmentLeases.companyId,
      runId: environmentLeases.heartbeatRunId,
      updatedAt: environmentLeases.updatedAt,
      releaseDeferral: kind === "orphanLease"
        ? sql<unknown>`${environmentLeases.metadata}->${LEASE_RELEASE_DEFERRAL_KEY}`
        : sql<unknown>`null`,
      shutdownDeadlineAt: kind === "shutdown"
        ? sql<string | null>`${environmentLeases.metadata}->'legacyShutdownWorkspaceSettlement'->>'deadlineAt'`
        : sql<string | null>`null`,
    })
    .from(environmentLeases)
    .leftJoin(
      heartbeatRuns,
      and(
        eq(heartbeatRuns.id, environmentLeases.heartbeatRunId),
        eq(heartbeatRuns.companyId, environmentLeases.companyId),
      ),
    )
    .where(
      and(
        scope ? eq(environmentLeases.companyId, scope.companyId) : undefined,
        scope?.leaseId ? eq(environmentLeases.id, scope.leaseId) : undefined,
        scope?.runId ? eq(environmentLeases.heartbeatRunId, scope.runId) : undefined,
        cursor ? gt(environmentLeases.id, cursor) : undefined,
        kind === "orphanLease"
          ? and(
              sql`${environmentLeases.status} = 'active'`,
              or(isNull(environmentLeases.heartbeatRunId), inArray(heartbeatRuns.status, TERMINAL)),
            )
          : sql`${environmentLeases.metadata}->'legacyShutdownWorkspaceSettlement'->>'schema' = 'paperclip.legacy-shutdown-workspace-settlement.v1'
              and ${environmentLeases.metadata}->'legacyShutdownWorkspaceSettlement'->>'state' = 'pending'`,
      ),
    )
    .orderBy(asc(environmentLeases.id))
    .limit(100);
}

const settledApiStopStatements = preparedStatements((db: Db, shape: SettledApiStopShape) => {
  const [hasCompany, hasRun, hasAfter] = shape.split(":").map(flag => flag === "1");
  return db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId })
    .from(heartbeatRuns)
    .where(and(
      hasCompany ? eq(heartbeatRuns.companyId, sql.placeholder("companyId")) : undefined,
      hasRun ? eq(heartbeatRuns.id, sql.placeholder("runId")) : undefined,
      hasAfter ? gt(heartbeatRuns.id, sql.placeholder("after")) : undefined,
      sql`${heartbeatRuns.status} = 'cancelled'`,
      sql`${heartbeatRuns.driverKind} = 'cursor_cloud_api'`,
      sql`(${heartbeatRuns.resultJson}->'executionCancellation'->>'state') = 'requested'`,
      sql`${heartbeatRuns.runtimeMode} = 'native'`,
      isNotNull(heartbeatRuns.finishedAt),
      sql`${heartbeatRuns.runnerProfileJson}->>'backend' = 'cursor_cloud_api'`,
    ))
    .orderBy(asc(heartbeatRuns.id))
    .limit(100)
    .prepare(`live_recovery_settled_api_stops_${shape.replaceAll(":", "_")}`);
});

function readSettledApiStopCandidates(db: Pick<Db, "select">, scope: Scope | undefined, cursor: string | undefined) {
  if (supportsPreparedStatements(db)) {
    const shape: SettledApiStopShape = `${scope ? 1 : 0}:${scope?.runId ? 1 : 0}:${cursor ? 1 : 0}`;
    const params: Record<string, string> = {};
    if (scope) {
      params.companyId = scope.companyId;
      if (scope.runId) params.runId = scope.runId;
    }
    if (cursor) params.after = cursor;
    return settledApiStopStatements(db, shape).execute(params);
  }
  return db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId })
    .from(heartbeatRuns)
    .where(and(
      scope ? eq(heartbeatRuns.companyId, scope.companyId) : undefined,
      scope?.runId ? eq(heartbeatRuns.id, scope.runId) : undefined,
      cursor ? gt(heartbeatRuns.id, cursor) : undefined,
      sql`${heartbeatRuns.status} = 'cancelled'`,
      sql`${heartbeatRuns.driverKind} = 'cursor_cloud_api'`,
      sql`(${heartbeatRuns.resultJson}->'executionCancellation'->>'state') = 'requested'`,
      sql`${heartbeatRuns.runtimeMode} = 'native'`,
      isNotNull(heartbeatRuns.finishedAt),
      sql`${heartbeatRuns.runnerProfileJson}->>'backend' = 'cursor_cloud_api'`,
    ))
    .orderBy(asc(heartbeatRuns.id))
    .limit(100);
}

const nativeRecoveryCandidateStatements = preparedStatements((db: Db, shape: RunScopeShape) => {
  const [hasCompany, hasRun, hasAfter] = shape.split(":").map(flag => flag === "1");
  return db.select({
    id: nativeRunFinalizations.runId,
    companyId: nativeRunFinalizations.companyId,
    nextAttemptAt: nativeRunFinalizations.nextAttemptAt,
    leaseExpiresAt: nativeRunFinalizations.leaseExpiresAt,
  })
    .from(nativeRunFinalizations)
    .innerJoin(heartbeatRuns, and(
      eq(heartbeatRuns.id, nativeRunFinalizations.runId),
      eq(heartbeatRuns.companyId, nativeRunFinalizations.companyId),
    ))
    .where(and(
      hasCompany ? eq(nativeRunFinalizations.companyId, sql.placeholder("companyId")) : undefined,
      hasRun ? eq(nativeRunFinalizations.runId, sql.placeholder("runId")) : undefined,
      hasAfter ? gt(nativeRunFinalizations.runId, sql.placeholder("after")) : undefined,
      sql`${nativeRunFinalizations.phase} = 'retryable_failure'`,
      isNull(nativeRunFinalizations.resultId),
      sql`${heartbeatRuns.runtimeMode} = 'native'`,
      sql`${heartbeatRuns.status} in ('running', 'failed')`,
      legacyWorkspaceRecoveryNotMigrated(),
      sql`${heartbeatRuns.contextSnapshot}->'nativeQuestionCancellation' is null`,
    ))
    .orderBy(asc(nativeRunFinalizations.runId))
    .limit(100)
    .prepare(`live_recovery_native_candidates_${shape.replaceAll(":", "_")}`);
});

function readNativeRecoveryCandidates(db: Pick<Db, "select">, scope: Scope | undefined, cursor: string | undefined) {
  if (supportsPreparedStatements(db)) {
    const shape: RunScopeShape = `${scope ? 1 : 0}:${scope?.runId ? 1 : 0}:${cursor ? 1 : 0}`;
    const params: Record<string, string> = {};
    if (scope) {
      params.companyId = scope.companyId;
      if (scope.runId) params.runId = scope.runId;
    }
    if (cursor) params.after = cursor;
    return nativeRecoveryCandidateStatements(db, shape).execute(params);
  }
  return db.select({
    id: nativeRunFinalizations.runId,
    companyId: nativeRunFinalizations.companyId,
    nextAttemptAt: nativeRunFinalizations.nextAttemptAt,
    leaseExpiresAt: nativeRunFinalizations.leaseExpiresAt,
  })
    .from(nativeRunFinalizations)
    .innerJoin(heartbeatRuns, and(
      eq(heartbeatRuns.id, nativeRunFinalizations.runId),
      eq(heartbeatRuns.companyId, nativeRunFinalizations.companyId),
    ))
    .where(and(
      scope ? eq(nativeRunFinalizations.companyId, scope.companyId) : undefined,
      scope?.runId ? eq(nativeRunFinalizations.runId, scope.runId) : undefined,
      cursor ? gt(nativeRunFinalizations.runId, cursor) : undefined,
      sql`${nativeRunFinalizations.phase} = 'retryable_failure'`,
      isNull(nativeRunFinalizations.resultId),
      sql`${heartbeatRuns.runtimeMode} = 'native'`,
      sql`${heartbeatRuns.status} in ('running', 'failed')`,
      legacyWorkspaceRecoveryNotMigrated(),
      sql`${heartbeatRuns.contextSnapshot}->'nativeQuestionCancellation' is null`,
    ))
    .orderBy(asc(nativeRunFinalizations.runId))
    .limit(100);
}

const questionCancellationCandidateStatements = preparedStatements((db: Db, shape: RunScopeShape) => {
  const [hasCompany, hasRun, hasAfter] = shape.split(":").map(flag => flag === "1");
  return db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId })
    .from(heartbeatRuns)
    .where(and(
      hasCompany ? eq(heartbeatRuns.companyId, sql.placeholder("companyId")) : undefined,
      hasRun ? eq(heartbeatRuns.id, sql.placeholder("runId")) : undefined,
      hasAfter ? gt(heartbeatRuns.id, sql.placeholder("after")) : undefined,
      sql`${heartbeatRuns.contextSnapshot}->'nativeQuestionCancellation' is not null`,
      sql`${heartbeatRuns.status} in ('queued', 'running', 'scheduled_retry', 'failed')`,
      or(
        sql`${heartbeatRuns.status} in ('queued', 'running', 'scheduled_retry')`,
        pendingFailedNativeRetryCancellationCondition(),
      ),
    ))
    .orderBy(asc(heartbeatRuns.id))
    .limit(100)
    .prepare(`live_recovery_question_candidates_${shape.replaceAll(":", "_")}`);
});

function readQuestionCancellationCandidates(db: Pick<Db, "select">, scope: Scope | undefined, cursor: string | undefined) {
  if (supportsPreparedStatements(db)) {
    const shape: RunScopeShape = `${scope ? 1 : 0}:${scope?.runId ? 1 : 0}:${cursor ? 1 : 0}`;
    const params: Record<string, string> = {};
    if (scope) {
      params.companyId = scope.companyId;
      if (scope.runId) params.runId = scope.runId;
    }
    if (cursor) params.after = cursor;
    return questionCancellationCandidateStatements(db, shape).execute(params);
  }
  return db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId })
    .from(heartbeatRuns)
    .where(and(
      scope ? eq(heartbeatRuns.companyId, scope.companyId) : undefined,
      scope?.runId ? eq(heartbeatRuns.id, scope.runId) : undefined,
      cursor ? gt(heartbeatRuns.id, cursor) : undefined,
      sql`${heartbeatRuns.contextSnapshot}->'nativeQuestionCancellation' is not null`,
      sql`${heartbeatRuns.status} in ('queued', 'running', 'scheduled_retry', 'failed')`,
      or(
        sql`${heartbeatRuns.status} in ('queued', 'running', 'scheduled_retry')`,
        pendingFailedNativeRetryCancellationCondition(),
      ),
    ))
    .orderBy(asc(heartbeatRuns.id))
    .limit(100);
}

const activeRecoveryCandidateStatements = preparedStatements((db: Db, shape: RunScopeShape) => {
  const [hasCompany, hasRun, hasAfter] = shape.split(":").map(flag => flag === "1");
  return db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId })
    .from(heartbeatRuns)
    .where(and(
      hasCompany ? eq(heartbeatRuns.companyId, sql.placeholder("companyId")) : undefined,
      hasRun ? eq(heartbeatRuns.id, sql.placeholder("runId")) : undefined,
      hasAfter ? gt(heartbeatRuns.id, sql.placeholder("after")) : undefined,
      sql`${heartbeatRuns.status} = 'running'`,
      sql`${heartbeatRuns.contextSnapshot}->'nativeQuestionCancellation' is null`,
    ))
    .orderBy(asc(heartbeatRuns.id))
    .limit(100)
    .prepare(`live_recovery_active_candidates_${shape.replaceAll(":", "_")}`);
});

function readActiveRecoveryCandidates(db: Pick<Db, "select">, scope: Scope | undefined, cursor: string | undefined) {
  if (supportsPreparedStatements(db)) {
    const shape: RunScopeShape = `${scope ? 1 : 0}:${scope?.runId ? 1 : 0}:${cursor ? 1 : 0}`;
    const params: Record<string, string> = {};
    if (scope) {
      params.companyId = scope.companyId;
      if (scope.runId) params.runId = scope.runId;
    }
    if (cursor) params.after = cursor;
    return activeRecoveryCandidateStatements(db, shape).execute(params);
  }
  return db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId })
    .from(heartbeatRuns)
    .where(and(
      scope ? eq(heartbeatRuns.companyId, scope.companyId) : undefined,
      scope?.runId ? eq(heartbeatRuns.id, scope.runId) : undefined,
      cursor ? gt(heartbeatRuns.id, cursor) : undefined,
      sql`${heartbeatRuns.status} = 'running'`,
      sql`${heartbeatRuns.contextSnapshot}->'nativeQuestionCancellation' is null`,
    ))
    .orderBy(asc(heartbeatRuns.id))
    .limit(100);
}

function leaseDueAt(metadata: Record<string, unknown> | null) {
  const deferral = readLeaseReleaseDeferral(metadata);
  return deferral ? leaseReleaseRetryDueAt(deferral) : 0;
}

const TERMINAL = ["succeeded", "failed", "cancelled", "timed_out", "interrupted"];
const SETTLED_PENDING_BASE_DELAY_MS = 30_000;
const SETTLED_PENDING_MAX_DELAY_MS = 15 * 60_000;
type Scope = LiveRunRecoveryScope & LiveResourceRecoveryScope;
type Entry = { id: string; companyId: string; runId?: string | null; dueAt: number };
type CheckScope = { companyId: string; runId?: string; leaseId?: string; agentId?: string;
  onDeferredDeadline(at: number): void; onError(error: unknown): void };
type RunKind = "native" | "question" | "active" | "settled";

export function registerLiveRecoveryWork(db: Db, coordinator: ReturnType<typeof createDeliveryWorkCoordinator>, owner: {
  native(scope: CheckScope): Promise<unknown>;
  question(scope: CheckScope): Promise<unknown>;
  active(scope: CheckScope): Promise<unknown>;
  settled(scope: CheckScope): Promise<unknown>;
  orphanLease(scope: CheckScope): Promise<unknown>;
  shutdown(scope: CheckScope): Promise<unknown>;
  agent(scope: CheckScope): Promise<unknown>;
  enabled(): Promise<boolean>;
}, canRun: () => boolean) {
  function register(queue: DeliveryQueue, kind: RunKind | "orphanLease" | "shutdown" | "agent") {
    const cursors = new Map<string, string>();
    const settledOutcomes = new Map<string, { companyId: string; parked: boolean; attempts: number; notBefore: number }>();
    const settledScans = new Map<string, Set<string>>();
    let enabled = false;
    async function load(scope?: Scope) {
        const key = scope ? JSON.stringify({ companyId: scope.companyId, runId: scope.runId,
          leaseId: scope.leaseId, agentId: scope.agentId }) : "*";
        if (!enabled) { cursors.delete(key); return []; }
        const cursor = cursors.get(key);
        let rows: Entry[];
        if (kind === "agent") {
          const candidates = await db.select({ id: agents.id, companyId: agents.companyId, updatedAt: agents.updatedAt })
            .from(agents).where(and(eq(agents.status, "running"), eq(agents.lifecycleState, "ready"),
              scope ? eq(agents.companyId, scope.companyId) : undefined,
              scope?.agentId ? eq(agents.id, scope.agentId) : undefined,
              cursor ? gt(agents.id, cursor) : undefined,
            )).orderBy(asc(agents.id)).limit(100);
          rows = candidates.map(row => ({ id: row.id, companyId: row.companyId, dueAt: row.updatedAt.getTime() + 5 * 60_000 }));
        } else if (kind === "orphanLease" || kind === "shutdown") {
          const candidates = await readLeaseRecoveryCandidates(db, kind, scope, cursor);
          rows = candidates.map(row => ({ id: row.id, companyId: row.companyId, runId: row.runId,
            dueAt: kind === "orphanLease"
              // A run lease is judged by its holder proof, not by age. A run-less
              // (login/probe) lease keeps its idle backoff until its kind moves.
              ? row.runId ? Math.max(row.updatedAt.getTime(), leaseDueAt(row.releaseDeferral ? { [LEASE_RELEASE_DEFERRAL_KEY]: row.releaseDeferral } : null))
                : row.updatedAt.getTime() + 5 * 60_000
              : Date.parse(String(row.shutdownDeadlineAt)) || Date.now(),
          }));
        } else if (kind === "settled") {
          const page = await loadSettled(scope, cursor);
          if (page.complete) cursors.delete(key); else cursors.set(key, page.rows.at(-1)!.id);
          return { complete: page.complete, rows: applySettledOutcomes(key, scope, page.rows, page.complete) };
        } else if (kind === "native") {
          const candidates = await readNativeRecoveryCandidates(db, scope, cursor);
          rows = candidates.map(row => ({ id: row.id, companyId: row.companyId,
            dueAt: Math.max(Date.now(), row.nextAttemptAt?.getTime() ?? 0, row.leaseExpiresAt?.getTime() ?? 0) }));
        } else if (kind === "question") {
          const candidates = await readQuestionCancellationCandidates(db, scope, cursor);
          rows = candidates.map(row => ({ id: row.id, companyId: row.companyId, dueAt: Date.now() }));
        } else {
          const candidates = await readActiveRecoveryCandidates(db, scope, cursor);
          rows = candidates.map(row => ({ id: row.id, companyId: row.companyId, dueAt: Date.now() }));
        }
        const complete = rows.length < 100;
        if (complete) cursors.delete(key); else cursors.set(key, rows.at(-1)!.id);
        return { complete, rows };
    }
    async function loadSettled(scope: Scope | undefined, cursor: string | undefined) {
      const processes = await settledNativeProcessCandidates(db, { companyId: scope?.companyId, runId: scope?.runId,
        after: cursor, limit: 100 });
      const stops = await readSettledApiStopCandidates(db, scope, cursor);
      const merged = [...new Map([...processes, ...stops].map(row => [row.id, row])).values()]
        .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
      const complete = processes.length < 100 && stops.length < 100 && merged.length <= 100;
      return { complete, rows: merged.slice(0, 100).map(row => ({ ...row, dueAt: Date.now() })) };
    }
    function applySettledOutcomes(key: string, scope: Scope | undefined, rows: Entry[], complete: boolean) {
      if (scope?.runId) settledOutcomes.delete(scope.runId);
      const seen = settledScans.get(key) ?? new Set<string>();
      for (const row of rows) seen.add(row.id);
      if (!complete) settledScans.set(key, seen);
      else {
        settledScans.delete(key);
        if (!scope?.runId) for (const [id, outcome] of settledOutcomes)
          if ((!scope || outcome.companyId === scope.companyId) && !seen.has(id)) settledOutcomes.delete(id);
      }
      return rows.flatMap(row => {
        const outcome = settledOutcomes.get(row.id);
        if (outcome?.parked) return [];
        return [{ ...row, dueAt: Math.max(row.dueAt, outcome?.notBefore ?? 0) }];
      });
    }
    function recordSettledOutcome(entry: Entry, outcome: unknown): Entry | null | undefined {
      if (outcome === "released") { settledOutcomes.delete(entry.id); return null; }
      if (outcome === "skipped") {
        settledOutcomes.set(entry.id, { companyId: entry.companyId, parked: true, attempts: 0, notBefore: 0 });
        return null;
      }
      if (outcome !== "pending") return undefined;
      const attempts = (settledOutcomes.get(entry.id)?.attempts ?? 0) + 1;
      const notBefore = Date.now() + Math.min(SETTLED_PENDING_MAX_DELAY_MS, SETTLED_PENDING_BASE_DELAY_MS * 2 ** (attempts - 1));
      settledOutcomes.set(entry.id, { companyId: entry.companyId, parked: false, attempts, notBefore });
      return { ...entry, dueAt: notBefore };
    }
    return registerScopedDeadlineWork<Entry, Scope>(coordinator, {
      queue,
      reconstructionIntervalMs: 30_000,
      beforePass: async () => { enabled = await owner.enabled(); },
      decodeScope: hint => hint === "*" ? undefined : JSON.parse(hint),
      // `matches` below never matches a scope of another company.
      scopeKey: { entry: entry => entry.companyId, scope: scope => scope.companyId },
      matches: (entry, scope) => !scope || entry.companyId === scope.companyId && (
        kind === "agent" ? !scope.agentId || entry.id === scope.agentId
          : kind === "orphanLease" || kind === "shutdown" ? (!scope.leaseId || entry.id === scope.leaseId) && (!scope.runId || entry.runId === scope.runId)
            : !scope.runId || entry.id === scope.runId),
      load,
      check: async entry => {
        if (!enabled) return null;
        const currentScope = { companyId: entry.companyId,
          ...(kind === "agent" ? { agentId: entry.id } : kind === "orphanLease" || kind === "shutdown"
            ? { leaseId: entry.id } : { runId: entry.id }) };
        if (kind !== "settled") {
          const loaded = await load(currentScope);
          const current = (Array.isArray(loaded) ? loaded : loaded.rows).find(row => row.id === entry.id);
          if (!current) return null;
          if (current.dueAt > Date.now()) return current;
        }
        let next: number | null = null;
        const errors: unknown[] = [];
        const scope: CheckScope = { companyId: entry.companyId,
          ...(kind === "agent" ? { agentId: entry.id } : kind === "orphanLease" || kind === "shutdown"
            ? { leaseId: entry.id } : { runId: entry.id }),
          onDeferredDeadline: at => { next = next === null ? at : Math.min(next, at); },
          onError: error => { errors.push(error); },
        };
        const outcome = await owner[kind](scope);
        if (errors.length) throw new AggregateError(errors, `Recovery obligation ${entry.id} failed`);
        if (kind === "settled") {
          const settled = recordSettledOutcome(entry, outcome);
          if (settled !== undefined) return settled;
        }
        if (kind === "native") {
          const refreshed = await load(currentScope);
          const remaining = (Array.isArray(refreshed) ? refreshed : refreshed.rows).find(row => row.id === entry.id);
          if (remaining && remaining.dueAt > Date.now()) next = next === null ? remaining.dueAt : Math.min(next, remaining.dueAt);
        }
        return next === null ? null : { ...entry, dueAt: next };
      },
    }, canRun);
  }
  const workers = [register(DELIVERY_QUEUES.nativeProcessSessions, "native"),
    register(DELIVERY_QUEUES.nativeQuestionCancellations, "question"),
    register(DELIVERY_QUEUES.activeExecutionRecovery, "active"),
    register(DELIVERY_QUEUES.settledNativeProcesses, "settled"),
    register(DELIVERY_QUEUES.orphanActiveLeases, "orphanLease"),
    register(DELIVERY_QUEUES.legacyShutdownSettlement, "shutdown"),
    register(DELIVERY_QUEUES.strandedAgentStatus, "agent")];
  return { ready: Promise.all(workers.map(worker => worker.ready)),
    wake() { for (const worker of workers) worker.invalidate(); },
    async stop() { await Promise.all(workers.map(worker => worker.stop())); } };
}

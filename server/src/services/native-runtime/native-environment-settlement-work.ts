import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRuns, nativeRunFinalizations, nativeRunResults, type Db } from "@paperclipai/db";
import type { ProviderResourceDisposition } from "../environment-runtime.js";
import { pendingRunLeaseReleaseCondition, runLeaseReleaseDeadlineSql } from "../environment-lease-release-state.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import type { NativeEnvironmentSettlementScope } from "../native-environment-settlement-notifications.js";
import { registerScopedDeadlineWork } from "../scoped-deadline-work.js";
import { readNativeWorkspaceSyncReference } from "./native-workspace-sync.js";
import { hasRemoteTerminationReceipt } from "../remote-execution-termination.js";
import { hasConfirmedSandboxStopAndRetain } from "../sandbox-stop-and-retain.js";
import { settleStoppedObservedWorkspace } from "./native-observed-workspace-preservation.js";

type Run = Pick<typeof heartbeatRuns.$inferSelect, "runnerProfileJson" | "resultJson">;
export function nativeEnvironmentSettlementDisposition(run: Run, succeeded: boolean): ProviderResourceDisposition {
  const reference = readNativeWorkspaceSyncReference(run.runnerProfileJson?.nativeWorkspaceSync);
  const saved = run.runnerProfileJson?.nativeResourceDisposition;
  const disposition = reference?.resourceDisposition
    ?? (saved === "keep_running" || saved === "stop_and_retain" || saved === "destroy" ? saved : "stop_and_retain");
  return succeeded && (!run.resultJson?.workspaceExportRetry || disposition === "destroy")
    ? disposition : "stop_and_retain";
}

type Entry = { id: string; companyId: string; issueId: string; dueAt: number };
type Settlement = { runId: string; companyId: string; agentId: string; succeeded: boolean };
type CandidateRow = {
  id: string;
  companyId: string;
  agentId: string;
  issueId: string;
  phase: string;
  runnerProfileJson: Run["runnerProfileJson"];
  resultJson: Run["resultJson"];
  dueAtDestroy: string | null;
  dueAtNonDestroy: string | null;
};

export function nativeEnvironmentSettlementWork(db: Db, settle: (input: Settlement) => Promise<void>) {
  const retryFloors = new Map<string, Entry>();
  const matches = (item: Entry, scope?: NativeEnvironmentSettlementScope) => !scope || item.companyId === scope.companyId
    && (!scope.issueId || item.issueId === scope.issueId) && (!scope.runId || item.id === scope.runId);
  const profileProjection = sql<Run["runnerProfileJson"]>`case when ${heartbeatRuns.runnerProfileJson} is null then null
    else jsonb_build_object('nativeWorkspaceSync', ${heartbeatRuns.runnerProfileJson}->'nativeWorkspaceSync',
      'nativeResourceDisposition', ${heartbeatRuns.runnerProfileJson}->'nativeResourceDisposition') end`;
  const resultProjection = sql<Run["resultJson"]>`case when ${heartbeatRuns.resultJson} is null then null
    else jsonb_build_object('workspaceExportRetry', ${heartbeatRuns.resultJson}->'workspaceExportRetry') end`;

  function liveLeaseCandidates(scope?: NativeEnvironmentSettlementScope, after?: string): Promise<CandidateRow[]> {
    const deadlineSql = runLeaseReleaseDeadlineSql();
    return db.select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      issueId: nativeRunFinalizations.issueId,
      phase: nativeRunFinalizations.phase,
      runnerProfileJson: profileProjection,
      resultJson: resultProjection,
      dueAtDestroy: sql<string | null>`min(${deadlineSql})`,
      dueAtNonDestroy: sql<string | null>`min(${deadlineSql}) filter (where ${pendingRunLeaseReleaseCondition(false)})`,
    })
      .from(environmentLeases)
      .innerJoin(nativeRunFinalizations, and(
        eq(nativeRunFinalizations.runId, environmentLeases.heartbeatRunId),
        eq(nativeRunFinalizations.companyId, environmentLeases.companyId),
      ))
      .innerJoin(heartbeatRuns, and(
        eq(heartbeatRuns.id, nativeRunFinalizations.runId),
        eq(heartbeatRuns.companyId, nativeRunFinalizations.companyId),
        eq(heartbeatRuns.nativeIssueId, nativeRunFinalizations.issueId),
      ))
      .innerJoin(nativeRunResults, and(
        eq(nativeRunResults.id, nativeRunFinalizations.resultId),
        eq(nativeRunResults.runId, nativeRunFinalizations.runId),
        eq(nativeRunResults.companyId, nativeRunFinalizations.companyId),
        eq(nativeRunResults.issueId, nativeRunFinalizations.issueId),
        eq(nativeRunResults.schemaStatus, "accepted"),
      ))
      .where(and(
        sql`${environmentLeases.status} not in ('released', 'expired', 'failed')`,
        isNotNull(environmentLeases.heartbeatRunId),
        pendingRunLeaseReleaseCondition(true),
        eq(heartbeatRuns.runtimeMode, "native"),
        inArray(heartbeatRuns.status, ["succeeded", "failed", "cancelled", "timed_out", "interrupted"]),
        or(
          sql`${nativeRunFinalizations.phase} = 'committed'`,
          and(
            sql`${nativeRunFinalizations.phase} = 'terminal_failure'`,
            sql`${nativeRunFinalizations.failureDetail} ? 'workspaceFinalizeAttempt'`,
          ),
        ),
        scope ? eq(environmentLeases.companyId, scope.companyId) : undefined,
        scope?.issueId ? eq(nativeRunFinalizations.issueId, scope.issueId) : undefined,
        scope?.runId ? eq(environmentLeases.heartbeatRunId, scope.runId) : undefined,
        after ? gt(heartbeatRuns.id, after) : undefined,
      ))
      .groupBy(heartbeatRuns.id, nativeRunFinalizations.runId)
      .orderBy(asc(heartbeatRuns.id))
      .limit(100);
  }

  function observedFailedCandidates(scope?: NativeEnvironmentSettlementScope, after?: string): Promise<CandidateRow[]> {
    return db.select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      issueId: nativeRunFinalizations.issueId,
      phase: nativeRunFinalizations.phase,
      runnerProfileJson: profileProjection,
      resultJson: resultProjection,
      dueAtDestroy: sql<string | null>`null`,
      dueAtNonDestroy: sql<string | null>`null`,
    })
      .from(nativeRunFinalizations)
      .innerJoin(heartbeatRuns, and(
        eq(heartbeatRuns.id, nativeRunFinalizations.runId),
        eq(heartbeatRuns.companyId, nativeRunFinalizations.companyId),
        eq(heartbeatRuns.nativeIssueId, nativeRunFinalizations.issueId),
      ))
      .where(and(
        sql`${nativeRunFinalizations.phase} = 'observed'`,
        isNull(nativeRunFinalizations.resultId),
        isNotNull(nativeRunFinalizations.leaseOwner),
        isNotNull(nativeRunFinalizations.leaseExpiresAt),
        lte(nativeRunFinalizations.leaseExpiresAt, new Date()),
        eq(heartbeatRuns.runtimeMode, "native"),
        eq(heartbeatRuns.status, "failed"),
        sql`${heartbeatRuns.runnerProfileJson}#>>'{remoteWorkspace,schema}' = 'paperclip.remote-workspace-run.v1'`,
        sql`${heartbeatRuns.runnerProfileJson}#>>'{remoteWorkspace,state}' = 'prepared'`,
        scope ? eq(nativeRunFinalizations.companyId, scope.companyId) : undefined,
        scope?.issueId ? eq(nativeRunFinalizations.issueId, scope.issueId) : undefined,
        scope?.runId ? eq(nativeRunFinalizations.runId, scope.runId) : undefined,
        after ? gt(nativeRunFinalizations.runId, after) : undefined,
      ))
      .orderBy(asc(nativeRunFinalizations.runId))
      .limit(100);
  }

  async function candidates(scope?: NativeEnvironmentSettlementScope, after?: string): Promise<CandidateRow[]> {
    const [liveRows, observedRows] = await Promise.all([
      liveLeaseCandidates(scope, after),
      observedFailedCandidates(scope, after),
    ]);
    if (observedRows.length === 0) return liveRows;
    if (liveRows.length === 0) return observedRows;
    const byId = new Map<string, CandidateRow>();
    for (const row of liveRows) byId.set(row.id, row);
    for (const row of observedRows) if (!byId.has(row.id)) byId.set(row.id, row);
    return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, 100);
  }

  function liveEntry(row: CandidateRow): Entry | null {
    const disposition = nativeEnvironmentSettlementDisposition(row, row.phase === "committed");
    const rawDueAt = disposition === "destroy" ? row.dueAtDestroy : row.dueAtNonDestroy;
    if (rawDueAt == null) { retryFloors.delete(row.id); return null; }
    const dueAt = Number(rawDueAt);
    return { id: row.id, companyId: row.companyId, issueId: row.issueId,
      dueAt: Math.max(dueAt, retryFloors.get(row.id)?.dueAt ?? 0) };
  }

  async function resolveEntries(rows: CandidateRow[]): Promise<Entry[]> {
    const observedRows = rows.filter(row => row.phase === "observed");
    const leasesByRunId = new Map<string, Array<typeof environmentLeases.$inferSelect>>();
    if (observedRows.length > 0) {
      const leases = await db.select().from(environmentLeases).where(inArray(
        environmentLeases.heartbeatRunId,
        observedRows.map(row => row.id),
      ));
      for (const lease of leases) {
        if (!lease.heartbeatRunId) continue;
        const list = leasesByRunId.get(lease.heartbeatRunId) ?? [];
        list.push(lease);
        leasesByRunId.set(lease.heartbeatRunId, list);
      }
    }
    const entries: Entry[] = [];
    for (const row of rows) {
      if (row.phase === "observed") {
        const leases = (leasesByRunId.get(row.id) ?? []).filter(lease => lease.companyId === row.companyId);
        if (leases.length === 1 && leases.every(lease => hasRemoteTerminationReceipt(lease) && hasConfirmedSandboxStopAndRetain(lease))) {
          entries.push({ id: row.id, companyId: row.companyId, issueId: row.issueId, dueAt: 0 });
        }
        continue;
      }
      const pending = liveEntry(row);
      if (pending) entries.push(pending);
    }
    return entries;
  }

  async function load(scope?: NativeEnvironmentSettlementScope, signal?: AbortSignal, canRun = () => true): Promise<Entry[]> {
    const entries: Entry[] = [];
    let after: string | undefined;
    while (!signal?.aborted && canRun()) {
      const rows = await candidates(scope, after);
      if (signal?.aborted || !canRun()) throw new Error("Native environment discovery stopped");
      entries.push(...await resolveEntries(rows));
      if (rows.length < 100) {
        const retained = new Set(entries.map(item => item.id));
        for (const item of retryFloors.values()) if (matches(item, scope) && !retained.has(item.id)) retryFloors.delete(item.id);
        return entries;
      }
      after = rows[rows.length - 1].id;
    }
    throw new Error("Native environment discovery stopped");
  }
  async function check(current: Entry, signal?: AbortSignal): Promise<Entry | null> {
    if (signal?.aborted) throw new Error("Native environment settlement stopped");
    const scope = { companyId: current.companyId, issueId: current.issueId, runId: current.id };
    const [row] = await candidates(scope);
    if (!row) { retryFloors.delete(current.id); return null; }
    if (row.phase === "observed") {
      await settleStoppedObservedWorkspace(db, current.companyId, current.id);
      return null;
    }
    const pending = liveEntry(row);
    if (!pending || pending.dueAt > Date.now()) return pending;
    if (signal?.aborted) throw new Error("Native environment settlement stopped");
    await settle({ runId: row.id, companyId: row.companyId, agentId: row.agentId, succeeded: row.phase === "committed" });

    const [remaining] = await candidates(scope);
    const [next] = remaining ? await resolveEntries([remaining]) : [];
    if (!next) { retryFloors.delete(current.id); return null; }
    const floor = Date.now() + 30_000;

    retryFloors.set(current.id, { ...next, dueAt: floor });
    return { ...next, dueAt: Math.max(next.dueAt, floor) };
  }
  function register(coordinator: ReturnType<typeof createDeliveryWorkCoordinator>, canRun: () => boolean,
    canRecover: () => Promise<boolean> = async () => true) {
    return registerScopedDeadlineWork(coordinator, {
      queue: DELIVERY_QUEUES.nativeEnvironmentSettlement, batchSize: 1,
      decodeScope: (hint: string): NativeEnvironmentSettlementScope | undefined => hint === "*" ? undefined : JSON.parse(hint),
      scopeKey: { entry: (item: Entry) => item.companyId, scope: (scope: NativeEnvironmentSettlementScope) => scope.companyId },
      matches,
      load: async (scope, signal) => await canRecover() ? load(scope, signal, canRun) : [],
      check: async (item, signal) => {
        if (!canRun()) throw new Error("Native environment settlement paused");
        return await canRecover() ? check(item, signal) : null;
      },
    }, canRun);
  }
  return { load, check, register };
}

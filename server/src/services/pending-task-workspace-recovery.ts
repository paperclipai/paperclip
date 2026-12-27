import { parseObject } from "../adapters/utils.js";
import { hasWorkspaceRestoreFailure } from "@paperclipai/shared";
import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import {
  environmentLeases,
  heartbeatRuns,
  nativeRunFinalizations,
  workspaceOperations,
  type Db,
} from "@paperclipai/db";
import { inUuidArray } from "../database-id-filter.js";
import type { PendingTaskWorkspaceRecoveryHoldReason } from "./execution-workspace-policy.js";
import { hasRunningHeartbeatRunForIssue } from "./heartbeat-run-issue-lookup.js";
import { nativeSessionProviderEvidence } from "./native-runtime/native-session-resume.js";

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type PendingTaskWorkspaceSelectionHold =
  | {
      blocked: true;
      settling: boolean;
      reason: PendingTaskWorkspaceRecoveryHoldReason;
    }
  | {
      blocked: false;
      retireableBootstrapRunIds: string[];
    };

function hasSettledBootstrapNoWorkReceipt(
  finalization: typeof nativeRunFinalizations.$inferSelect,
  run: typeof heartbeatRuns.$inferSelect,
): boolean {
  if (
    run.runtimeMode !== "native"
    || run.status !== "failed"
    || run.finishedAt === null
    || finalization.leaseOwner !== null
    || finalization.resultId !== null
    || run.processPid !== null
    || run.processGroupId !== null
    || hasWorkspaceRestoreFailure(run.resultJson)
    || run.runnerProfileJson?.nativeWorkspaceSync != null
    || run.runnerProfileJson?.nativeWorkspaceFinalizationOwner != null
  ) {
    return false;
  }
  const recovery = parseObject(run.resultJson?.executionRecovery);
  if (recovery.kind === "bootstrap" && recovery.providerWorkStarted === false) return true;
  const failureDetail = parseObject(finalization.failureDetail);
  return failureDetail.recoveryMode === "bootstrap_retry"
    && failureDetail.providerSessionEstablished === false
    && failureDetail.providerEventsExist === false
    && failureDetail.checkpointExists === false;
}

async function inspectPendingTaskWorkspaceRecovery(
  tx: Db | DbTransaction,
  input: { companyId: string; issueId: string; excludeRunId?: string },
  options?: { allowSupersededBootstrapRetry?: boolean },
): Promise<PendingTaskWorkspaceSelectionHold> {
  const rows = await tx.select({ finalization: nativeRunFinalizations, run: heartbeatRuns })
    .from(nativeRunFinalizations).innerJoin(heartbeatRuns, and(
      eq(heartbeatRuns.companyId, nativeRunFinalizations.companyId), eq(heartbeatRuns.id, nativeRunFinalizations.runId),
    )).where(and(eq(nativeRunFinalizations.companyId, input.companyId), eq(nativeRunFinalizations.issueId, input.issueId),
      input.excludeRunId ? ne(nativeRunFinalizations.runId, input.excludeRunId) : undefined));
  if (rows.length === 0) return { blocked: false, retireableBootstrapRunIds: [] };
  const allowSupersededBootstrapRetry = options?.allowSupersededBootstrapRetry === true;
  const activeRow = rows.find(({ finalization, run }) => finalization.leaseOwner ||
      !["succeeded", "interrupted", "failed", "cancelled", "timed_out"].includes(run.status) ||
      (!["committed", "terminal_failure"].includes(finalization.phase)
        && !(allowSupersededBootstrapRetry
          && finalization.phase === "retryable_failure"
          && hasSettledBootstrapNoWorkReceipt(finalization, run))));
  if (activeRow) {
    const reason: PendingTaskWorkspaceRecoveryHoldReason = activeRow.finalization.leaseOwner
      ? "recovery_lease"
      : !["succeeded", "interrupted", "failed", "cancelled", "timed_out"].includes(activeRow.run.status)
        ? "run_active"
        : "finalization_pending";
    return { blocked: true, settling: true, reason };
  }
  const runIds = rows.map(({ run }) => run.id);
  const pendingLeases = await tx.select({
    id: environmentLeases.id,
    status: environmentLeases.status,
    releasedAt: environmentLeases.releasedAt,
    metadata: environmentLeases.metadata,
  }).from(environmentLeases).where(and(
    eq(environmentLeases.companyId, input.companyId), inArray(environmentLeases.heartbeatRunId, runIds),
    or(and(isNull(environmentLeases.releasedAt),
        sql`not coalesce(${environmentLeases.status} = 'retained'
          and ${environmentLeases.leasePolicy} = 'reuse_by_environment'
          and ${environmentLeases.cleanupStatus} = 'success', false)`),
      eq(environmentLeases.status, "pending_cleanup"), eq(environmentLeases.cleanupStatus, "failed"),
      sql`${environmentLeases.metadata} ? 'nativeWorkspaceExportResume'`),
  ));
  if (pendingLeases.length > 0) {
    const settling = pendingLeases.some((lease) =>
      !lease.releasedAt ||
      lease.status === "pending_cleanup" ||
      Object.prototype.hasOwnProperty.call(parseObject(lease.metadata), "nativeWorkspaceExportResume"));
    return {
      blocked: true,
      settling,
      reason: settling ? "environment_lease" : "environment_cleanup_failed",
    };
  }
  const operations = await tx.select({ runId: workspaceOperations.heartbeatRunId, status: workspaceOperations.status })
    .from(workspaceOperations).where(and(eq(workspaceOperations.companyId, input.companyId),
      inArray(workspaceOperations.heartbeatRunId, runIds), eq(workspaceOperations.phase, "workspace_finalize")))
    .orderBy(desc(workspaceOperations.createdAt),
      asc(sql`case when ${workspaceOperations.status} = 'succeeded' then 1 else 0 end`));
  const latest = new Map<string, string>();
  for (const operation of operations) {
    if (operation.runId && !latest.has(operation.runId)) latest.set(operation.runId, operation.status);
  }
  const bootstrapRunIds = rows.filter(({ finalization, run }) => {
    if (!hasSettledBootstrapNoWorkReceipt(finalization, run)) return false;
    const status = latest.get(run.id);
    if (finalization.phase === "terminal_failure") return status === "failed";
    return allowSupersededBootstrapRetry && finalization.phase === "retryable_failure" && status !== "running";
  }).map(({ run }) => run.id);
  const providerEvidence = await nativeSessionProviderEvidence(tx, bootstrapRunIds);
  const noWorkFailures = new Set(bootstrapRunIds.filter(id => !providerEvidence.has(id)));
  let nonSettlingHold: PendingTaskWorkspaceRecoveryHoldReason | null = null;
  for (const { finalization, run } of rows) {
    const status = latest.get(run.id);
    if (finalization.phase === "retryable_failure") {
      if (!noWorkFailures.has(run.id)) {
        const reason: PendingTaskWorkspaceRecoveryHoldReason =
          status === "running" || status === "pending" ? "workspace_finalize_running" : "finalization_pending";
        return { blocked: true, settling: true, reason };
      }
      continue;
    }
    if (status !== undefined) {
      if (status !== "succeeded" && !noWorkFailures.has(run.id)) {
        if (status === "running" || status === "pending") {
          return { blocked: true, settling: true, reason: "workspace_finalize_running" };
        }
        nonSettlingHold ??= "workspace_finalize_failed";
      }
      continue;
    }
    if (finalization.phase === "terminal_failure" && finalization.resultId !== null) {
      nonSettlingHold ??= "accepted_result_unfinalized";
    }
  }
  if (nonSettlingHold) {
    return { blocked: true, settling: false, reason: nonSettlingHold };
  }
  const retireableBootstrapRunIds = rows
    .filter(({ finalization, run }) => finalization.phase === "retryable_failure" && noWorkFailures.has(run.id))
    .map(({ run }) => run.id);
  return { blocked: false, retireableBootstrapRunIds };
}

export async function hasPendingTaskWorkspaceRecovery(
  tx: Db | DbTransaction,
  input: { companyId: string; issueId: string; excludeRunId?: string },
): Promise<boolean> {
  return (await inspectPendingTaskWorkspaceRecovery(tx, input)).blocked;
}

export async function listIssuesWithPendingTaskWorkspaceRecovery(
  tx: Db | DbTransaction,
  input: { companyId: string; issueIds: readonly string[]; excludeRunId?: string },
): Promise<Set<string>> {
  const blocked = new Set<string>();
  const uniqueIssueIds = [...new Set(input.issueIds)];
  if (uniqueIssueIds.length === 0) return blocked;

  const rows = await tx
    .select({ finalization: nativeRunFinalizations, run: heartbeatRuns })
    .from(nativeRunFinalizations)
    .innerJoin(
      heartbeatRuns,
      and(
        eq(heartbeatRuns.companyId, nativeRunFinalizations.companyId),
        eq(heartbeatRuns.id, nativeRunFinalizations.runId),
      ),
    )
    .where(
      and(
        eq(nativeRunFinalizations.companyId, input.companyId),
        inUuidArray(nativeRunFinalizations.issueId, uniqueIssueIds),
        input.excludeRunId ? ne(nativeRunFinalizations.runId, input.excludeRunId) : undefined,
      ),
    );
  if (rows.length === 0) return blocked;

  const rowsByIssueId = new Map<string, typeof rows>();
  for (const row of rows) {
    const issueId = row.finalization.issueId;
    const list = rowsByIssueId.get(issueId);
    if (list) list.push(row);
    else rowsByIssueId.set(issueId, [row]);
  }

  const remainingRows: typeof rows = [];
  for (const [issueId, issueRows] of rowsByIssueId) {
    const hasActiveRow = issueRows.some(
      ({ finalization, run }) =>
        finalization.leaseOwner ||
        !["succeeded", "interrupted", "failed", "cancelled", "timed_out"].includes(run.status) ||
        !["committed", "terminal_failure"].includes(finalization.phase),
    );
    if (hasActiveRow) {
      blocked.add(issueId);
    } else {
      remainingRows.push(...issueRows);
    }
  }
  if (remainingRows.length === 0) return blocked;

  const remainingRunIds = [...new Set(remainingRows.map(({ run }) => run.id))];
  const issueIdByRunId = new Map(remainingRows.map(({ finalization, run }) => [run.id, finalization.issueId]));

  const [pendingLeases, operations] = await Promise.all([
    tx
      .select({ heartbeatRunId: environmentLeases.heartbeatRunId })
      .from(environmentLeases)
      .where(
        and(
          eq(environmentLeases.companyId, input.companyId),
          inUuidArray(environmentLeases.heartbeatRunId, remainingRunIds),
          or(
            and(
              isNull(environmentLeases.releasedAt),
              sql`not coalesce(${environmentLeases.status} = 'retained'
                and ${environmentLeases.leasePolicy} = 'reuse_by_environment'
                and ${environmentLeases.cleanupStatus} = 'success', false)`,
            ),
            eq(environmentLeases.status, "pending_cleanup"),
            eq(environmentLeases.cleanupStatus, "failed"),
            sql`${environmentLeases.metadata} ? 'nativeWorkspaceExportResume'`,
          ),
        ),
      ),
    tx
      .select({ runId: workspaceOperations.heartbeatRunId, status: workspaceOperations.status })
      .from(workspaceOperations)
      .where(
        and(
          eq(workspaceOperations.companyId, input.companyId),
          inUuidArray(workspaceOperations.heartbeatRunId, remainingRunIds),
          eq(workspaceOperations.phase, "workspace_finalize"),
        ),
      )
      .orderBy(
        desc(workspaceOperations.createdAt),
        asc(sql`case when ${workspaceOperations.status} = 'succeeded' then 1 else 0 end`),
      ),
  ]);

  for (const lease of pendingLeases) {
    if (lease.heartbeatRunId) {
      const issueId = issueIdByRunId.get(lease.heartbeatRunId);
      if (issueId) blocked.add(issueId);
    }
  }

  const latestOpStatusByRunId = new Map<string, string>();
  for (const operation of operations) {
    if (operation.runId && !latestOpStatusByRunId.has(operation.runId)) {
      latestOpStatusByRunId.set(operation.runId, operation.status);
    }
  }

  const unblockedRemainingRows = remainingRows.filter(({ finalization }) => !blocked.has(finalization.issueId));
  const bootstrapRunIds = unblockedRemainingRows
    .filter(({ finalization, run }) => {
      if (!hasSettledBootstrapNoWorkReceipt(finalization, run)) return false;
      const status = latestOpStatusByRunId.get(run.id);
      return finalization.phase === "terminal_failure" && status === "failed";
    })
    .map(({ run }) => run.id);

  const providerEvidence =
    bootstrapRunIds.length > 0 ? await nativeSessionProviderEvidence(tx, bootstrapRunIds) : new Set<string>();
  const noWorkFailures = new Set(bootstrapRunIds.filter((id) => !providerEvidence.has(id)));

  for (const { finalization, run } of unblockedRemainingRows) {
    const issueId = finalization.issueId;
    if (blocked.has(issueId)) continue;
    const status = latestOpStatusByRunId.get(run.id);
    if (status !== undefined) {
      if (status !== "succeeded" && !noWorkFailures.has(run.id)) {
        blocked.add(issueId);
      }
      continue;
    }
    if (finalization.phase === "terminal_failure" && finalization.resultId !== null) {
      blocked.add(issueId);
    }
  }

  return blocked;
}

export async function inspectPendingTaskWorkspaceSelectionHold(
  tx: Db | DbTransaction,
  input: { companyId: string; issueId: string; excludeRunId?: string },
): Promise<PendingTaskWorkspaceSelectionHold> {
  const holder = await hasRunningHeartbeatRunForIssue(tx as DbTransaction, input);
  if (holder) {
    return { blocked: true, settling: true, reason: "running_holder" };
  }
  return inspectPendingTaskWorkspaceRecovery(tx, input, {
    allowSupersededBootstrapRetry: true,
  });
}

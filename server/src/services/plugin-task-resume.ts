import { and, eq, ne, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRuns, type Db } from "@paperclipai/db";
import { hasRemoteTerminationReceipt, remoteExecutionHasStopped } from "./remote-execution-termination.js";

/** The first check that refused a retained plugin task resume, named in the error. */
export type PluginTaskResumeRefusal =
  | "next_lease_missing"
  | "predecessor_candidate_missing"
  | "predecessor_candidate_ambiguous"
  | "predecessor_task_missing"
  | "identity_mismatch"
  | "provider_mismatch"
  | "next_task_missing"
  | "same_provider_task"
  | "predecessor_run_active"
  | "scope_mismatch"
  | "next_lease_inactive"
  | "next_run_not_running"
  | "predecessor_not_stopped"
  | "checkpoint_status_unconfirmed"
  | "resume_task_mismatch";

/** Keeps the original message as a prefix so existing matchers still apply. */
export function pluginTaskResumeRefused(reason: PluginTaskResumeRefusal) {
  return new Error(`Plugin Runner retained session is not authorized (reason: ${reason})`);
}

const PLUGIN_RESUME_REFUSAL_PERMANENT: Record<PluginTaskResumeRefusal, boolean> = {
  predecessor_candidate_missing: true,
  predecessor_candidate_ambiguous: true,
  predecessor_task_missing: true,
  identity_mismatch: true,
  provider_mismatch: true,
  scope_mismatch: true,
  resume_task_mismatch: true,
  next_task_missing: true,
  same_provider_task: true,
  predecessor_run_active: false,
  predecessor_not_stopped: false,
  checkpoint_status_unconfirmed: false,
  next_lease_inactive: false,
  next_run_not_running: false,
  next_lease_missing: false,
};

const PLUGIN_RESUME_REFUSAL_PATTERN = /\bPlugin Runner retained session is not authorized \(reason:\s*([a-z0-9_]+)\)/gi;

/**
 * Classifies a `pluginTaskResumeRefused(reason)` error (including wrapped messages and
 * `cause`/`AggregateError` chains) as `"permanent"` when the refusal reflects deterministic
 * persisted lease/identity state, or `"transient"` for state-transition refusals such as
 * `checkpoint_status_unconfirmed`. Unreasoned messages return `null`.
 */
export function classifyPluginTaskResumeRefusal(
  error: unknown,
  depth = 0,
): "permanent" | "transient" | null {
  if (!error || depth > 5) return null;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  let foundTransient = false;
  for (const match of message.matchAll(PLUGIN_RESUME_REFUSAL_PATTERN)) {
    const reason = match[1]?.toLowerCase() as PluginTaskResumeRefusal | undefined;
    if (reason && Object.hasOwn(PLUGIN_RESUME_REFUSAL_PERMANENT, reason)) {
      if (PLUGIN_RESUME_REFUSAL_PERMANENT[reason]) return "permanent";
      foundTransient = true;
    }
  }
  if (typeof error === "object") {
    const value = error as Record<string, unknown>;
    const nested = classifyPluginTaskResumeRefusal(value.cause, depth + 1);
    if (nested === "permanent") return "permanent";
    if (nested === "transient") foundTransient = true;
    if (Array.isArray(value.errors)) {
      for (const item of value.errors.slice(0, 3)) {
        const branch = classifyPluginTaskResumeRefusal(item, depth + 1);
        if (branch === "permanent") return "permanent";
        if (branch === "transient") foundTransient = true;
      }
    }
  }
  return foundTransient ? "transient" : null;
}

type ResumeRow = { lease: typeof environmentLeases.$inferSelect; run: typeof heartbeatRuns.$inferSelect };
type PriorIdentity = { runnerInstanceId: string; environmentLeaseId: string; runId: string; normalizedSessionId: string };

const TERMINAL_RUN_STATUSES = ["succeeded", "interrupted", "failed", "cancelled", "timed_out"];

/** Cheap, synchronous checks in evaluation order; the stop proof is read only after these pass. */
function resumeRefusal(
  priorIdentity: PriorIdentity,
  next: ResumeRow | undefined,
  candidates: ResumeRow[],
  allowSameProviderTask = false,
): PluginTaskResumeRefusal | null {
  if (!next) return "next_lease_missing";
  if (candidates.length === 0) return "predecessor_candidate_missing";
  if (candidates.length > 1) return "predecessor_candidate_ambiguous";
  const old = candidates[0]!;
  const identity = old.lease.metadata?.runnerTaskIdentity as Record<string, unknown> | undefined;
  if (!old.lease.providerLeaseId) return "predecessor_task_missing";
  if (!identity || identity.runnerId !== priorIdentity.runnerInstanceId || identity.leaseId !== priorIdentity.environmentLeaseId ||
      identity.sessionId !== priorIdentity.normalizedSessionId || identity.runId !== priorIdentity.runId) return "identity_mismatch";
  if (old.lease.metadata?.driver !== "plugin" || next.lease.metadata?.driver !== "plugin") return "provider_mismatch";
  if (!next.lease.providerLeaseId) return "next_task_missing";
  if (old.run.id !== next.run.id && !TERMINAL_RUN_STATUSES.includes(old.run.status)) return "predecessor_run_active";
  if (old.run.agentId !== next.run.agentId || old.lease.issueId !== next.lease.issueId ||
      old.lease.executionWorkspaceId !== next.lease.executionWorkspaceId ||
      !old.lease.environmentId || old.lease.environmentId !== next.lease.environmentId) return "scope_mismatch";
  if (!next.lease.provider?.startsWith("plugin:") || old.lease.provider !== next.lease.provider ||
      old.lease.metadata?.pluginId !== next.lease.metadata?.pluginId ||
      old.lease.metadata?.driverKey !== next.lease.metadata?.driverKey) return "provider_mismatch";
  if (next.lease.status !== "active" || next.lease.releasedAt ||
      (next.lease.expiresAt && next.lease.expiresAt.getTime() <= Date.now())) return "next_lease_inactive";
  if (next.run.status !== "running") return "next_run_not_running";
  if (next.lease.providerLeaseId === old.lease.providerLeaseId && !allowSameProviderTask) return "same_provider_task";
  return null;
}

/**
 * Authorizes continuing or resuming a saved provider task within the same
 * authorized agent workspace. When `allowSameProviderTask` is true (reused
 * sandbox lease), matching `providerLeaseId` returns `""` after checking all
 * identity, scope, provider, and liveness invariants; otherwise predecessor stop
 * proof is enforced and `old.lease.providerLeaseId` is returned.
 */
export async function resolvePluginTaskResume(db: Db, input: {
  companyId: string; leaseId: string;
  priorIdentity: PriorIdentity;
  /** Read-only discovery; launching still requires an attested retained checkpoint. */
  inspectCheckpoint?: boolean;
  allowSameProviderTask?: boolean;
}): Promise<string> {
  const rows = await db.select({ lease: environmentLeases, run: heartbeatRuns }).from(environmentLeases)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, environmentLeases.heartbeatRunId), eq(heartbeatRuns.companyId, input.companyId)))
    .where(and(eq(environmentLeases.companyId, input.companyId),
      or(eq(environmentLeases.id, input.leaseId), eq(heartbeatRuns.id, input.priorIdentity.runId))));
  const next = rows.find(row => row.lease.id === input.leaseId);
  // A retained PRP lease is logical; later provider tasks have different physical lease IDs.
  const candidates = rows.filter(row => {
    const identity = row.lease.metadata?.runnerTaskIdentity as Record<string, unknown> | undefined;
    return row.lease.id !== input.leaseId && row.run.id === input.priorIdentity.runId &&
      row.lease.metadata?.portableTaskSuccessor === undefined &&
      (input.inspectCheckpoint || row.lease.metadata?.runnerTaskSessionRetained === true) &&
      identity?.runnerId === input.priorIdentity.runnerInstanceId && identity.leaseId === input.priorIdentity.environmentLeaseId &&
      identity.sessionId === input.priorIdentity.normalizedSessionId && identity.runId === input.priorIdentity.runId &&
      !rows.some(successor => successor.lease.id !== input.leaseId &&
        successor.lease.metadata?.runnerTaskResumeFrom === row.lease.providerLeaseId);
  });
  const refusal = resumeRefusal(input.priorIdentity, next, candidates, input.allowSameProviderTask === true);
  if (refusal) throw pluginTaskResumeRefused(refusal);
  const old = candidates[0]!;
  if (input.allowSameProviderTask && next!.lease.providerLeaseId === old.lease.providerLeaseId) {
    return "";
  }
  const stopped = old.run.id === next!.run.id
    ? rows.filter(row => row.lease.id !== next!.lease.id).every(row => hasRemoteTerminationReceipt(row.lease))
    : await remoteExecutionHasStopped(db, input.companyId, old.run.id);
  if (!stopped) throw pluginTaskResumeRefused("predecessor_not_stopped");
  return old.lease.providerLeaseId!;
}

/**
 * Propagates stop and session-retention proof onto predecessor leases when
 * `describe` replaces a reused or predecessor-stopped physical task.
 */
export async function propagatePredecessorPluginTaskRetention(db: Db, input: {
  companyId: string;
  leaseId: string;
  provider: string;
  taskId: string;
  previousLeaseId?: unknown;
  savedIdentity?: Record<string, unknown>;
  sessionStateAvailable: boolean;
}): Promise<void> {
  const predecessorRetention = {
    runnerTaskExecutionStopped: true,
    runnerTaskSessionRetained: input.sessionStateAvailable,
  };
  const savedRunId = typeof input.savedIdentity?.runId === "string" ? input.savedIdentity.runId : undefined;
  const canPropagateIdentity = input.sessionStateAvailable && !!input.savedIdentity && !!savedRunId;
  const updates: Promise<unknown>[] = [];
  if (typeof input.previousLeaseId === "string") {
    const previousPatch = canPropagateIdentity
      ? sql`case when ${environmentLeases.heartbeatRunId} = ${savedRunId}
          then ${JSON.stringify({ ...predecessorRetention, runnerTaskIdentity: input.savedIdentity })}::jsonb
          else ${JSON.stringify(predecessorRetention)}::jsonb end`
      : sql`${JSON.stringify(predecessorRetention)}::jsonb`;
    updates.push(db.update(environmentLeases).set({
      metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || (${previousPatch})`,
    }).where(and(eq(environmentLeases.id, input.previousLeaseId), eq(environmentLeases.companyId, input.companyId))));
  }
  if (savedRunId) {
    updates.push(db.update(environmentLeases).set({
      metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({
        ...predecessorRetention,
        ...(canPropagateIdentity ? { runnerTaskIdentity: input.savedIdentity } : {}),
      })}::jsonb`,
    }).where(and(
      eq(environmentLeases.companyId, input.companyId),
      eq(environmentLeases.provider, input.provider),
      eq(environmentLeases.providerLeaseId, input.taskId),
      eq(environmentLeases.heartbeatRunId, savedRunId),
      ne(environmentLeases.id, input.leaseId),
      canPropagateIdentity
        ? sql`${environmentLeases.metadata}->'portableTaskSuccessor' is null`
        : sql`${environmentLeases.metadata}->'runnerTaskIdentity'->>'runId' = ${savedRunId}`,
    )));
  }
  if (updates.length > 0) await Promise.all(updates);
}

/**
 * Keeps `runnerTaskIdentity` synchronized when an active warm plugin lease
 * rotates its current run via `release` or `resume` without calling `submit`.
 */
export async function recordRetainedPluginTaskTransition(db: Db, input: {
  companyId: string;
  lease: { id: string; status: string; releasedAt: Date | null; expiresAt: Date | null; metadata: Record<string, unknown> | null };
  runId?: string | null;
  runStatus?: string | null;
  taskId: string;
  operationKind: "release" | "resume";
  outcome?: string;
  identity: {
    runnerInstanceId: string;
    environmentLeaseId: string;
    runId: string;
    normalizedSessionId: string;
    turnId: string;
    itemId: string;
  };
  runner?: { runId: string; turnId: string; itemId: string };
}): Promise<void> {
  const metadata = input.lease.metadata ?? {};
  const savedIdentity = metadata.runnerTaskIdentity as Record<string, unknown> | undefined;
  const activeOwnedLease =
    input.lease.status === "active" &&
    !input.lease.releasedAt &&
    (!input.lease.expiresAt || input.lease.expiresAt.getTime() > Date.now()) &&
    input.runStatus === "running" &&
    metadata.runnerTaskRetiring !== true &&
    metadata.runnerTaskExecutionStopped !== true &&
    (!savedIdentity || (
      savedIdentity.runnerId === input.identity.runnerInstanceId &&
      savedIdentity.leaseId === input.identity.environmentLeaseId &&
      savedIdentity.sessionId === input.identity.normalizedSessionId
    ));
  if (!activeOwnedLease || !input.runId) return;
  const patch = input.operationKind === "release" && input.identity.runId === input.runId
    ? {
        clearCompletedTaskId: false,
        metadata: {
          runnerTaskIdentity: {
            runnerId: input.identity.runnerInstanceId,
            leaseId: input.identity.environmentLeaseId,
            runId: input.identity.runId,
            sessionId: input.identity.normalizedSessionId,
            turnId: input.identity.turnId,
            itemId: input.identity.itemId,
          },
        },
      }
    : input.operationKind === "resume" && input.outcome === "resumed" && input.runner && input.runner.runId === input.runId
      ? {
          clearCompletedTaskId: true,
          metadata: {
            runnerTaskDispatched: true,
            runnerTaskExecutionStopped: false,
            runnerTaskSessionRetained: false,
            runnerTaskIdentity: {
              runnerId: input.identity.runnerInstanceId,
              leaseId: input.identity.environmentLeaseId,
              runId: input.runner.runId,
              sessionId: input.identity.normalizedSessionId,
              turnId: input.runner.turnId,
              itemId: input.runner.itemId,
            },
          },
        }
      : null;
  if (!patch) return;
  const baseMetadata = patch.clearCompletedTaskId
    ? sql`(coalesce(${environmentLeases.metadata}, '{}'::jsonb) - 'runnerTaskCompletedTaskId')`
    : sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb)`;
  await db.update(environmentLeases).set({
    metadata: sql`${baseMetadata} || ${JSON.stringify(patch.metadata)}::jsonb`,
  }).where(and(
    eq(environmentLeases.id, input.lease.id),
    eq(environmentLeases.companyId, input.companyId),
    eq(environmentLeases.providerLeaseId, input.taskId),
    eq(environmentLeases.status, "active"),
    sql`coalesce(${environmentLeases.metadata}->>'runnerTaskRetiring', 'false') != 'true'`,
  ));
}

import { and, eq, or } from "drizzle-orm";
import { environmentLeases, heartbeatRuns, type Db } from "@paperclipai/db";
import { hasRemoteTerminationReceipt, remoteExecutionHasStopped } from "./remote-execution-termination.js";

/** The first check that refused a retained plugin task resume, named in the error. */
export type PluginTaskResumeRefusal =
  | "next_lease_missing"
  | "predecessor_candidate_missing"
  | PredecessorCandidateMissingRefusal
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

/**
 * Names the lease state behind a missing resume predecessor. Each value keeps
 * the `predecessor_candidate_missing` prefix so substring matchers still apply.
 * The values are fixed strings and carry no IDs.
 */
export type PredecessorCandidateMissingRefusal =
  /** The saved identity names the run that is asking, and that run has no other lease. */
  | "predecessor_candidate_missing_prior_run_is_next"
  /** The saved identity names another run that has no lease in this company. */
  | "predecessor_candidate_missing_no_prior_lease"
  /** The prior run has leases, but none records the saved runner identity. */
  | "predecessor_candidate_missing_identity_mismatch"
  /** Every lease that records the identity has a portable successor. */
  | "predecessor_candidate_missing_portable_successor"
  /** Every lease that records the identity has no retained session. */
  | "predecessor_candidate_missing_session_not_retained"
  /** Another lease of the prior run already resumed from every matching task. */
  | "predecessor_candidate_missing_resumed_by_successor";

/** Keeps the original message as a prefix so existing matchers still apply. */
export function pluginTaskResumeRefused(reason: PluginTaskResumeRefusal) {
  return new Error(`Plugin Runner retained session is not authorized (reason: ${reason})`);
}

const PLUGIN_RESUME_REFUSAL_PERMANENT: Record<PluginTaskResumeRefusal, boolean> = {
  predecessor_candidate_missing: true,
  predecessor_candidate_missing_prior_run_is_next: true,
  predecessor_candidate_missing_no_prior_lease: true,
  predecessor_candidate_missing_identity_mismatch: true,
  predecessor_candidate_missing_portable_successor: true,
  predecessor_candidate_missing_session_not_retained: true,
  predecessor_candidate_missing_resumed_by_successor: true,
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

type PredecessorSelection = { candidates: ResumeRow[] } | { missing: PredecessorCandidateMissingRefusal };

/**
 * Selects the prior run's leases that may hand over a retained session. A
 * retained PRP lease is logical; later provider tasks have different physical
 * lease IDs. When nothing qualifies, names the furthest check that every
 * prior-run lease failed, so a refusal shows which lease state was missing.
 */
function selectPredecessorCandidates(rows: ResumeRow[], input: {
  leaseId: string; priorIdentity: PriorIdentity; inspectCheckpoint?: boolean;
}): PredecessorSelection {
  const prior = input.priorIdentity;
  const priorRunLeases = rows.filter(row => row.lease.id !== input.leaseId && row.run.id === prior.runId);
  if (priorRunLeases.length === 0) {
    const next = rows.find(row => row.lease.id === input.leaseId);
    return { missing: next?.run.id === prior.runId
      ? "predecessor_candidate_missing_prior_run_is_next" : "predecessor_candidate_missing_no_prior_lease" };
  }
  const identityMatches = priorRunLeases.filter(row => {
    const identity = row.lease.metadata?.runnerTaskIdentity as Record<string, unknown> | undefined;
    return identity?.runnerId === prior.runnerInstanceId && identity.leaseId === prior.environmentLeaseId &&
      identity.sessionId === prior.normalizedSessionId && identity.runId === prior.runId;
  });
  if (identityMatches.length === 0) return { missing: "predecessor_candidate_missing_identity_mismatch" };
  const withoutPortableSuccessor = identityMatches.filter(row => row.lease.metadata?.portableTaskSuccessor === undefined);
  if (withoutPortableSuccessor.length === 0) return { missing: "predecessor_candidate_missing_portable_successor" };
  const retained = withoutPortableSuccessor.filter(row =>
    input.inspectCheckpoint || row.lease.metadata?.runnerTaskSessionRetained === true);
  if (retained.length === 0) return { missing: "predecessor_candidate_missing_session_not_retained" };
  const candidates = retained.filter(row => !rows.some(successor => successor.lease.id !== input.leaseId &&
    successor.lease.metadata?.runnerTaskResumeFrom === row.lease.providerLeaseId));
  if (candidates.length === 0) return { missing: "predecessor_candidate_missing_resumed_by_successor" };
  return { candidates };
}

/** Cheap, synchronous checks in evaluation order; the stop proof is read only after these pass. */
function resumeRefusal(
  priorIdentity: PriorIdentity,
  next: ResumeRow | undefined,
  selection: PredecessorSelection,
  allowSameProviderTask = false,
): PluginTaskResumeRefusal | null {
  if (!next) return "next_lease_missing";
  if ("missing" in selection) return selection.missing;
  const { candidates } = selection;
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
  const selection = selectPredecessorCandidates(rows, input);
  const refusal = resumeRefusal(input.priorIdentity, next, selection, input.allowSameProviderTask === true);
  if (refusal) throw pluginTaskResumeRefused(refusal);
  if ("missing" in selection) throw pluginTaskResumeRefused(selection.missing);
  const old = selection.candidates[0]!;
  if (input.allowSameProviderTask && next!.lease.providerLeaseId === old.lease.providerLeaseId) {
    return "";
  }
  const stopped = old.run.id === next!.run.id
    ? rows.filter(row => row.lease.id !== next!.lease.id).every(row => hasRemoteTerminationReceipt(row.lease))
    : await remoteExecutionHasStopped(db, input.companyId, old.run.id);
  if (!stopped) throw pluginTaskResumeRefused("predecessor_not_stopped");
  return old.lease.providerLeaseId!;
}

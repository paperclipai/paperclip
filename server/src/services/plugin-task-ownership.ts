import { setTimeout as delay } from "node:timers/promises";
import { types as utilTypes } from "node:util";
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { subscribeDatabaseWork } from "@paperclipai/db/work-signals";
import { environmentTaskOperationSchema, environmentTaskResultSchema, type PluginEnvironmentTaskOperation, type PluginEnvironmentTaskResult } from "@paperclipai/plugin-sdk";
import {
  cacheInvalidationBus,
  installDrizzleTableSettlementHooks,
  publishCacheInvalidation,
} from "./cache-invalidation-bus.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { nativeSha256 } from "./native-runtime/canonical.js";
import { lockSourceRecoveryCoordinators } from "./native-runtime/native-source-recovery-ownership.js";
import { resolveReusableLeaseChainLatest, retiredReusableLeasePredecessors } from "./environment-lease-handoff.js";
import { resolvePluginTaskResume } from "./plugin-task-resume.js";
import { hasRemoteTerminationReceipt } from "./remote-execution-termination.js";
import type { PluginTaskDescription } from "./environment-task-runtime.js";

type OwnershipOperation = Extract<PluginEnvironmentTaskOperation, { kind: "ensure_ownership" }>;
type OwnershipResult = Extract<PluginEnvironmentTaskResult, { kind: "ownership" }>;
type Lease = typeof environmentLeases.$inferSelect;
type OwnershipClaim = {
  sourceLeaseId: string;
  targetLeaseId: string;
  operation: OwnershipOperation;
};

export function unlaunchedPortableTaskLease() {
  const { metadata } = environmentLeases;
  const unlaunched = and(
    eq(environmentLeases.status, "active"), isNull(environmentLeases.releasedAt), isNull(environmentLeases.cleanupStatus),
    isNotNull(environmentLeases.providerLeaseId),
    or(isNull(environmentLeases.expiresAt), sql`${environmentLeases.expiresAt} > clock_timestamp()`),
    sql`${metadata}->>'driver' = 'plugin' and ${metadata}->>'runnerTaskLease' = 'true'
      and jsonb_typeof(${metadata}->'portableTaskPreviousLeaseId') = 'string'
      and not (${metadata} ?| array['portableTaskSuccessor', 'runnerTaskIdentity', 'runnerTaskStartup', 'runnerTaskStartupCleanup'])
      and coalesce(${metadata}->>'runnerTaskDispatched', 'false') = 'false'
      and coalesce(${metadata}->>'runnerTaskRetiring', 'false') = 'false'`,
  )!;
  return sql<boolean>`case when ${unlaunched} then not exists (select 1 from environment_leases other
    where other.company_id = ${environmentLeases.companyId} and other.heartbeat_run_id = ${environmentLeases.heartbeatRunId}
      and other.status = 'active' and other.id <> ${environmentLeases.id}) else false end`;
}

export function portableTaskPreparationLeaseId(db: Db, run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "issueId" | "agentId">) {
  return sql<string | null>`(${db.select({ id: environmentLeases.id }).from(issues).innerJoin(environmentLeases, and(
    eq(environmentLeases.companyId, issues.companyId), eq(environmentLeases.issueId, issues.id),
    eq(environmentLeases.heartbeatRunId, issues.executionRunId),
  )).where(and(eq(issues.companyId, run.companyId), run.issueId ? eq(issues.id, run.issueId) : sql`false`,
    eq(issues.executionRunId, run.id), eq(issues.assigneeAgentId, run.agentId), eq(issues.status, "in_progress"),
    sql`${environmentLeases.metadata}->>'agentId' = ${run.agentId}`, unlaunchedPortableTaskLease()))})`;
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export class PluginTaskOwnershipPendingError extends Error {
  constructor() {
    super("native_portable_task_ownership_pending");
  }
}

export type PortableTaskOwnershipRefusal =
  | "dispatch_operation_mismatch"
  | "claim_lease_state"
  | "claim_not_ready"
  | "claim_superseded"
  | "claim_operation_invalid"
  | "claim_source_mismatch"
  | "target_lease_missing"
  | "target_lease_inactive"
  | "target_lease_expired"
  | "target_lease_policy"
  | "target_task_mismatch"
  | "target_run_mismatch"
  | "target_not_reused_dispatch"
  | "target_execution_stopped"
  | "target_retiring"
  | "target_has_successor"
  | "attached_identity_mismatch"
  | "reusable_chain_unverified"
  | "origin_identity_mismatch"
  | "portable_root_unverified"
  | "portable_claim_missing"
  | "portable_claim_missing_same_task"
  | "portable_claim_missing_other_task"
  | "portable_claim_unready"
  | "portable_checkpoint_unavailable"
  | "reused_lease_receipt_missing"
  | "portable_lineage_mismatch"
  | "target_not_dispatched"
  | "resumed_lineage_unverified";

export const PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX = "native_portable_task_ownership_unverified";

const PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PATTERN = /\bnative_portable_task_ownership_unverified\b/;

/** Returns true when `error` or its cause/aggregate chain carries a portable task ownership refusal. */
export function hasPortableTaskOwnershipUnverifiedError(error: unknown, depth = 0): boolean {
  if (!error || depth > 5) return false;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PATTERN.test(message)) return true;
  if (typeof error !== "object") return false;
  const value = error as Record<string, unknown>;
  return hasPortableTaskOwnershipUnverifiedError(value.cause, depth + 1)
    || (Array.isArray(value.errors) && value.errors.slice(0, 3).some(item => hasPortableTaskOwnershipUnverifiedError(item, depth + 1)));
}

function unavailable(reason?: PortableTaskOwnershipRefusal): never {
  throw new Error(reason ? `${PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX} (reason: ${reason})` : PORTABLE_TASK_OWNERSHIP_UNVERIFIED_PREFIX);
}

const PORTABLE_TASK_METADATA_KEYS = [
  "portableTaskPreviousLeaseId",
  "portableTaskPredecessor",
  "portableTaskSuccessor",
  "portableTaskOwnershipReady",
  "portableTaskCheckpointUnavailable",
] as const;

export function withoutPortableTaskHandoff(metadata: Record<string, unknown> | null | undefined) {
  if (metadata == null) return null;
  const result = { ...metadata };
  for (const key of PORTABLE_TASK_METADATA_KEYS) delete result[key];
  return result;
}

function leaseGeneration(lease: Lease) {
  return object(lease.metadata?.providerMetadata).ownershipGeneration;
}

function readOperation(source: Lease, target: Lease, policy: OwnershipOperation["policy"]): OwnershipOperation {
  const identity = object(source.metadata?.runnerTaskIdentity);
  const operation = environmentTaskOperationSchema.safeParse({
    kind: "ensure_ownership", operationId: target.id, sourceTaskId: source.providerLeaseId,
    sourceGeneration: leaseGeneration(source), targetGeneration: leaseGeneration(target), policy,
    identity: {
      runnerInstanceId: identity.runnerId, environmentLeaseId: identity.leaseId,
      runId: identity.runId, normalizedSessionId: identity.sessionId,
      turnId: identity.turnId, itemId: identity.itemId,
    },
  });
  return operation.success && operation.data.kind === "ensure_ownership" ? operation.data : unavailable();
}

async function ownershipClaim(db: Db, input: {
  companyId: string;
  sourceLeaseId: string;
  targetLeaseId: string;
  policy: OwnershipOperation["policy"];
}, ready?: OwnershipResult): Promise<OwnershipClaim> {
  const { companyId, sourceLeaseId, targetLeaseId, policy } = input;
  if (sourceLeaseId === targetLeaseId) return unavailable();
  return db.transaction(async tx => {
    const scope = and(eq(environmentLeases.companyId, companyId), inArray(environmentLeases.id, [sourceLeaseId, targetLeaseId]));
    const initial = await tx.select().from(environmentLeases).where(scope);
    const sourceRunId = initial.find(lease => lease.id === sourceLeaseId)?.heartbeatRunId;
    const targetRunId = initial.find(lease => lease.id === targetLeaseId)?.heartbeatRunId;
    const issueId = initial.find(lease => lease.id === sourceLeaseId)?.issueId;
    if (!sourceRunId || !targetRunId || sourceRunId === targetRunId || !issueId) return unavailable();
    const owners = await lockSourceRecoveryCoordinators(tx, companyId, [sourceRunId, targetRunId]);
    const [issue] = await tx.select().from(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, issueId))).for("update", { noWait: true });
    const leases = await tx.select().from(environmentLeases).where(scope).orderBy(asc(environmentLeases.id)).for("update");
    const source = leases.find(lease => lease.id === sourceLeaseId);
    const target = leases.find(lease => lease.id === targetLeaseId);
    const runs = await tx.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId),
      inArray(heartbeatRuns.id, [sourceRunId, targetRunId])));
    const prior = runs.find(run => run.id === sourceRunId);
    const current = runs.find(run => run.id === targetRunId);
    const sourceOwner = owners.find(owner => owner.runId === sourceRunId);
    if (!source || !target || source.heartbeatRunId !== sourceRunId || target.heartbeatRunId !== targetRunId ||
        !source.provider?.startsWith("plugin:") || source.provider !== target.provider ||
        !source.providerLeaseId || !target.providerLeaseId || source.providerLeaseId === target.providerLeaseId ||
        !source.environmentId || source.environmentId !== target.environmentId ||
        source.issueId !== issueId || target.issueId !== issueId || source.executionWorkspaceId !== target.executionWorkspaceId ||
        source.metadata?.driver !== "plugin" || target.metadata?.driver !== "plugin" ||
        typeof source.metadata.pluginId !== "string" || source.metadata.pluginId !== target.metadata.pluginId ||
        typeof source.metadata.driverKey !== "string" || source.metadata.driverKey !== target.metadata.driverKey ||
        source.metadata.runnerTaskLease !== true || target.metadata.runnerTaskLease !== true ||
        source.metadata.runnerTaskRetiring === true || source.metadata.reusableLeaseSuccessor !== undefined ||
        !["retained", "released", "expired"].includes(source.status) ||
        target.status !== "active" || target.releasedAt || target.metadata.runnerTaskRetiring === true ||
        target.expiresAt && target.expiresAt.getTime() <= Date.now() ||
        prior?.status !== "succeeded" || prior.nativeIssueId !== issueId ||
        sourceOwner?.phase !== "committed" || !sourceOwner.resultId || sourceOwner.leaseOwner ||
        current?.status !== "running" || current.scopeKind !== "issue" || current.issueId !== issueId ||
        current.nativeIssueId !== null && current.nativeIssueId !== issueId || current.resultJson?.nativeCancellation ||
        prior.agentId !== current.agentId || issue?.executionRunId !== targetRunId || issue.assigneeAgentId !== current.agentId ||
        issue.status !== "in_progress") return unavailable();

    const operation = readOperation(source, target, policy);
    if (operation.identity.runId !== prior.id || operation.identity.normalizedSessionId !== prior.nativeSessionId ||
        current.nativeSessionId !== null && current.nativeSessionId !== prior.nativeSessionId) return unavailable();
    const claim = { sourceLeaseId, targetLeaseId, operation };
    const existing = [source.metadata.portableTaskSuccessor, target.metadata.portableTaskPredecessor];
    if (existing.some(saved => saved !== undefined && nativeSha256(saved) !== nativeSha256(claim)) ||
        (existing[0] === undefined) !== (existing[1] === undefined)) return unavailable();
    if (ready && (existing[0] === undefined || ready.taskId !== target.providerLeaseId ||
        ready.operationId !== operation.operationId || ready.targetGeneration !== operation.targetGeneration ||
        ready.status !== "ready")) return unavailable();
    if (!ready && existing[0] === undefined) {
      await tx.update(environmentLeases).set({ metadata: sql`${environmentLeases.metadata} || ${JSON.stringify({ portableTaskSuccessor: claim })}::jsonb` })
        .where(eq(environmentLeases.id, sourceLeaseId));
      await tx.update(environmentLeases).set({ metadata: sql`${environmentLeases.metadata} || ${JSON.stringify({ portableTaskPredecessor: claim })}::jsonb` })
        .where(eq(environmentLeases.id, targetLeaseId));
    } else if (ready && target.metadata.portableTaskOwnershipReady === true &&
        (target.metadata.portableTaskCheckpointUnavailable === true) !== (ready.checkpointUnavailable === true)) {
      return unavailable();
    } else if (ready && target.metadata.portableTaskOwnershipReady !== true) {
      await tx.update(environmentLeases).set({ metadata: sql`${environmentLeases.metadata} || ${JSON.stringify({
        portableTaskOwnershipReady: true, ...(ready.checkpointUnavailable ? { portableTaskCheckpointUnavailable: true }
          : { runnerTaskAccountIdentity: source.metadata.runnerTaskAccountIdentity }),
      })}::jsonb` })
        .where(eq(environmentLeases.id, targetLeaseId));
    }
    return claim;
  });
}

export async function reconcilePluginTaskOwnership(db: Db, input: Parameters<typeof ownershipClaim>[1],
  dispatch: (operation: OwnershipOperation) => Promise<PluginEnvironmentTaskResult>): Promise<OwnershipResult> {
  try {
    const claim = await ownershipClaim(db, input);
    const result = await dispatch(claim.operation);
    if (result.kind !== "ownership" || result.operationId !== claim.operation.operationId ||
        result.targetGeneration !== claim.operation.targetGeneration) return unavailable();
    if (result.status === "ready") await ownershipClaim(db, input, result);
    return result;
  } catch (error) {
    if ((object(object(error).cause).code ?? object(error).code) === "55P03") throw new PluginTaskOwnershipPendingError();
    throw error;
  }
}

export function assertPluginTaskOwnershipDispatch(lease: Lease, operation: OwnershipOperation) {
  const claim = object(lease.metadata?.portableTaskPredecessor);
  if (claim.targetLeaseId !== lease.id || claim.operation === undefined ||
      operation.targetGeneration !== leaseGeneration(lease) ||
      nativeSha256(claim.operation) !== nativeSha256(operation)) return unavailable("dispatch_operation_mismatch");
}

/** Reconcile the declared predecessor before admitting the task on this lease. */
export async function reconcilePluginTaskAdmission(db: Db, lease: Lease,
  dispatch: (operation: OwnershipOperation) => Promise<PluginEnvironmentTaskResult>, signal?: AbortSignal): Promise<void> {
  let sourceLeaseId = lease.metadata?.portableTaskPreviousLeaseId;
  let policy: OwnershipOperation["policy"] = "ordinary";
  if (lease.metadata?.portableTaskPredecessor !== undefined) {
    const claim = object(lease.metadata.portableTaskPredecessor);
    const operation = environmentTaskOperationSchema.safeParse(claim.operation);
    if (!operation.success || operation.data.kind !== "ensure_ownership") return unavailable();
    assertPluginTaskOwnershipDispatch(lease, operation.data);
    sourceLeaseId = claim.sourceLeaseId;
    policy = operation.data.policy;
  }
  if (typeof sourceLeaseId !== "string") return unavailable();
  const request = { companyId: lease.companyId, sourceLeaseId, targetLeaseId: lease.id, policy };
  let backoffMs = 250;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const result = await reconcilePluginTaskOwnership(db, request, dispatch);
      if (result.status === "ready") {
        signal?.throwIfAborted();
        return;
      }
    } catch (error) {
      if (!(error instanceof PluginTaskOwnershipPendingError)) throw error;
    }
    if (!signal) throw new PluginTaskOwnershipPendingError();
    await delay(backoffMs, undefined, { signal });
    backoffMs = Math.min(backoffMs * 2, 5_000);
  }
}

export async function readPortableTaskReseed(db: Db, input: {
  companyId: string;
  runId: string;
  lease: Pick<Lease, "id" | "metadata">;
  description?: PluginTaskDescription;
  runnerTask: (operation: { kind: "describe" }) => Promise<unknown>;
}): Promise<{ description: PluginTaskDescription; reseed: { previousSessionId: string | null } | null } | null> {
  if (!input.lease.metadata?.portableTaskPreviousLeaseId) return null;
  const readCurrent = async () => (await db.select({
    metadata: environmentLeases.metadata, providerLeaseId: environmentLeases.providerLeaseId,
  }).from(environmentLeases).where(and(eq(environmentLeases.id, input.lease.id), eq(environmentLeases.companyId, input.companyId),
    eq(environmentLeases.heartbeatRunId, input.runId))))[0];

  let description = input.description;
  let current = description ? await readCurrent() : undefined;
  if (!description || current?.providerLeaseId !== description.taskId || current.metadata?.portableTaskOwnershipReady !== true) {
    const result = environmentTaskResultSchema.parse(await input.runnerTask({ kind: "describe" }));
    if (result.kind !== "description") throw new Error("Plugin Runner description unavailable");
    description = result;
    current = await readCurrent();
  }
  if (current?.providerLeaseId !== description.taskId || current.metadata?.portableTaskOwnershipReady !== true) return unavailable();
  if (current.metadata.portableTaskCheckpointUnavailable !== true) return { description, reseed: null };

  const predecessor = object(current.metadata.portableTaskPredecessor);
  const identity = object(object(predecessor.operation).identity);
  const sessionId = identity.normalizedSessionId;
  return { description, reseed: { previousSessionId: typeof sessionId === "string" && sessionId.trim() ? sessionId : null } };
}

async function readPortableTaskClaimForLease(
  db: Db,
  companyId: string,
  target: Lease,
  options: { allowRetiredReusableRoot?: boolean } = {},
) {
  if (!target.metadata?.portableTaskPredecessor) return undefined;
  if (target.metadata.portableTaskCheckpointUnavailable === true) return undefined;
  const claim = object(target.metadata.portableTaskPredecessor);
  const operation = environmentTaskOperationSchema.safeParse(claim.operation);
  const validLeaseState = options.allowRetiredReusableRoot
    ? target.status === "expired" && Boolean(target.releasedAt) && target.cleanupStatus === "success" &&
      target.leasePolicy === "reuse_by_environment" && target.metadata.reusableLeaseSuccessor !== undefined
    : target.status === "active" && !target.releasedAt && target.metadata.runnerTaskRetiring !== true &&
      !(target.expiresAt && target.expiresAt.getTime() <= Date.now());
  if (!validLeaseState) return unavailable("claim_lease_state");
  if (target.metadata.portableTaskOwnershipReady !== true) return unavailable("claim_not_ready");
  if (target.metadata.portableTaskSuccessor !== undefined) return unavailable("claim_superseded");
  if (!operation.success || operation.data.kind !== "ensure_ownership" ||
      typeof claim.sourceLeaseId !== "string") return unavailable("claim_operation_invalid");
  assertPluginTaskOwnershipDispatch(target, operation.data);
  const [source] = await db.select().from(environmentLeases).where(and(eq(environmentLeases.companyId, companyId),
    eq(environmentLeases.id, claim.sourceLeaseId)));
  if (!source || source.provider !== target.provider || source.providerLeaseId !== operation.data.sourceTaskId ||
      leaseGeneration(source) !== operation.data.sourceGeneration ||
      nativeSha256(source.metadata?.portableTaskSuccessor ?? null) !== nativeSha256(claim)) return unavailable("claim_source_mismatch");
  return { source, target, operation: operation.data };
}

async function readReadyPortableTaskClaim(db: Db, companyId: string, targetLeaseId: string) {
  const [target] = await db.select().from(environmentLeases).where(and(eq(environmentLeases.companyId, companyId),
    eq(environmentLeases.id, targetLeaseId)));
  if (!target) return undefined;
  return readPortableTaskClaimForLease(db, companyId, target);
}

function matchesAttachedPortableTaskIdentity(
  target: Lease, identity: Record<string, unknown>, runId: string,
) {
  const saved = object(target.metadata?.runnerTaskIdentity);
  const attached = {
    runnerInstanceId: saved.runnerId, environmentLeaseId: saved.leaseId,
    runId: saved.runId, normalizedSessionId: saved.sessionId, turnId: saved.turnId, itemId: saved.itemId,
  };
  return target.heartbeatRunId === runId && identity.runId === runId &&
    Object.entries(attached).every(([key, value]) => typeof value === "string" && value.length > 0 && identity[key] === value);
}

function matchesPortableLineage(source: OwnershipOperation["identity"], identity: Record<string, unknown>) {
  return source.environmentLeaseId === identity.environmentLeaseId && source.runnerInstanceId === identity.runnerInstanceId &&
    source.normalizedSessionId === identity.normalizedSessionId;
}

function assertAttachedTargetLease(
  target: Lease,
  input: { taskId: string; runId: string; identity: Record<string, unknown> },
  options: { requireReusable?: boolean } = {},
) {
  const metadata = target.metadata ?? {};
  if (target.status !== "active" || target.releasedAt) return unavailable("target_lease_inactive");
  if (target.expiresAt && target.expiresAt.getTime() <= Date.now()) return unavailable("target_lease_expired");
  if ((options.requireReusable && target.leasePolicy !== "reuse_by_environment") ||
      !target.provider?.startsWith("plugin:") || metadata.driver !== "plugin" || metadata.runnerTaskLease !== true) {
    return unavailable("target_lease_policy");
  }
  if (target.providerLeaseId !== input.taskId) return unavailable("target_task_mismatch");
  if (target.heartbeatRunId !== input.runId) return unavailable("target_run_mismatch");
  if (options.requireReusable) {
    if (metadata.runnerTaskReused !== true || metadata.runnerTaskDispatched !== true) return unavailable("target_not_reused_dispatch");
  } else if (metadata.runnerTaskDispatched !== true) {
    return unavailable("target_not_dispatched");
  }
  if (metadata.runnerTaskExecutionStopped === true) return unavailable("target_execution_stopped");
  if (metadata.runnerTaskRetiring === true) return unavailable("target_retiring");
  if (metadata.portableTaskSuccessor !== undefined || metadata.reusableLeaseSuccessor !== undefined) {
    return unavailable("target_has_successor");
  }
  if (!matchesAttachedPortableTaskIdentity(target, input.identity, input.runId)) return unavailable("attached_identity_mismatch");
}

const TERMINAL_RUN_STATUSES = ["succeeded", "interrupted", "failed", "cancelled", "timed_out"];

async function assertSameRunResumedRootLineage(
  db: Db,
  target: Lease,
  anchor: Lease,
  resumeFrom: string,
  priorIdentity: { runnerInstanceId: string; environmentLeaseId: string; runId: string; normalizedSessionId: string },
) {
  const [runs, priorRunLeases] = await Promise.all([
    db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, target.companyId),
      inArray(heartbeatRuns.id, [priorIdentity.runId, target.heartbeatRunId!]),
    )),
    db.select().from(environmentLeases).where(and(
      eq(environmentLeases.companyId, target.companyId),
      eq(environmentLeases.heartbeatRunId, priorIdentity.runId),
    )),
  ]);
  const oldRun = runs.find(run => run.id === priorIdentity.runId);
  const targetRun = runs.find(run => run.id === target.heartbeatRunId);
  if (!oldRun || !targetRun || oldRun.id === targetRun.id ||
      !TERMINAL_RUN_STATUSES.includes(oldRun.status) || targetRun.status !== "running" ||
      oldRun.agentId !== targetRun.agentId) {
    return unavailable("resumed_lineage_unverified");
  }
  const candidates = priorRunLeases.filter(lease => {
    const saved = object(lease.metadata?.runnerTaskIdentity);
    return lease.id !== target.id && lease.id !== anchor.id &&
      lease.metadata?.portableTaskSuccessor === undefined &&
      saved.runnerId === priorIdentity.runnerInstanceId && saved.leaseId === priorIdentity.environmentLeaseId &&
      saved.sessionId === priorIdentity.normalizedSessionId && saved.runId === priorIdentity.runId &&
      !priorRunLeases.some(successor =>
        successor.id !== target.id && successor.id !== anchor.id &&
        successor.metadata?.runnerTaskResumeFrom === lease.providerLeaseId);
  });
  if (candidates.length !== 1) return unavailable("resumed_lineage_unverified");
  const old = candidates[0]!;
  if (old.providerLeaseId !== resumeFrom || old.providerLeaseId === target.providerLeaseId ||
      old.metadata?.driver !== "plugin" || target.metadata?.driver !== "plugin" ||
      old.provider !== target.provider ||
      old.metadata?.pluginId !== target.metadata?.pluginId ||
      old.metadata?.driverKey !== target.metadata?.driverKey ||
      old.issueId !== target.issueId || old.executionWorkspaceId !== target.executionWorkspaceId ||
      !old.environmentId || old.environmentId !== target.environmentId) {
    return unavailable("resumed_lineage_unverified");
  }
  const otherLeases = priorRunLeases.filter(lease => lease.id !== target.id && lease.id !== anchor.id);
  if (otherLeases.length === 0 || !otherLeases.every(lease => hasRemoteTerminationReceipt(lease))) {
    return unavailable("resumed_lineage_unverified");
  }
}

async function assertResumedTaskLineage(
  db: Db,
  target: Lease,
  anchor: Lease,
  resumeFrom: string,
  input: { companyId: string; taskId: string; runId: string; identity: Record<string, unknown> },
) {
  if (!target.provider || resumeFrom === target.providerLeaseId) return unavailable("resumed_lineage_unverified");
  const { runnerInstanceId, environmentLeaseId, normalizedSessionId } = input.identity;
  const sources = await db.select({ id: environmentLeases.id, runId: environmentLeases.heartbeatRunId, metadata: environmentLeases.metadata })
    .from(environmentLeases).where(and(
      eq(environmentLeases.companyId, input.companyId),
      eq(environmentLeases.provider, target.provider),
      eq(environmentLeases.providerLeaseId, resumeFrom),
    ));
  const [rival] = await db.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
    eq(environmentLeases.companyId, input.companyId),
    eq(environmentLeases.provider, target.provider),
    eq(environmentLeases.status, "active"),
    sql`${environmentLeases.id} <> ${target.id}`,
    sql`${environmentLeases.heartbeatRunId} is distinct from ${input.runId}`,
    or(
      sql`${environmentLeases.metadata}->>'runnerTaskResumeFrom' = ${resumeFrom}`,
      sql`(${environmentLeases.metadata} ? 'reusableLeasePredecessor' and exists (
        select 1 from environment_leases prev
        where prev.company_id = ${input.companyId}
          and prev.provider = ${target.provider}
          and prev.provider_lease_id = ${environmentLeases.providerLeaseId}
          and prev.id <> ${anchor.id}
          and prev.status = 'expired'
          and prev.metadata ? 'reusableLeaseSuccessor'
          and prev.metadata->>'runnerTaskResumeFrom' = ${resumeFrom}
      ))`,
    ),
  )).limit(1);
  if (rival) return unavailable("resumed_lineage_unverified");
  if (typeof runnerInstanceId !== "string" || typeof environmentLeaseId !== "string" ||
      typeof normalizedSessionId !== "string") return unavailable("resumed_lineage_unverified");
  const owned = sources.filter(row => {
    const saved = object(row.metadata?.runnerTaskIdentity);
    return row.id !== target.id && row.id !== anchor.id && row.metadata?.portableTaskSuccessor === undefined &&
      typeof row.runId === "string" && saved.runId === row.runId && saved.runnerId === runnerInstanceId &&
      saved.leaseId === environmentLeaseId && saved.sessionId === normalizedSessionId;
  });
  const selected = owned.length > 1
    ? await resolveReusableLeaseChainLatest(db, { companyId: input.companyId, provider: target.provider, resumeFrom }, owned)
    : owned;
  if (selected?.length !== 1) return unavailable("resumed_lineage_unverified");
  const priorRunId = selected[0]!.runId as string;
  const priorIdentity = { runnerInstanceId, environmentLeaseId, runId: priorRunId, normalizedSessionId };
  if (anchor.id !== target.id && priorRunId === anchor.heartbeatRunId) {
    return assertSameRunResumedRootLineage(db, target, anchor, resumeFrom, priorIdentity);
  }
  const resumed = await resolvePluginTaskResume(db, {
    companyId: input.companyId, leaseId: target.id, inspectCheckpoint: true, priorIdentity,
  }).catch(() => undefined);
  if (resumed !== resumeFrom) return unavailable("resumed_lineage_unverified");
}

async function assertAttachedReusableLeaseChain(db: Db, target: Lease, input: {
  companyId: string; taskId: string; runId: string; identity: Record<string, unknown>;
}) {
  assertAttachedTargetLease(target, input, { requireReusable: true });
  const history = await db.select().from(environmentLeases).where(and(
    eq(environmentLeases.companyId, input.companyId),
    eq(environmentLeases.provider, target.provider!),
    eq(environmentLeases.providerLeaseId, input.taskId),
  ));
  const predecessors = retiredReusableLeasePredecessors(target, history.filter(row => row.id !== target.id));
  if (!predecessors || predecessors.length === 0) return unavailable("reusable_chain_unverified");
  const origin = predecessors.find(lease => lease.id === input.identity.environmentLeaseId);
  if (origin) {
    const originIdentity = object(origin.metadata?.runnerTaskIdentity);
    if (origin.metadata?.driver !== "plugin" || origin.metadata.runnerTaskLease !== true ||
        originIdentity.runnerId !== input.identity.runnerInstanceId ||
        originIdentity.leaseId !== input.identity.environmentLeaseId ||
        originIdentity.sessionId !== input.identity.normalizedSessionId ||
        originIdentity.runId !== origin.heartbeatRunId) {
      return unavailable("origin_identity_mismatch");
    }
    return;
  }
  const root = predecessors.at(-1);
  if (root?.metadata?.portableTaskPredecessor !== undefined) {
    const claim = await readPortableTaskClaimForLease(db, input.companyId, root, { allowRetiredReusableRoot: true });
    if (claim && matchesPortableLineage(claim.operation.identity, input.identity)) return;
  }
  const rootResumeFrom = root?.metadata?.runnerTaskResumeFrom;
  if (root && root.metadata?.portableTaskPredecessor === undefined && typeof rootResumeFrom === "string") {
    const rootMetadata = root.metadata ?? {};
    const rootIdentity = object(rootMetadata.runnerTaskIdentity);
    if (root.status !== "expired" || !root.releasedAt || root.cleanupStatus !== "success" ||
        root.leasePolicy !== "reuse_by_environment" || rootMetadata.reusableLeaseSuccessor === undefined ||
        !root.provider?.startsWith("plugin:") || rootMetadata.driver !== "plugin" ||
        rootMetadata.runnerTaskLease !== true || rootMetadata.runnerTaskDispatched !== true ||
        rootMetadata.runnerTaskRetiring === true || rootMetadata.portableTaskSuccessor !== undefined ||
        typeof root.heartbeatRunId !== "string" || root.heartbeatRunId === input.runId ||
        rootIdentity.runnerId !== input.identity.runnerInstanceId ||
        rootIdentity.leaseId !== input.identity.environmentLeaseId ||
        rootIdentity.sessionId !== input.identity.normalizedSessionId ||
        rootIdentity.runId !== root.heartbeatRunId) {
      return unavailable("portable_root_unverified");
    }
    return assertResumedTaskLineage(db, target, root, rootResumeFrom, input);
  }
  return unavailable("portable_root_unverified");
}

async function assertAttachedResumedTask(db: Db, target: Lease, resumeFrom: string, input: {
  companyId: string; taskId: string; runId: string; identity: Record<string, unknown>;
}) {
  assertAttachedTargetLease(target, input);
  return assertResumedTaskLineage(db, target, target, resumeFrom, input);
}

async function missingPortableClaimReason(
  db: Db, companyId: string, target: Lease, identity: Record<string, unknown>,
): Promise<PortableTaskOwnershipRefusal> {
  const metadata = target.metadata ?? {};
  if (metadata.portableTaskPredecessor !== undefined) return "portable_checkpoint_unavailable";
  if (metadata.portableTaskPreviousLeaseId !== undefined) return "portable_claim_unready";
  if (metadata.runnerTaskReused === true || metadata.runnerTaskPreviousLeaseId !== undefined) return "reused_lease_receipt_missing";
  const originLeaseId = identity.environmentLeaseId;
  if (typeof originLeaseId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(originLeaseId)) {
    return "portable_claim_missing";
  }
  const [origin] = await db.select({ provider: environmentLeases.provider, providerLeaseId: environmentLeases.providerLeaseId })
    .from(environmentLeases).where(and(eq(environmentLeases.companyId, companyId), eq(environmentLeases.id, originLeaseId)));
  if (!origin) return "portable_claim_missing";
  return origin.provider === target.provider && origin.providerLeaseId === target.providerLeaseId
    ? "portable_claim_missing_same_task" : "portable_claim_missing_other_task";
}

export type RunnerTaskIdentityRecord = {
  runnerId: string;
  leaseId: string;
  runId: string;
  sessionId: string;
  turnId: string;
  itemId: string;
};

/**
 * Map a runner identity object to the raw persisted `runnerTaskIdentity`
 * field shape without enforcing non-empty field validation.
 */
export function formatRunnerTaskIdentityMetadata(
  identity: Record<string, unknown>,
): Record<string, unknown> {
  return {
    runnerId: identity.runnerInstanceId,
    leaseId: identity.environmentLeaseId,
    runId: identity.runId,
    sessionId: identity.normalizedSessionId,
    turnId: identity.turnId,
    itemId: identity.itemId,
  };
}

/**
 * Normalize and validate a runner durable identity into the persisted
 * `runnerTaskIdentity` metadata shape shared across attach updates.
 */
export function buildRunnerTaskIdentityMetadata(
  identity: Record<string, unknown>,
): RunnerTaskIdentityRecord {
  const fields = formatRunnerTaskIdentityMetadata(identity);
  for (const value of Object.values(fields)) {
    if (typeof value !== "string" || value.length === 0) return unavailable();
  }
  return fields as RunnerTaskIdentityRecord;
}

type WarmSyncedLeaseIdentityProof = {
  companyId: string;
  leaseId: string;
  runId: string;
  dispose: () => void;
  signal?: AbortSignal;
  isActive?: () => boolean;
};

export type WarmSyncedLeaseIdentityFilter = {
  companyId?: string;
  leaseId?: string;
  runId?: string;
};

const MAX_WARM_SYNCED_LEASE_IDENTITIES = 256;
const WARM_SYNCED_LEASE_WATCHED_TABLES: ReadonlySet<unknown> = new Set([environmentLeases]);
const warmSyncedLeaseIdentitiesByDb = new WeakMap<Db, Map<string, WarmSyncedLeaseIdentityProof>>();
const activeWarmSyncedLeaseMaps = new Set<Map<string, WarmSyncedLeaseIdentityProof>>();
const warmSyncedLeaseHookedDbs = new WeakSet<object>();
const warmSyncedLeaseCleanupSubscribedDbs = new WeakSet<object>();

function clearAllWarmPreparedLeaseIdentitiesSynced(filter?: WarmSyncedLeaseIdentityFilter): void {
  if (activeWarmSyncedLeaseMaps.size === 0) return;
  for (const entries of [...activeWarmSyncedLeaseMaps]) {
    for (const [key, proof] of entries.entries()) {
      if (filter?.companyId && proof.companyId !== filter.companyId) continue;
      if (filter?.leaseId && proof.leaseId !== filter.leaseId) continue;
      if (filter?.runId && proof.runId !== filter.runId) continue;
      proof.dispose();
      entries.delete(key);
    }
    if (entries.size === 0) {
      activeWarmSyncedLeaseMaps.delete(entries);
    }
  }
}

cacheInvalidationBus.subscribe(
  "environment_leases",
  (event) => {
    clearAllWarmPreparedLeaseIdentitiesSynced(
      event.companyId ? { companyId: event.companyId } : undefined,
    );
  },
  { includeLocal: false },
);

function isCacheableDrizzleDbHandle(db: unknown): db is Db {
  if (!db || typeof db !== "object" || utilTypes.isProxy(db)) return false;
  try {
    if (!Object.isExtensible(db)) return false;
    if (typeof (db as { rollback?: unknown }).rollback === "function") return false;
    if (!Object.prototype.hasOwnProperty.call(db, "$client")) return false;
    const candidate = db as Record<string, unknown>;
    for (const method of ["insert", "update", "delete", "transaction"] as const) {
      const fn = candidate[method];
      if (typeof fn !== "function" || "mock" in fn) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function ensureWarmSyncedLeaseIdentityCacheHooks(db: Db): void {
  if (!isCacheableDrizzleDbHandle(db)) return;
  installDrizzleTableSettlementHooks(db, {
    hookedDbs: warmSyncedLeaseHookedDbs,
    watchedTables: WARM_SYNCED_LEASE_WATCHED_TABLES,
    shouldIgnoreMutation: ({ method }) => method === "insert",
    onSettled: ({ companyId, reason }) => {
      clearAllWarmPreparedLeaseIdentitiesSynced(companyId ? { companyId } : undefined);
      publishCacheInvalidation(
        {
          scope: "environment_leases",
          ...(companyId ? { companyId } : {}),
          ...(reason ? { reason } : {}),
        },
        { skipLocalSubscribers: true },
      );
    },
  });
  if (!warmSyncedLeaseCleanupSubscribedDbs.has(db)) {
    warmSyncedLeaseCleanupSubscribedDbs.add(db);
    try {
      subscribeDatabaseWork(db, DELIVERY_QUEUES.environmentCleanup, () => {
        clearAllWarmPreparedLeaseIdentitiesSynced();
      });
    } catch {
      // Non-work-signal mock/test Db handles rely on Drizzle hooks and explicit clear calls.
    }
  }
}

function warmSyncedLeaseIdentityKey(
  binding: { companyId: string; leaseId: string; runId: string; taskId: string },
  runnerTaskIdentity: Record<string, unknown>,
): string {
  const canonical = JSON.stringify({
    runnerId: runnerTaskIdentity.runnerId,
    leaseId: runnerTaskIdentity.leaseId,
    runId: runnerTaskIdentity.runId,
    sessionId: runnerTaskIdentity.sessionId,
    turnId: runnerTaskIdentity.turnId,
    itemId: runnerTaskIdentity.itemId,
  });
  return `${binding.companyId}:${binding.leaseId}:${binding.runId}:${binding.taskId}:${canonical}`;
}

/**
 * Records a single-use proof that `WARM_ATTACHMENT_PREPARE_FAST_SQL` (or a
 * post-RPC project-auth lease update) has verified active non-retiring lease
 * ownership and persisted `runnerTaskIdentity` for this exact `(companyId,
 * leaseId, runId, taskId)` attach operation. Uses no time-based TTL; cleared on
 * consumption, on `signal` abort, on peer `cache-invalidation` / work-signal
 * broadcasts, and by every `environment_leases` error, stop, release, cleanup,
 * rotation, resume, or retirement writer.
 */
export function noteWarmPreparedLeaseIdentitySynced(
  db: Db,
  binding: { companyId: string; leaseId: string; runId: string; taskId: string },
  runnerTaskIdentity: Record<string, unknown>,
  scope?: {
    signal?: AbortSignal;
    isActive?: () => boolean;
    /** Revoke automatically on the next check phase when used only for an immediate post-RPC handoff. */
    ephemeralHandoff?: boolean;
  },
): void {
  const signal = scope?.signal;
  if (signal?.aborted || (scope?.isActive && !scope.isActive())) return;
  ensureWarmSyncedLeaseIdentityCacheHooks(db);
  let entries = warmSyncedLeaseIdentitiesByDb.get(db);
  if (!entries) {
    entries = new Map();
    warmSyncedLeaseIdentitiesByDb.set(db, entries);
  }
  const key = warmSyncedLeaseIdentityKey(binding, runnerTaskIdentity);
  const existing = entries.get(key);
  if (existing) {
    existing.dispose();
    entries.delete(key);
  } else if (entries.size >= MAX_WARM_SYNCED_LEASE_IDENTITIES) {
    const oldestKey = entries.keys().next().value;
    if (oldestKey !== undefined) {
      entries.get(oldestKey)?.dispose();
      entries.delete(oldestKey);
    }
  }
  let proof!: WarmSyncedLeaseIdentityProof;
  const revoke = () => {
    if (entries?.get(key) === proof) {
      proof.dispose();
      entries.delete(key);
      if (entries.size === 0) activeWarmSyncedLeaseMaps.delete(entries);
    }
  };
  const immediateTimer = scope?.ephemeralHandoff ? setImmediate(revoke) : undefined;
  immediateTimer?.unref?.();
  if (signal) signal.addEventListener("abort", revoke, { once: true });
  proof = {
    companyId: binding.companyId,
    leaseId: binding.leaseId,
    runId: binding.runId,
    signal,
    isActive: scope?.isActive,
    dispose: () => {
      if (immediateTimer) clearImmediate(immediateTimer);
      if (signal) signal.removeEventListener("abort", revoke);
    },
  };
  entries.set(key, proof);
  activeWarmSyncedLeaseMaps.add(entries);
}

export function clearWarmPreparedLeaseIdentitySynced(
  db: Db,
  binding?: WarmSyncedLeaseIdentityFilter,
  options?: { publish?: boolean; reason?: string },
): void {
  void db;
  clearAllWarmPreparedLeaseIdentitiesSynced(binding);
  if (options?.publish) {
    publishCacheInvalidation(
      {
        scope: "environment_leases",
        ...(binding?.companyId ? { companyId: binding.companyId } : {}),
        ...(options.reason ? { reason: options.reason } : {}),
      },
      { skipLocalSubscribers: true },
    );
  }
}

function takeWarmPreparedLeaseIdentitySynced(
  db: Db,
  binding: { companyId: string; leaseId: string; runId: string; taskId: string },
  runnerTaskIdentity: Record<string, unknown>,
): boolean {
  const entries = warmSyncedLeaseIdentitiesByDb.get(db);
  if (!entries) return false;
  const key = warmSyncedLeaseIdentityKey(binding, runnerTaskIdentity);
  const proof = entries.get(key);
  if (!proof) return false;
  proof.dispose();
  entries.delete(key);
  if (entries.size === 0) activeWarmSyncedLeaseMaps.delete(entries);
  return !proof.signal?.aborted && (!proof.isActive || proof.isActive());
}

/**
 * Synchronize active reusable plugin lease ownership metadata when a follow-up
 * or recovered turn attaches on `controlPlaneRegistration`.
 */
export async function syncAttachedPluginTaskLeaseIdentity(
  db: Db,
  binding: {
    companyId: string;
    leaseId: string;
    runId: string;
    taskId: string;
  },
  identity: Record<string, unknown>,
): Promise<void> {
  if (identity.runId !== binding.runId) return;
  const runnerTaskIdentity = buildRunnerTaskIdentityMetadata(identity);
  if (takeWarmPreparedLeaseIdentitySynced(db, binding, runnerTaskIdentity)) {
    return;
  }
  const updated = await db
    .update(environmentLeases)
    .set({
      metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({
        runnerTaskDispatched: true,
        runnerTaskExecutionStopped: false,
        runnerTaskSessionRetained: false,
        runnerTaskIdentity,
      })}::jsonb`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(environmentLeases.id, binding.leaseId),
        eq(environmentLeases.companyId, binding.companyId),
        eq(environmentLeases.providerLeaseId, binding.taskId),
        eq(environmentLeases.heartbeatRunId, binding.runId),
        eq(environmentLeases.status, "active"),
        isNull(environmentLeases.releasedAt),
        sql`(${environmentLeases.provider} like 'plugin:%' or ${environmentLeases.metadata}->>'driver' = 'plugin') and coalesce(${environmentLeases.metadata}->>'runnerTaskRetiring', 'false') <> 'true'`,
      ),
    )
    .returning({ id: environmentLeases.id });
  if (updated.length !== 1) return unavailable();
}

export async function assertAttachedPortableTask(db: Db, input: {
  companyId: string; leaseId: string; taskId: string; runId: string; identity: Record<string, unknown>;
}) {
  const [target] = await db.select().from(environmentLeases).where(and(
    eq(environmentLeases.companyId, input.companyId),
    eq(environmentLeases.id, input.leaseId),
  ));
  if (!target) return unavailable("target_lease_missing");
  if (target.metadata?.reusableLeasePredecessor !== undefined) {
    return assertAttachedReusableLeaseChain(db, target, input);
  }
  const resumeFrom = target.metadata?.runnerTaskResumeFrom;
  if (target.metadata?.portableTaskPredecessor === undefined && typeof resumeFrom === "string") {
    return assertAttachedResumedTask(db, target, resumeFrom, input);
  }
  const claim = await readPortableTaskClaimForLease(db, input.companyId, target);
  if (!claim) return unavailable(await missingPortableClaimReason(db, input.companyId, target, input.identity));
  if (claim.target.providerLeaseId !== input.taskId) return unavailable("target_task_mismatch");
  if (!matchesAttachedPortableTaskIdentity(claim.target, input.identity, input.runId)) return unavailable("attached_identity_mismatch");
  if (!matchesPortableLineage(claim.operation.identity, input.identity)) return unavailable("portable_lineage_mismatch");
}

export async function readyPortableTaskSource(db: Db, companyId: string, targetLeaseId: string, identity: unknown,
  scope: { attachedRunId?: string; selectedSessionId?: string; accountIdentity?: string } = {}) {
  const claim = await readReadyPortableTaskClaim(db, companyId, targetLeaseId);
  if (!claim) return undefined;
  const { source, target, operation } = claim;
  if ("accountIdentity" in scope && (!scope.accountIdentity || source.metadata?.runnerTaskAccountIdentity !== scope.accountIdentity))
    return unavailable();
  const candidate = object(identity);
  const { attachedRunId, selectedSessionId } = scope;
  if (selectedSessionId && selectedSessionId !== operation.identity.normalizedSessionId) {
    if (!attachedRunId || target.heartbeatRunId !== attachedRunId) return unavailable();
    const [admitted] = await db.select({ lease: environmentLeases, unlaunched: unlaunchedPortableTaskLease() })
      .from(environmentLeases).innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, environmentLeases.heartbeatRunId),
        eq(heartbeatRuns.companyId, environmentLeases.companyId)))
      .innerJoin(issues, and(eq(issues.id, environmentLeases.issueId), eq(issues.companyId, environmentLeases.companyId)))
      .where(and(eq(environmentLeases.id, targetLeaseId), eq(environmentLeases.companyId, companyId),
        eq(environmentLeases.providerLeaseId, target.providerLeaseId!),
        sql`${environmentLeases.metadata}->'portableTaskPredecessor' = ${JSON.stringify(target.metadata?.portableTaskPredecessor)}::jsonb`,
        eq(heartbeatRuns.id, attachedRunId), eq(heartbeatRuns.status, "running"),
        sql`${heartbeatRuns.resultJson}->'nativeCancellation' is null`, eq(heartbeatRuns.nativeSessionId, selectedSessionId),
        sql`${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput'->'session'->>'normalizedSessionId' = ${selectedSessionId}`,
        eq(heartbeatRuns.nativeIssueId, issues.id), eq(issues.executionRunId, heartbeatRuns.id),
        eq(issues.assigneeAgentId, heartbeatRuns.agentId), eq(issues.status, "in_progress")));
    if (!admitted) return unavailable();
    if (identity == null && admitted.unlaunched) return undefined;
    if (admitted.lease.metadata?.runnerTaskDispatched === true &&
        candidate.normalizedSessionId === selectedSessionId && candidate.environmentLeaseId === target.id &&
        matchesAttachedPortableTaskIdentity(admitted.lease, candidate, attachedRunId)) return undefined;
    return unavailable();
  }
  if (attachedRunId && target.heartbeatRunId === attachedRunId && candidate.runId === attachedRunId) {
    if (matchesAttachedPortableTaskIdentity(target, candidate, attachedRunId) &&
        matchesPortableLineage(operation.identity, candidate)) return undefined;
    return unavailable();
  }
  if (Object.entries(operation.identity).some(([key, value]) => candidate[key] !== value)) return unavailable();
  return { taskId: operation.sourceTaskId, identity: operation.identity };
}

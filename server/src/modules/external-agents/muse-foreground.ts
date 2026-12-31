import {
  activityLog, agentWakeupRequests as wakes, agents, approvals, companyMemberships, heartbeatRuns,
  issueApprovals, issues, museAgentBindings as bindings, museRunnerAssignments as assignments, type Db,
} from "@paperclipai/db";
import {
  MUSE_TASK_ACCESS_CLIENT_VERSION, type MusePickupEligibility, type MusePickupInput,
  type MusePickupReceipt, type MusePickupSelection,
} from "@paperclipai/shared";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { isCanonicalUuid } from "../../database-id-filter.js";
import { conflict, forbidden, HttpError } from "../../errors.js";
import type { LogActivityInput } from "../../services/activity-log.js";
import { authorizationService, issueReadSqlCondition } from "../../services/authorization.js";
import { budgetServiceInTransaction } from "../../services/budgets.js";
import type { heartbeatService } from "../../services/heartbeat.js";
import { createHeartbeatTimerPolicy, parseHeartbeatPolicy } from "../../services/heartbeat/timer-policy.js";
import { parseIssueExecutionState } from "../../services/issue-execution-policy.js";
import { issueTreeControlService } from "../../services/issue-tree-control.js";
import { assertMuseCurrentAuthority, inspectMuseConnectionCredential, museIdentity } from "../../services/muse-identity.js";
import { nativeRunHasStopRequest } from "../../services/native-runtime/native-tool-receipt-limit.js";
import { externalOperationDigest, nativeSessionCleanupBlock } from "../../vendor/paperclip-runner/index.js";
import { museQueueWaitsByAgent } from "./muse-dispatch.js";

type Scope = Readonly<{
  companyId: string;
  agentId: string;
  operatorId: string;
  source: "session" | "cloud_tenant";
}>;
type Target = Pick<MusePickupSelection, "issueId" | "runId">;
type Run = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;
type Dispatch = Pick<ReturnType<typeof heartbeatService>, "resumeQueuedRunsForAgent">;
const action = "muse.run_pickup";
const unavailable = () => conflict("This task may have changed or started. Refresh its status in Paperclip before requesting pickup.");
const selectionKey = Symbol("operator pickup");

export type SelectedQueuedRun = Readonly<Scope & MusePickupSelection & {
  [selectionKey]: { resource: string; requestedAt: number; wakeId: string; digest: string };
}>;

export function selectedRunMatchesAgent(agent: Agent, selection: SelectedQueuedRun) {
  return !!selection[selectionKey] && agent.id === selection.agentId && agent.companyId === selection.companyId &&
    agent.adapterType === "paperclip_runner" && agent.adapterConfig.provider === "muse" &&
    agent.adapterConfig.museBindingId === selection.bindingId;
}

async function checkScope(db: Db, scope: Scope, resource: string, issueId: string) {
  const { companyId, agentId, operatorId, source } = scope;
  if ((source !== "session" && source !== "cloud_tenant") || !await museIdentity(db).enabled(db)) throw unavailable();
  const operator = { type: "board", source, userId: operatorId, ignoreInstanceAdmin: true } as const;
  const worker = { type: "agent", companyId, agentId, authorizingUserId: operatorId } as const;
  const target = { type: "agent", companyId, agentId } as const;
  const auth = authorizationService(db);
  const [owner] = await db.select({ role: companyMemberships.membershipRole }).from(companyMemberships).where(and(
    eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
    eq(companyMemberships.principalId, operatorId), eq(companyMemberships.status, "active"),
  )).for("share");
  if (owner?.role !== "owner" || !(await auth.decide({ actor: operator, action: "agent:wake", resource: target })).allowed ||
      !(await auth.decide({ actor: operator, action: "agent_config:update", resource: target, scope: { requiresChangeGrant: true } })).allowed) {
    throw forbidden("Only the authorized Muse operator can request pickup.");
  }
  const [agent] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId))).for("share");
  const bindingId = agent?.adapterConfig.museBindingId;
  if (!agent || typeof bindingId !== "string" || !isCanonicalUuid(bindingId)) throw unavailable();
  const [binding] = await db.select().from(bindings).where(and(
    eq(bindings.companyId, companyId), eq(bindings.agentId, agentId), eq(bindings.id, bindingId),
    eq(bindings.operatorId, operatorId), isNull(bindings.revokedAt),
  )).for("share");
  if (!binding?.grantId || binding.clientVersion !== MUSE_TASK_ACCESS_CLIENT_VERSION || !binding.pairedAt ||
      !binding.verifiedReplyAt || !binding.receiverContactAt || binding.status !== "ready") throw unavailable();
  const current = await assertMuseCurrentAuthority(db, binding);
  if (!current.noLifecycleHolds || current.lifecycleState !== "ready" ||
      (await inspectMuseConnectionCredential(db, binding, resource)).state !== "active") throw unavailable();
  const { isOrdinaryMuseTask, issueResource } = await import("./muse-direct.js");
  const [issue] = await db.select().from(issues).where(and(
    eq(issues.companyId, companyId), eq(issues.id, issueId), isNull(issues.hiddenAt), isNull(issues.harnessKind),
    await issueReadSqlCondition(db, worker),
  ));
  if (!issue || !isOrdinaryMuseTask(issue) || issue.assigneeAgentId !== agentId || issue.assigneeUserId ||
      issue.createdByUserId !== operatorId || issue.responsibleUserId !== operatorId) throw unavailable();
  for (const actor of [operator, worker]) {
    const [decision] = await auth.decideReads(actor, [issueResource(issue)], { requireExistingIssues: true });
    if (!decision?.allowed) throw unavailable();
  }
  return { issue, binding, agent };
}

async function readRun(db: Db, scope: Scope, runId: string) {
  const [run] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, scope.companyId),
    eq(heartbeatRuns.agentId, scope.agentId), eq(heartbeatRuns.id, runId)));
  if (!run) throw unavailable();
  return run;
}

async function checkWaiting(db: Db, verified: Awaited<ReturnType<typeof checkScope>>, run: Run) {
  const { issue, binding, agent } = verified;
  const { companyId, agentId, operatorId } = binding;
  const issueId = issue.id;
  if (run.companyId !== companyId || run.agentId !== agentId || run.status !== "queued" || run.startedAt || run.finishedAt ||
      run.retryOfRunId || run.scheduledRetryAt || run.scheduledRetryReason || run.invocationSource !== "assignment" || !run.wakeupRequestId ||
      run.contextSnapshot?.issueId !== issueId || run.contextSnapshot.source !== "issue.create" ||
      run.contextSnapshot.retryOfRunId || (run.responsibleUserId != null && run.responsibleUserId !== operatorId) ||
      (run.contextSnapshot.responsibleUserId != null && run.contextSnapshot.responsibleUserId !== operatorId) ||
      run.contextSnapshot.wakeReason !== "issue_assigned" || run.issueId !== issueId ||
      (run.nativeIssueId && run.nativeIssueId !== issueId) || nativeRunHasStopRequest(run.resultJson) ||
      issue.status !== "todo" || issue.checkoutRunId || parseIssueExecutionState(issue.executionState)?.status === "pending" ||
      (issue.executionRunId !== null && issue.executionRunId !== run.id) || agent.status !== "idle" ||
      (await museQueueWaitsByAgent(db, companyId, [agent], new Date())).get(agentId) !== "silent") throw unavailable();
  const [wake, extra] = await db.select().from(wakes).where(and(eq(wakes.companyId, companyId), eq(wakes.runId, run.id))).limit(2);
  if (!wake || extra || wake.id !== run.wakeupRequestId || wake.agentId !== agentId || wake.status !== "queued" ||
      wake.claimedAt || wake.finishedAt || wake.requestedByActorType !== "user" || wake.requestedByActorId !== operatorId ||
      wake.payload?.issueId !== issueId || wake.payload.mutation !== "create" || wake.coalescedCount ||
      wake.source !== "assignment" || wake.reason !== "issue_assigned") throw unavailable();
  const [prior] = await db.select({ id: assignments.id }).from(assignments).where(and(
    eq(assignments.companyId, companyId), eq(assignments.runId, run.id),
  )).limit(1);
  const [review] = await db.select({ id: approvals.id }).from(issueApprovals).innerJoin(approvals, and(
    eq(approvals.companyId, issueApprovals.companyId), eq(approvals.id, issueApprovals.approvalId),
  )).where(and(eq(issueApprovals.companyId, companyId), eq(issueApprovals.issueId, issueId),
    inArray(approvals.status, ["pending", "revision_requested"]))).limit(1);
  const { listIssueDependencyReadinessMap } = await import("../../services/issues.js");
  if (prior || review || nativeSessionCleanupBlock({ companyId, issueId }) ||
      (await listIssueDependencyReadinessMap(db, companyId, [issueId])).get(issueId)?.unresolvedBlockerCount !== 0 ||
      await issueTreeControlService(db).getActivePauseHoldGate(companyId, issueId) ||
      await createHeartbeatTimerPolicy(db).getHeartbeatDailyCapBlock(agent, parseHeartbeatPolicy(agent), { excludeRunId: run.id }) ||
      await budgetServiceInTransaction(db).getInvocationBlock(companyId, agentId, { issueId, projectId: issue.projectId })) throw unavailable();
  return {
    wakeId: wake.id,
    selection: {
      issueId, runId: run.id, bindingId: binding.id, generation: binding.generation, expectedRevision: binding.revision,
      expectedIssueUpdatedAt: issue.updatedAt.toISOString(), expectedRunUpdatedAt: run.updatedAt.toISOString(),
    },
  };
}

export async function musePickupEligibility(db: Db, scope: Scope, resource: string, target: Target): Promise<MusePickupEligibility> {
  try {
    const verified = await checkScope(db, scope, resource, target.issueId);
    const { selection } = await checkWaiting(db, verified, await readRun(db, scope, target.runId));
    return { selection, taskTitle: verified.issue.title, taskIdentifier: verified.issue.identifier };
  } catch (error) {
    if (error instanceof HttpError && [403, 409].includes(error.status)) return { selection: null };
    throw error;
  }
}

const selectionDigest = (selection: MusePickupSelection) => externalOperationDigest("tool", { musePickup: selection });

export async function requestMusePickup(db: Db, scope: Scope, resource: string, input: MusePickupInput,
  dispatcher?: Dispatch): Promise<MusePickupReceipt> {
  const { companyId, agentId, operatorId } = scope;
  const { confirm, ...selection } = input;
  if (confirm !== true) throw unavailable();
  const requestedAt = Date.now();
  const digest = selectionDigest(selection);
  const { runId, issueId } = selection;
  const receipt = { runId, status: "submitted" } as const;
  const recorded = async () => {
    const [row] = await db.select({ details: activityLog.details }).from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.runId, runId), eq(activityLog.action, action),
      eq(activityLog.entityType, "heartbeat_run"), eq(activityLog.actorType, "user"), eq(activityLog.actorId, operatorId),
      eq(activityLog.entityId, runId),
    )).limit(1);
    if (row && row.details?.digest !== digest) throw unavailable();
    return !!row;
  };
  const verify = async () => {
    const verified = await checkScope(db, scope, resource, issueId);
    if (verified.binding.id !== input.bindingId || verified.binding.generation !== input.generation) throw unavailable();
    return verified;
  };
  const verified = await verify();
  if (await recorded()) return receipt;
  const waiting = await checkWaiting(db, verified, await readRun(db, scope, runId)).catch(async error => {
    if (!(error instanceof HttpError) || error.status !== 409 || !await recorded()) throw error;
    await verify();
    return null;
  });
  if (!waiting) return receipt;
  const { wakeId, selection: current } = waiting;
  if (selectionDigest(current) !== digest) throw unavailable();
  const queue = dispatcher ?? (await import("../../services/heartbeat.js")).heartbeatService(db);
  const selected: SelectedQueuedRun = Object.freeze({
    ...scope, ...selection, [selectionKey]: { resource, requestedAt, digest, wakeId },
  });
  await queue.resumeQueuedRunsForAgent(companyId, agentId, selected);
  await verify();
  if (!await recorded()) throw unavailable();
  return receipt;
}

export async function authorizeSelectedClaim(tx: Db, run: Run, pick: SelectedQueuedRun) {
  if (!pick[selectionKey]) return null;
  const { companyId, operatorId, runId, issueId, bindingId, generation } = pick;
  const { resource, requestedAt, digest, wakeId } = pick[selectionKey];
  if (run.wakeupRequestId !== wakeId || run.id !== runId) return null;
  try {
    const verified = await checkScope(tx, pick, resource, issueId);
    const { selection } = await checkWaiting(tx, verified, run);
    if (selectionDigest(selection) !== digest || Date.now() - requestedAt > 30_000 || Date.now() < requestedAt) return null;
    const activity: LogActivityInput = {
      companyId, actorType: "user", actorId: operatorId, action, entityType: "heartbeat_run",
      entityId: runId, runId, issueId, details: { bindingId, generation, issueId, digest },
    };
    return { activity, projectId: verified.issue.projectId };
  } catch (error) {
    if (error instanceof HttpError) return null;
    throw error;
  }
}

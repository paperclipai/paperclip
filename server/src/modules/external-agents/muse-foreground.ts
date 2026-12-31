import {
  activityLog, agentWakeupRequests as wakes, agents, approvals, companyMemberships, heartbeatRuns,
  issueApprovals, issues, museAgentBindings as bindings, museRunnerAssignments as assignments, type Db,
} from "@paperclipai/db";
import { MUSE_TASK_ACCESS_CLIENT_VERSION } from "@paperclipai/shared";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { conflict, forbidden, HttpError } from "../../errors.js";
import { logActivity, publishActivity, type ActivityPublication } from "../../services/activity-log.js";
import { authorizationService, issueReadSqlCondition } from "../../services/authorization.js";
import { budgetServiceInTransaction } from "../../services/budgets.js";
import { issueTreeControlService } from "../../services/issue-tree-control.js";
import { assertMuseCurrentAuthority, inspectMuseConnectionCredential, museIdentity } from "../../services/muse-identity.js";
import { nativeRunHasStopRequest } from "../../services/native-runtime/native-tool-receipt-limit.js";
import { externalOperationDigest } from "../../vendor/paperclip-runner/index.js";
import { isOrdinaryMuseTask, issueResource } from "./muse-direct.js";
import { museQueueWaitsByAgent } from "./muse-dispatch.js";

export const musePickupSchema = z.object({
  bindingId: z.uuid(), generation: z.number().int().positive(), expectedRevision: z.number().int().positive(),
  issueId: z.uuid(), runId: z.uuid(), expectedIssueUpdatedAt: z.iso.datetime(), expectedRunUpdatedAt: z.iso.datetime(),
  confirm: z.literal(true),
}).strict();

type Selection = Readonly<z.infer<typeof musePickupSchema> & {
  companyId: string; agentId: string; operatorId: string; resource: string; requestedAt: number;
}>;
type Run = typeof heartbeatRuns.$inferSelect;
const action = "muse.run_pickup";
const unavailable = () => conflict("This queued task is unavailable for manual pickup. Refresh its status in Paperclip.");

async function checkScope(db: Db, pick: Selection) {
  const { companyId, agentId, operatorId, issueId, bindingId, generation } = pick;
  const operator = { type: "board", source: "session", userId: operatorId, ignoreInstanceAdmin: true } as const;
  const worker = { type: "agent", companyId, agentId, authorizingUserId: operatorId } as const;
  const resource = { type: "agent", companyId, agentId } as const;
  const auth = authorizationService(db);
  if (!(await museIdentity(db).enabled())) throw unavailable();
  const [owner] = await db.select({ role: companyMemberships.membershipRole }).from(companyMemberships).where(and(
    eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
    eq(companyMemberships.principalId, operatorId), eq(companyMemberships.status, "active"),
  )).for("share");
  if (owner?.role !== "owner" || !(await auth.decide({ actor: operator, action: "agent:wake", resource })).allowed ||
      !(await auth.decide({ actor: operator, action: "agent_config:update", resource, scope: { requiresChangeGrant: true } })).allowed) {
    throw forbidden("Only the authorized Muse operator can request pickup.");
  }
  const [agent] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId))).for("share");
  if (!agent || agent.adapterConfig.museBindingId !== bindingId) throw unavailable();
  const [binding] = await db.select().from(bindings).where(and(
    eq(bindings.companyId, companyId), eq(bindings.agentId, agentId), eq(bindings.id, bindingId),
    eq(bindings.operatorId, operatorId), eq(bindings.generation, generation), isNull(bindings.revokedAt),
  )).for("share");
  if (!binding?.grantId || binding.clientVersion !== MUSE_TASK_ACCESS_CLIENT_VERSION || !binding.pairedAt ||
      !binding.verifiedReplyAt || !binding.receiverContactAt || binding.status !== "ready") throw unavailable();
  const current = await assertMuseCurrentAuthority(db, binding);
  if (!current.noLifecycleHolds || current.lifecycleState !== "ready" ||
      (await inspectMuseConnectionCredential(db, binding, pick.resource)).state !== "active") throw unavailable();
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

async function checkWaiting(db: Db, pick: Selection, run: Run, scope: Awaited<ReturnType<typeof checkScope>>) {
  const { companyId, agentId, issueId, operatorId, runId } = pick;
  const { issue, binding, agent } = scope;
  if (binding.revision !== pick.expectedRevision || run.id !== runId || run.companyId !== companyId || run.agentId !== agentId ||
      run.status !== "queued" || run.startedAt || run.finishedAt || run.retryOfRunId || run.scheduledRetryAt ||
      run.invocationSource !== "assignment" || !run.wakeupRequestId || run.contextSnapshot?.issueId !== issueId || run.contextSnapshot.source !== "issue.create" ||
      run.contextSnapshot.wakeReason !== "issue_assigned" ||
      (run.issueId && run.issueId !== issueId) || (run.nativeIssueId && run.nativeIssueId !== issueId) ||
      nativeRunHasStopRequest(run.resultJson) || run.updatedAt.toISOString() !== pick.expectedRunUpdatedAt ||
      issue.updatedAt.toISOString() !== pick.expectedIssueUpdatedAt || issue.status !== "todo" || issue.checkoutRunId ||
      (issue.executionRunId !== null && issue.executionRunId !== runId)) throw unavailable();
  if (agent.status !== "idle" ||
      (await museQueueWaitsByAgent(db, companyId, [agent], new Date())).get(agentId) !== "silent") throw unavailable();
  const [wake] = await db.select().from(wakes).where(and(eq(wakes.companyId, companyId), eq(wakes.agentId, agentId),
    eq(wakes.id, run.wakeupRequestId), eq(wakes.runId, runId)));
  if (!wake || wake.status !== "queued" || wake.requestedByActorType !== "user" || wake.requestedByActorId !== operatorId ||
      wake.payload?.issueId !== issueId || wake.payload.mutation !== "create" || wake.coalescedCount || wake.source !== "assignment" || wake.reason !== "issue_assigned") throw unavailable();
  const [prior] = await db.select({ id: assignments.id }).from(assignments).where(and(
    eq(assignments.companyId, companyId), eq(assignments.runId, runId),
  )).limit(1);
  const [review] = await db.select({ id: approvals.id }).from(issueApprovals).innerJoin(approvals, and(
    eq(approvals.companyId, issueApprovals.companyId), eq(approvals.id, issueApprovals.approvalId),
  )).where(and(eq(issueApprovals.companyId, companyId), eq(issueApprovals.issueId, issueId),
    inArray(approvals.status, ["pending", "revision_requested"]))).limit(1);
  if (prior || review || await issueTreeControlService(db).getActivePauseHoldGate(companyId, issueId) ||
      await budgetServiceInTransaction(db).getInvocationBlock(companyId, agentId, { issueId, projectId: issue.projectId }) ||
      Date.now() - pick.requestedAt > 30_000 || Date.now() < pick.requestedAt) throw unavailable();
}

export async function requestMusePickup(db: Db, scope: { companyId: string; agentId: string; operatorId: string },
  resource: string, input: z.infer<typeof musePickupSchema>) {
  const pick = Object.freeze({ ...input, ...scope, resource, requestedAt: Date.now() });
  const { companyId, agentId, operatorId, runId } = pick;
  const digest = externalOperationDigest("tool", { musePickup: input });
  const receipt = { runId, status: "submitted" };
  const recorded = async () => {
    const [row] = await db.select({ details: activityLog.details }).from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.runId, runId), eq(activityLog.action, action),
      eq(activityLog.entityType, "heartbeat_run"), eq(activityLog.actorType, "user"), eq(activityLog.actorId, operatorId), eq(activityLog.entityId, runId),
    )).limit(1);
    if (row && row.details?.digest !== digest) throw unavailable();
    return !!row;
  };
  const verified = await checkScope(db, pick);
  if (await recorded()) return receipt;
  const [queued] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId),
    eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.id, runId)));
  if (!queued) throw unavailable();
  await checkWaiting(db, pick, queued, verified);
  const publications: ActivityPublication[] = [];
  const { heartbeatService } = await import("../../services/heartbeat.js");
  const selection = Object.freeze({ ...pick, wakeId: queued.wakeupRequestId!, digest, publications });
  await heartbeatService(db).resumeQueuedRunsForAgent(companyId, agentId, selection);
  if (!await recorded()) throw unavailable();
  publications.forEach(publishActivity);
  return receipt;
}

export type SelectedQueuedRun = Selection & Readonly<{
  wakeId: string;
  digest: string;
  publications: ActivityPublication[];
}>;

export async function authorizeSelectedClaim(tx: Db, run: Run, pick: SelectedQueuedRun) {
  const { companyId, operatorId, runId, issueId, bindingId, generation, digest } = pick;
  if (run.wakeupRequestId !== pick.wakeId || pick.confirm !== true) return false;
  try {
    await checkWaiting(tx, pick, run, await checkScope(tx, pick));
  } catch (error) {
    if (error instanceof HttpError) return false;
    throw error;
  }
  await logActivity(tx, { companyId, actorType: "user", actorId: operatorId, action, entityType: "heartbeat_run",
    entityId: runId, runId, issueId, details: { bindingId, generation, issueId, digest } }, pick.publications);
  return true;
}

import { and, desc, eq, inArray, isNull, notInArray, ne, or, sql } from "drizzle-orm";
import { agents, agentWakeupRequests, approvals, environmentLeases, heartbeatRuns,
  issueApprovals, issueRelations, issueThreadInteractions, issues, nativeRunFinalizations,
  type Db } from "@paperclipai/db";
import { evaluateWait, parseWait, type WaitBlocker } from "./resolved-wait.js";
import { getExecutionBlocker } from "./execution-blocker.js";
import { isAutomaticRecoverySuppressedByPauseHold } from "./recovery/pause-hold-guard.js";

export const RESOLVED_WAIT_REASON = "resolved_wait";
// This is called again under the admission issue-row lock. Caller-provided
// context, owner and idempotency keys never establish eligibility.
export async function readResolvedWait(db: Db, companyId: string, issueId: string, expectedRunId?: string) {
  const [issue] = await db.select().from(issues).where(and(
    eq(issues.companyId, companyId), eq(issues.id, issueId)));
  if (!issue || issue.status !== "blocked" || !issue.assigneeAgentId || issue.conversationAgentId) return null;
  const text = [issue.description, issue.unblockDescriptor?.action].filter(Boolean).join("\n");
  const parsed = parseWait(text);
  const native = await db.select({ id: issues.id, companyId: issues.companyId, status: issues.status })
    .from(issueRelations).innerJoin(issues, eq(issues.id, issueRelations.issueId)).where(and(
      eq(issueRelations.companyId, companyId), eq(issueRelations.relatedIssueId, issueId),
      eq(issueRelations.type, "blocks"), eq(issues.companyId, companyId)));
  const named = parsed.blockerIdentifiers.length ? await db.select({ id: issues.id,
    companyId: issues.companyId, status: issues.status, identifier: issues.identifier })
    .from(issues).where(and(eq(issues.companyId, companyId), inArray(issues.identifier, parsed.blockerIdentifiers))) : [];
  if (named.length !== parsed.blockerIdentifiers.length) return null;
  const blockers: WaitBlocker[] = [
    ...native.map(b => ({...b, source: "native" as const})),
    ...named.filter(b => !native.some(n => n.id === b.id)).map(b => ({...b, source: "text" as const})),
  ];
  if (blockers.some(b => !["done", "cancelled"].includes(b.status))) return null;
  // Keep referenced rows stable while the caller's admission transaction commits.
  if (blockers.length) {
    const locked = await db.select({ id: issues.id, status: issues.status }).from(issues).where(and(
      eq(issues.companyId, companyId), inArray(issues.id, blockers.map(b => b.id))))
      .orderBy(issues.id).for("share");
    for (const b of blockers) b.status = locked.find(r => r.id === b.id)?.status ?? "unknown";
  }
  const [owner] = await db.select({ status: agents.status }).from(agents).where(and(
    eq(agents.id, issue.assigneeAgentId), eq(agents.companyId, companyId)));
  const [approval] = await db.select({ id: approvals.id }).from(issueApprovals)
    .innerJoin(approvals, eq(approvals.id, issueApprovals.approvalId)).where(and(
      eq(issueApprovals.companyId, companyId), eq(issueApprovals.issueId, issueId),
      eq(approvals.companyId, companyId), inArray(approvals.status, ["pending", "revision_requested"]))).limit(1);
  const [interaction] = await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.issueId, issueId),
    eq(issueThreadInteractions.status, "pending"))).limit(1);
  const runScope = and(eq(heartbeatRuns.companyId, companyId), expectedRunId ? ne(heartbeatRuns.id, expectedRunId) : undefined, or(eq(heartbeatRuns.nativeIssueId, issueId),
    sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`));
  const [active] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(runScope,
    inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]))).limit(1);
  const [latest] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
    .where(runScope).orderBy(desc(heartbeatRuns.createdAt)).limit(1);
  const [finalization] = await db.select({ id: nativeRunFinalizations.runId }).from(nativeRunFinalizations).where(and(
    eq(nativeRunFinalizations.companyId, companyId), eq(nativeRunFinalizations.issueId, issueId),
    or(sql`${nativeRunFinalizations.leaseOwner} is not null`,
      notInArray(nativeRunFinalizations.phase, ["committed", "applied"])))).limit(1);
  const [lease] = await db.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
    eq(environmentLeases.companyId, companyId), eq(environmentLeases.issueId, issueId),
    or(and(isNull(environmentLeases.releasedAt),
      sql`not coalesce(${environmentLeases.status} = 'retained' and ${environmentLeases.leasePolicy} = 'reuse_by_environment' and ${environmentLeases.cleanupStatus} = 'success', false)`),
      eq(environmentLeases.status, "pending_cleanup"), eq(environmentLeases.cleanupStatus, "failed")))).limit(1);
  const evaluated = evaluateWait({ companyId, issueId, ownerId: issue.assigneeAgentId,
    blockedEpoch: issue.blockedTransitionAt?.toISOString() ?? null, status: issue.status, blockers,
    waitUntil: parsed.waitUntil, waitComplete: parsed.complete || (native.length > 0 && !text.trim()),
    stopped: latest?.status === "cancelled" || await isAutomaticRecoverySuppressedByPauseHold(db, companyId, issueId),
    ownerInvokable: Boolean(owner && ["idle", "running", "active"].includes(owner.status)),
    activeExecution: Boolean(active || (issue.executionRunId && issue.executionRunId !== expectedRunId)), pendingApproval: Boolean(approval),
    pendingHumanInput: Boolean(interaction), pendingFinalization: Boolean(finalization || lease),
    unresolvedEffects: Boolean(await getExecutionBlocker(db, companyId, issueId)), gatesVerified: true,
  }, Date.now());
  return evaluated.eligible ? { key: `resolved_wait:state:${issueId}:${evaluated.key}`,
    ownerId: issue.assigneeAgentId, blockerIssueIds: blockers.map(b => b.id) } : null;
}

// Only successful admissions count. Ineligible/skipped attempts remain retryable.
export async function hasResolvedWaitReceipt(db: Db, companyId: string, issueId: string, key: string) {
  const [receipt] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.reason, RESOLVED_WAIT_REASON),
    eq(agentWakeupRequests.idempotencyKey, key), sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
    sql`${agentWakeupRequests.runId} is not null`)).limit(1);
  return Boolean(receipt);
}

// A persisted, system-authored receipt and fresh facts are both required at claim.
export async function verifyResolvedWaitRun(db: Db, run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "contextSnapshot" | "wakeupRequestId">, issueId: string) {
  if (run.contextSnapshot?.wakeReason !== RESOLVED_WAIT_REASON || !run.wakeupRequestId) return false;
  return db.transaction(async tx => {
    await tx.execute(sql`select id from issues where id = ${issueId} and company_id = ${run.companyId} for update`);
    const wait = await readResolvedWait(tx as unknown as Db, run.companyId, issueId, run.id);
    if (!wait || wait.ownerId !== run.agentId) return false;
    const [receipt] = await tx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, run.companyId), eq(agentWakeupRequests.id, run.wakeupRequestId!),
      eq(agentWakeupRequests.runId, run.id), eq(agentWakeupRequests.agentId, run.agentId),
      eq(agentWakeupRequests.reason, RESOLVED_WAIT_REASON), eq(agentWakeupRequests.idempotencyKey, wait.key),
      eq(agentWakeupRequests.requestedByActorType, "system"),
      eq(agentWakeupRequests.requestedByActorId, "issue_graph_liveness_backstop"),
      ne(agentWakeupRequests.status, "cancelled")));
    return Boolean(receipt);
  });
}

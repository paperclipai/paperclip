import { and, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, issues, routineRuns, type Db } from "@paperclipai/db";

export interface InstallSuitePolicy { companyId: string; routineId: string; triggerId: string; }

// Deployment policy comes from configuration; an absent or invalid policy
// leaves all stock routine behavior unchanged.
export function parseInstallSuitePolicy(value: string | undefined): InstallSuitePolicy | null {
  if (!value) return null;
  try {
    const policy = JSON.parse(value);
    const keys = ["companyId", "routineId", "triggerId"] as const;
    return policy && typeof policy === "object" && !Array.isArray(policy) &&
      Object.keys(policy).length === keys.length && keys.every(key =>
        typeof policy[key] === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(policy[key]))
      ? policy : null;
  } catch { return null; }
}

export function isInstallSuiteEvent(input: { companyId: string; routineId: string; triggerId: string | null;
  source: string; idempotencyKey?: string | null; payload: Record<string, unknown> | null }, policy: InstallSuitePolicy | null) {
  const p = input.payload;
  return policy !== null && input.companyId === policy.companyId && input.routineId === policy.routineId &&
    input.triggerId === policy.triggerId && input.source === "webhook" && p !== null &&
    typeof p.installId === "string" && /^ci-\d+-\d+$/.test(p.installId) &&
    input.idempotencyKey === p.installId &&
    typeof p.commit === "string" && /^[0-9a-f]{40}$/.test(p.commit) &&
    typeof p.imageDigest === "string" && /^sha256:[0-9a-f]{64}$/.test(p.imageDigest);
}

// Called while routine admission owns the routine row. Lock issue before run,
// matching the normal start path; a run that won that race retains its findings.
// Nothing is deleted and active execution is never cancelled.
export async function supersedeUnstartedInstallSuites(db: Db, newest: typeof routineRuns.$inferSelect, policy: InstallSuitePolicy | null) {
  if (!policy || !isInstallSuiteEvent({ ...newest, payload: newest.triggerPayload }, policy)) return 0;
  const older = await db.select().from(routineRuns).where(and(
    eq(routineRuns.companyId, newest.companyId), eq(routineRuns.routineId, newest.routineId),
    eq(routineRuns.triggerId, policy.triggerId), ne(routineRuns.id, newest.id),
    eq(routineRuns.status, "issue_created"), lte(routineRuns.createdAt, newest.createdAt)));
  let count = 0;
  for (const previous of older) {
    if (!previous.linkedIssueId || !isInstallSuiteEvent({ ...previous, payload: previous.triggerPayload }, policy)) continue;
    const [issue] = await db.select().from(issues).where(and(
      eq(issues.companyId, newest.companyId), eq(issues.id, previous.linkedIssueId),
      eq(issues.originRunId, previous.id), eq(issues.originKind, "routine_execution"),
      inArray(issues.status, ["todo", "backlog", "in_progress"]))).for("update");
    if (!issue || issue.checkoutRunId) continue;
    const runs = await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, newest.companyId), or(eq(heartbeatRuns.nativeIssueId, issue.id),
        sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id}`))).orderBy(heartbeatRuns.id).for("update");
    if (runs.some(r => r.startedAt !== null || r.status !== "queued")) continue;
    const now = new Date();
    for (const run of runs) {
      await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: now, updatedAt: now,
        executionStage: "settled", errorCode: "routine_install_superseded",
        error: `Superseded before start by install suite ${newest.id}`,
        resultJson: { ...(run.resultJson ?? {}), supersededByRoutineRunId: newest.id, providerDispatched: false },
      }).where(and(eq(heartbeatRuns.companyId, newest.companyId), eq(heartbeatRuns.id, run.id),
        eq(heartbeatRuns.status, "queued"), isNull(heartbeatRuns.startedAt)));
      if (run.wakeupRequestId) await db.update(agentWakeupRequests).set({status: "skipped", finishedAt: now,
        updatedAt: now, error: "Superseded install suite before start"}).where(and(
          eq(agentWakeupRequests.id, run.wakeupRequestId), eq(agentWakeupRequests.companyId, newest.companyId)));
    }
    await db.update(issues).set({ status: "cancelled", statusVersion: sql`${issues.statusVersion} + 1`,
      cancelledAt: now, updatedAt: now, executionRunId: null, executionAgentNameKey: null, executionLockedAt: null,
    }).where(and(eq(issues.id, issue.id), eq(issues.companyId, newest.companyId)));
    await db.update(routineRuns).set({status: "skipped", completedAt: now, updatedAt: now,
      failureReason: `Superseded before start by ${newest.id}` }).where(eq(routineRuns.id, previous.id));
    count += 1;
  }
  return count;
}

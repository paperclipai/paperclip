import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { agents, heartbeatRuns, issues, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { evaluateAgentInvokabilityFromDb } from "../agent-invokability.js";
import { issueService } from "../issues.js";
import { isAutomaticRecoverySuppressedByPauseHold } from "../recovery/pause-hold-guard.js";
import { readRunCancellation } from "../run-cancellation.js";
import { getNativeReviewAssignment } from "./native-review-participant.js";
import { appendHeartbeatRunEvent } from "../heartbeat-run-events.js";
import { normalizeAgentNameKey } from "../agent-name-key.js";
import { isCompletedOnboardingHandoffWake } from "../chat-completion-delivery.js";
import { isAuthorizedIssueTimerWake } from "../issue-timers.js";
import { NATIVE_SESSION_RESUMPTION_ISSUE_STATUSES } from "./native-session-resumption-statuses.js";

/**
 * Verifies whether a native run on a completed (`done`) task belongs to an
 * authorized post-completion wake (a live scheduled/fired task timer or a
 * completed onboarding handoff report) owned by the current assignee.
 * Never authorizes `cancelled` tasks.
 */
export async function isAuthorizedDoneTaskNativeRun(db: Db, input: {
  companyId: string;
  issueId: string;
  issueStatus: string;
  issueAssigneeAgentId: string | null;
  agentId: string;
  contextSnapshot: unknown;
}): Promise<boolean> {
  if (input.issueStatus !== "done" || input.issueAssigneeAgentId !== input.agentId) {
    return false;
  }
  const contextSnapshot =
    input.contextSnapshot &&
    typeof input.contextSnapshot === "object" &&
    !Array.isArray(input.contextSnapshot)
      ? (input.contextSnapshot as Record<string, unknown>)
      : null;
  if (!contextSnapshot) return false;
  const reason =
    typeof contextSnapshot.wakeReason === "string" && contextSnapshot.wakeReason.trim().length > 0
      ? contextSnapshot.wakeReason.trim()
      : null;
  if (!reason) return false;
  return (
    await isAuthorizedIssueTimerWake(db, {
      companyId: input.companyId,
      issueId: input.issueId,
      agentId: input.agentId,
      reason,
      contextSnapshot,
    }) ||
    await isCompletedOnboardingHandoffWake(db, {
      companyId: input.companyId,
      issueId: input.issueId,
      agentId: input.agentId,
      reason,
      contextSnapshot,
    })
  );
}

export async function restoreNativeSessionExecution(db: Db, input: {
  issue: Pick<typeof issues.$inferSelect, "id" | "executionRunId">;
  run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId">;
  agentName: string;
  now: Date;
}) {
  const { issue, run, now } = input;
  const restored = await db.update(issues).set({ executionRunId: run.id,
    executionAgentNameKey: normalizeAgentNameKey(input.agentName), executionLockedAt: now, updatedAt: now,
  }).where(and(eq(issues.id, issue.id), eq(issues.companyId, run.companyId),
    or(isNull(issues.executionRunId), eq(issues.executionRunId, run.id)),
  )).returning({ id: issues.id });
  if (!restored.length) throw new Error("native_session_execution_binding_changed");
  if (issue.executionRunId !== run.id) await appendHeartbeatRunEvent(db, {
    companyId: run.companyId, runId: run.id, agentId: run.agentId,
    eventType: "native.recovery.execution_reclaimed", stream: "system", level: "info",
    message: "Reclaimed the original task execution for native session recovery.", payload: { issueId: issue.id },
  });
}

function nativeSessionResumptionStopped(run: typeof heartbeatRuns.$inferSelect,
  coordinator: typeof nativeRunFinalizations.$inferSelect) {
  const cancellation = readRunCancellation(run.resultJson);
  const nativeCancellation = run.resultJson?.nativeCancellation as { scope?: unknown; dispatchState?: unknown } | undefined;
  return (cancellation?.source === "operator" && cancellation.expected) ||
    (["run", "issue"].includes(String(nativeCancellation?.scope)) &&
      ["pending", "acknowledged"].includes(String(nativeCancellation?.dispatchState))) ||
    typeof coordinator.failureDetail?.successorRunId === "string";
}

export async function readNativeSessionResumptionAgent(db: Db, input: {
  issue: Pick<typeof issues.$inferSelect, "id" | "companyId" | "status" | "executionRunId" | "checkoutRunId" | "assigneeAgentId">;
  run: typeof heartbeatRuns.$inferSelect;
  coordinator: typeof nativeRunFinalizations.$inferSelect;
}) {
  const { issue, run, coordinator } = input;
  if (issue.companyId !== run.companyId || issue.id !== run.nativeIssueId ||
      coordinator.companyId !== run.companyId || coordinator.issueId !== issue.id || coordinator.runId !== run.id ||
      (issue.executionRunId && issue.executionRunId !== run.id) ||
      (issue.checkoutRunId && issue.checkoutRunId !== run.id)) return null;
  const statusAllowed =
    (NATIVE_SESSION_RESUMPTION_ISSUE_STATUSES as readonly string[]).includes(issue.status) ||
    await isAuthorizedDoneTaskNativeRun(db, {
      companyId: run.companyId,
      issueId: issue.id,
      issueStatus: issue.status,
      issueAssigneeAgentId: issue.assigneeAgentId,
      agentId: run.agentId,
      contextSnapshot: run.contextSnapshot,
    });
  if (!statusAllowed) return null;
  const [agent] = await db.select().from(agents).where(and(
    eq(agents.companyId, run.companyId), eq(agents.id, run.agentId),
  )).limit(1);
  if (!agent || !(await evaluateAgentInvokabilityFromDb(db, agent)).invokable) return null;
  if (issue.assigneeAgentId !== run.agentId && !await getNativeReviewAssignment(db, {
    companyId: run.companyId, issueId: issue.id, agentId: run.agentId, contextSnapshot: run.contextSnapshot,
  })) return null;
  if (await isAutomaticRecoverySuppressedByPauseHold(db, run.companyId, issue.id)) return null;
  if (!(await issueService(db).getDependencyReadiness(issue.id, db)).isDependencyReady) return null;
  const [competing] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), ne(heartbeatRuns.id, run.id),
    inArray(heartbeatRuns.status, issue.executionRunId === run.id
      ? ["running", "scheduled_retry"] : ["queued", "running", "scheduled_retry"]),
    or(eq(heartbeatRuns.issueId, issue.id), eq(heartbeatRuns.nativeIssueId, issue.id),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id}`),
  )).limit(1);
  if (competing) return null;
  if (nativeSessionResumptionStopped(run, coordinator)) return null;
  return agent;
}

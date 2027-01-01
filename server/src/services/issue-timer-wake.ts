import { agentWakeupRequests, issues, issueTimers, type Db, type IssueTimerRow } from "@paperclipai/db";
import { and, eq, ne, sql } from "drizzle-orm";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Queue admission accepts one non-skipped wake per timer firing under this key. */
export const ISSUE_TIMER_WAKE_INDEX = "agent_wakeup_requests_issue_timer_due_uq";
export const ISSUE_TIMER_WAKE_KEY_PREFIX = "issue-timer:";
export const ISSUE_TIMER_WAKE_REASON = "issue_timer_due";

export function buildTimerWakeIdempotencyKey(timerId: string, fireAt: Date): string {
  return `${ISSUE_TIMER_WAKE_KEY_PREFIX}${timerId}:${fireAt.toISOString()}`;
}

export async function hasDurableTimerWakeReceipt(
  conn: Pick<Db, "select">,
  companyId: string,
  timer: Pick<IssueTimerRow, "id" | "issueId" | "fireAt">,
): Promise<boolean> {
  const wakeIdempotencyKey = buildTimerWakeIdempotencyKey(timer.id, timer.fireAt);
  const [existing] = await conn
    .select({ id: agentWakeupRequests.id })
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.companyId, companyId),
        eq(agentWakeupRequests.reason, ISSUE_TIMER_WAKE_REASON),
        eq(agentWakeupRequests.idempotencyKey, wakeIdempotencyKey),
        ne(agentWakeupRequests.status, "skipped"),
        sql`${agentWakeupRequests.payload} ->> 'issueId' = ${timer.issueId}`,
        sql`${agentWakeupRequests.payload} ->> 'timerId' = ${timer.id}`,
      ),
    )
    .limit(1);
  return Boolean(existing);
}

/**
 * Verifies that a wake or queued run is a genuine timer delivery for a completed
 * (`done`) task assigned to the target agent. Never revives `cancelled` tasks or
 * cancelled timers.
 */
export async function isAuthorizedIssueTimerWake(
  conn: Pick<Db, "select">,
  input: {
    companyId: string;
    issueId: string;
    agentId: string;
    reason: string | null;
    contextSnapshot: Record<string, unknown>;
  },
): Promise<boolean> {
  if (input.reason !== ISSUE_TIMER_WAKE_REASON) return false;
  const taskTimer =
    input.contextSnapshot.taskTimer &&
    typeof input.contextSnapshot.taskTimer === "object" &&
    !Array.isArray(input.contextSnapshot.taskTimer)
      ? (input.contextSnapshot.taskTimer as Record<string, unknown>)
      : null;
  const timerId = typeof taskTimer?.timerId === "string" ? taskTimer.timerId.trim() : "";
  if (!UUID_RE.test(timerId)) return false;

  const [row] = await conn
    .select({
      timerId: issueTimers.id,
      timerStatus: issueTimers.status,
      fireAt: issueTimers.fireAt,
      wakeRequestedAt: issueTimers.wakeRequestedAt,
      firedAt: issueTimers.firedAt,
      issueStatus: issues.status,
      assigneeAgentId: issues.assigneeAgentId,
    })
    .from(issueTimers)
    .innerJoin(
      issues,
      and(eq(issues.id, issueTimers.issueId), eq(issues.companyId, issueTimers.companyId)),
    )
    .where(
      and(
        eq(issueTimers.id, timerId),
        eq(issueTimers.companyId, input.companyId),
        eq(issueTimers.issueId, input.issueId),
      ),
    )
    .limit(1);

  if (!row) return false;
  if (row.issueStatus !== "done" || row.assigneeAgentId !== input.agentId) return false;
  if (row.timerStatus !== "scheduled" && row.timerStatus !== "fired") return false;
  if (row.wakeRequestedAt === null && row.firedAt === null) return false;
  if (typeof taskTimer?.fireAt === "string" && row.fireAt.toISOString() !== taskTimer.fireAt) {
    return false;
  }
  return true;
}

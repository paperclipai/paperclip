import { agentWakeupRequests, heartbeatRuns, type Db } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";

type Run = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "issueId" | "retryOfRunId"
  | "processLossRetryCount" | "scheduledRetryAttempt" | "continuationAttempt">;

export function attemptClass(run: Run, recovering: boolean) {
  if (recovering || run.processLossRetryCount > 0) return "recovery";
  if (run.retryOfRunId || run.scheduledRetryAttempt > 0) return "retry";
  return run.continuationAttempt > 0 ? "unknown" : "original";
}

type Admission = { id: string; stamp: string };
type Origin = { actor: string | null; coalesced: number; retry: string | null; continuation: number };

export function classifyInput(originId: string, origin: Origin | undefined, [first, second]: Admission[]) {
  if (!origin || origin.retry || origin.continuation || origin.coalesced !== 0 ||
      (origin.actor !== "user" && origin.actor !== "agent") ||
      !first || first.stamp === second?.stamp) return "unknown";
  return first.id === originId ? "first" : "follow_up";
}

export async function readRunInputClass(db: Db, run: Run) {
  if (!run.issueId) return "unknown";
  const originId = run.retryOfRunId ?? run.id;
  const sameTask = and(eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.issueId, run.issueId));
  // Use the existing company/issue/created index across the whole task.
  // Preserve database timestamp precision and avoid guessing order on ties.
  const earliest = db.select({
    id: heartbeatRuns.id, stamp: sql<string>`extract(epoch from ${heartbeatRuns.createdAt})`.as("stamp"),
  }).from(heartbeatRuns).where(sameTask).orderBy(heartbeatRuns.createdAt).limit(2).as("earliest");
  const rows = await db.select({
    id: earliest.id, stamp: earliest.stamp,
    actor: agentWakeupRequests.requestedByActorType, coalesced: agentWakeupRequests.coalescedCount,
    retry: heartbeatRuns.retryOfRunId, continuation: heartbeatRuns.continuationAttempt,
  }).from(heartbeatRuns).innerJoin(agentWakeupRequests, and(
    eq(agentWakeupRequests.companyId, run.companyId), eq(agentWakeupRequests.id, heartbeatRuns.wakeupRequestId),
  )).crossJoin(earliest).where(and(sameTask, eq(heartbeatRuns.id, originId))).orderBy(earliest.stamp);
  return classifyInput(originId, rows[0], rows);
}

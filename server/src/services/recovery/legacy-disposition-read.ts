import { activityLog, heartbeatRuns, type Db } from "@paperclipai/db";
import { and, asc, desc, eq, getTableColumns, sql } from "drizzle-orm";
import { recoveryRunResultColumn } from "./run-result-read.js";

export async function readLegacyDispositionSource(
  db: Db,
  scope: { companyId: string; issueId: string; runId: string },
) {
  const where = and(eq(heartbeatRuns.id, scope.runId), eq(heartbeatRuns.companyId, scope.companyId));
  const [native] = await db.select({
    issueId: sql<unknown>`${heartbeatRuns.contextSnapshot}->'issueId'`,
    taskId: sql<unknown>`${heartbeatRuns.contextSnapshot}->'taskId'`,
  }).from(heartbeatRuns).where(and(where, eq(heartbeatRuns.runtimeMode, "native"))).limit(1);
  if (native) {
    const bound = [native.issueId, native.taskId]
      .map(value => typeof value === "string" && value.trim().length > 0 ? value : null).find(Boolean) ?? null;
    return { kind: "skip" as const, decision: {
      kind: "skip" as const, reason: bound === scope.issueId ? "native_finalization" : "invalid_issue_binding",
    } };
  }
  const status = sql<string>`coalesce(${activityLog.details}->'changes'->'status'->>'to', ${activityLog.details}->>'status')`;
  const [latestStatus] = await db.select({ status }).from(activityLog).where(and(
    eq(activityLog.companyId, scope.companyId),
    eq(activityLog.entityType, "issue"),
    eq(activityLog.entityId, scope.issueId),
    eq(activityLog.runId, scope.runId),
    eq(activityLog.action, "issue.updated"),
    sql`${status} is not null`,
  )).orderBy(desc(activityLog.createdAt), asc(sql`${status} = 'done'`)).limit(1);
  if (latestStatus?.status === "done") return { kind: "skip" as const, decision: { kind: "skip" as const, reason: "recorded_disposition" } };
  const [run] = await db.select({ ...getTableColumns(heartbeatRuns), resultJson: recoveryRunResultColumn })
    .from(heartbeatRuns).where(where).limit(1);
  return { kind: "full" as const, run };
}

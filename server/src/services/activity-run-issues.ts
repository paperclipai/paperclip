import { and, eq, inArray, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, heartbeatRuns, issues } from "@paperclipai/db";
import { visibleIssueCondition } from "./issue-visibility.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type KnownRunForIssues = {
  companyId: string;
  issueId: string | null;
};

export async function queryIssuesForRun(
  db: Db,
  runId: string,
  readCondition: SQL<boolean>,
  knownRun?: KnownRunForIssues,
) {
  const run = knownRun
    ? knownRun
    : await db
        .select({
          companyId: heartbeatRuns.companyId,
          issueId: heartbeatRuns.issueId,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null);
  if (!run) return [];

  const activityIssueRows = await db
    .selectDistinct({ entityId: activityLog.entityId })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.companyId, run.companyId),
        eq(activityLog.runId, runId),
        eq(activityLog.entityType, "issue"),
      ),
    );

  const activityIssueIds = new Set<string>();
  for (const row of activityIssueRows) {
    if (UUID_PATTERN.test(row.entityId)) {
      activityIssueIds.add(row.entityId.toLowerCase());
    }
  }

  const contextIssueId =
    run.issueId && UUID_PATTERN.test(run.issueId)
      ? run.issueId.toLowerCase()
      : null;

  const candidateIds =
    contextIssueId && !activityIssueIds.has(contextIssueId)
      ? [contextIssueId, ...activityIssueIds]
      : [...activityIssueIds];

  if (candidateIds.length === 0) return [];

  const matchedIssues = await db
    .select({
      issueId: issues.id,
      identifier: issues.identifier,
      title: issues.title,
      status: issues.status,
      priority: issues.priority,
    })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, run.companyId),
        inArray(issues.id, candidateIds),
        visibleIssueCondition(),
        readCondition,
      ),
    )
    .orderBy(issues.id);

  if (!contextIssueId || activityIssueIds.has(contextIssueId)) {
    return matchedIssues;
  }

  const contextIndex = matchedIssues.findIndex(
    (issue) => issue.issueId.toLowerCase() === contextIssueId,
  );
  if (contextIndex <= 0) {
    return matchedIssues;
  }

  const [contextIssue] = matchedIssues.splice(contextIndex, 1);
  return [contextIssue!, ...matchedIssues];
}

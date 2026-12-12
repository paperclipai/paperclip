import { and, asc, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, agents, heartbeatRuns, issues } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";

type IssueRow = typeof issues.$inferSelect;
type HeartbeatRunRow = typeof heartbeatRuns.$inferSelect;
type CreationSourceRun = Pick<HeartbeatRunRow, "id" | "companyId" | "agentId" | "scopeKind" | "nativeIssueId" | "issueId"> & {
  contextSnapshot: { issueId: unknown; taskId: unknown; taskKey: unknown; paperclipIssue: { id: unknown } } | null;
};

/** The task that created another task, and the run that did so when one did. */
export interface IssueCreationSourceRecord {
  run: CreationSourceRun | null;
  sourceIssue: IssueRow;
}

const CREATION_ACTIVITY_ACTIONS = ["issue.created", "issue.child_created"];

/** The route supplies a fresh UUID; a different returned issue is reused. */
export function childCreatedByRequest(proposedIssueId: string, returnedIssueId: string) {
  return proposedIssueId === returnedIssueId;
}

export type RunBoundIssueInput = Pick<HeartbeatRunRow, "contextSnapshot"> &
  Partial<Pick<HeartbeatRunRow, "nativeIssueId" | "issueId">>;

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * The issue a heartbeat run is bound to: native run identity first, then the
 * run's issue scope, then the persisted legacy task context. Returns a UUID or
 * an issue identifier such as `PAP-168`; the caller resolves identifiers.
 *
 * Pass `{ includeTaskKey: false }` when the caller requires an issue ID field
 * and must not fall back to generic `contextSnapshot.taskKey` values (which can
 * hold non-issue session keys such as `lifecycle:...` or human issue keys).
 */
export function runBoundIssueReference(
  run: RunBoundIssueInput,
  options?: { includeTaskKey?: boolean },
): string | null {
  const context = run.contextSnapshot && typeof run.contextSnapshot === "object" && !Array.isArray(run.contextSnapshot)
    ? (run.contextSnapshot as Record<string, unknown>)
    : null;
  const paperclipIssue = context?.paperclipIssue && typeof context.paperclipIssue === "object" && !Array.isArray(context.paperclipIssue)
    ? (context.paperclipIssue as Record<string, unknown>)
    : null;
  return (
    readNonEmptyString(run.nativeIssueId) ??
    readNonEmptyString(run.issueId) ??
    readNonEmptyString(context?.issueId) ??
    readNonEmptyString(context?.taskId) ??
    readNonEmptyString(paperclipIssue?.id) ??
    (options?.includeTaskKey === false ? null : readNonEmptyString(context?.taskKey))
  );
}

/**
 * Bounded SQL projection of `heartbeat_runs.context_snapshot` matching
 * `runBoundIssueReference` without loading large run payloads.
 */
export function runBoundIssueContextSnapshotProjection(options: { includeTaskKey: false }): SQL<Record<string, unknown> | null>;
export function runBoundIssueContextSnapshotProjection(options?: { includeTaskKey?: true }): SQL<CreationSourceRun["contextSnapshot"]>;
export function runBoundIssueContextSnapshotProjection(options?: { includeTaskKey?: boolean }) {
  return options?.includeTaskKey === false
    ? sql<Record<string, unknown> | null>`case
        when coalesce(${heartbeatRuns.nativeIssueId}, ${heartbeatRuns.issueId}) is not null then null
        else jsonb_build_object(
          'issueId', ${heartbeatRuns.contextSnapshot}->'issueId',
          'taskId', ${heartbeatRuns.contextSnapshot}->'taskId',
          'paperclipIssue', jsonb_build_object('id', ${heartbeatRuns.contextSnapshot}->'paperclipIssue'->'id')
        ) end`
    : sql<CreationSourceRun["contextSnapshot"]>`case
        when coalesce(${heartbeatRuns.nativeIssueId}, ${heartbeatRuns.issueId}) is not null then null
        else jsonb_build_object(
          'issueId', ${heartbeatRuns.contextSnapshot}->'issueId',
          'taskId', ${heartbeatRuns.contextSnapshot}->'taskId',
          'taskKey', ${heartbeatRuns.contextSnapshot}->'taskKey',
          'paperclipIssue', jsonb_build_object('id', ${heartbeatRuns.contextSnapshot}->'paperclipIssue'->'id')
        ) end`;
}

/** Loads the run's bound issue within the run's company, or null. */
export async function loadRunBoundIssue(
  db: Db,
  run: Pick<HeartbeatRunRow, "companyId" | "nativeIssueId" | "issueId" | "contextSnapshot">,
): Promise<IssueRow | null> {
  const reference = runBoundIssueReference(run);
  if (!reference) return null;
  const condition = isUuidLike(reference)
    ? eq(issues.id, reference)
    : eq(issues.identifier, reference);
  const [issue] = await db
    .select()
    .from(issues)
    .where(and(condition, eq(issues.companyId, run.companyId)))
    .limit(1);
  return issue ?? null;
}

/**
 * Resolves the task from which an issue was created. The recorded
 * `origin_issue_id` wins; otherwise the task the origin run (or, for historical
 * rows, the run on the creation activity) was executing. Company-scoped; a run
 * or source task from another company never resolves. Does not check viewer
 * access.
 */
export async function resolveIssueCreationSource(
  db: Db,
  issue: Pick<IssueRow, "id" | "companyId" | "originRunId"> & { originIssueId?: string | null },
): Promise<IssueCreationSourceRecord | null> {
  const run = await loadIssueCreationRun(db, issue);
  if (issue.originIssueId && issue.originIssueId !== issue.id) {
    const [sourceIssue] = await db
      .select()
      .from(issues)
      .where(and(eq(issues.id, issue.originIssueId), eq(issues.companyId, issue.companyId)))
      .limit(1);
    if (sourceIssue) return { run, sourceIssue };
  }
  if (!run) return null;
  const sourceIssue = await loadRunBoundIssue(db, run);
  if (!sourceIssue || sourceIssue.id === issue.id) return null;
  return { run, sourceIssue };
}

async function loadIssueCreationRun(
  db: Db,
  issue: Pick<IssueRow, "id" | "companyId" | "originRunId">,
): Promise<CreationSourceRun | null> {
  let runId = issue.originRunId;
  if (!runId) {
    const [creation] = await db
      .select({ runId: activityLog.runId })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, issue.companyId),
        eq(activityLog.entityType, "issue"),
        eq(activityLog.entityId, issue.id),
        inArray(activityLog.action, CREATION_ACTIVITY_ACTIONS),
        isNotNull(activityLog.runId),
      ))
      .orderBy(asc(activityLog.createdAt))
      .limit(1);
    runId = creation?.runId ?? null;
  }
  if (!runId || !isUuidLike(runId)) return null;
  const [run] = await db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      scopeKind: heartbeatRuns.scopeKind,
      nativeIssueId: heartbeatRuns.nativeIssueId,
      issueId: heartbeatRuns.issueId,
      contextSnapshot: runBoundIssueContextSnapshotProjection(),
    })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, issue.companyId)))
    .limit(1);
  return run ?? null;
}

/** Company-scoped agent summary for a creation source. */
export async function loadCreationSourceAgent(
  db: Db,
  companyId: string,
  agentId: string,
): Promise<{ id: string; name: string } | null> {
  const [agent] = await db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)))
    .limit(1);
  return agent ?? null;
}

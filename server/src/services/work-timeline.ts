import { withAgentAppearance } from "@paperclipai/shared";
import { and, eq, gte, inArray, isNull, lte, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  agents,
  approvals,
  authUsers,
  issueApprovals,
  issueComments,
  issues,
  issueThreadInteractions,
} from "@paperclipai/db";
import { executionIssueCondition } from "./issue-visibility.js";
import {
  activeTimelineUser,
  collectNonRunCandidateIssueIds,
  extractRunCandidateIssueIds,
  loadDistinctRunCandidateIssueIds,
  loadOverlappingRunSummaries,
  loadOverlappingRuns,
  loadRunsByIds,
  loadRunUsageByIds,
  loadScopedActivityFacts,
  loadScopedApprovals,
  loadScopedInteractions,
  loadStraddlingRunIds,
  type OverlappingRunRow,
  type OverlappingRunSummary,
  type OverlappingRunSummaryResult,
  type RunUsageScalars,
} from "./work-timeline-sql.js";

// DTO types are shared with the UI via @paperclipai/shared so both sides consume
// one contract. Re-exported here for back-compat with existing server imports.
import type {
  TimelineActorType,
  WorkTimelineActor,
  WorkTimelineSpan,
  WorkTimelineEvent,
  WorkTimelineEdge,
  WorkTimelineResult,
} from "@paperclipai/shared";

export type {
  TimelineActorType,
  TimelineEventKind,
  TimelineEdgeKind,
  WorkTimelineActor,
  WorkTimelineSpan,
  WorkTimelineEvent,
  WorkTimelineEdge,
  WorkTimelineResult,
} from "@paperclipai/shared";

export interface WorkTimelineQuery {
  companyId: string;
  from?: Date;
  to?: Date;
  userId?: string;
  goalId?: string;
  projectId?: string;
  issueId?: string;
  limit?: number;
  offset?: number;
  readCondition?: SQL;
  canReadIssue?: (issue: WorkTimelineIssueAccessInput) => Promise<boolean>;
}

export interface WorkTimelineIssueAccessInput {
  id: string;
  companyId: string;
  projectId: string | null;
  parentId: string | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  status: string;
}

type IssueRow = {
  id: string;
  companyId: string;
  projectId: string | null;
  goalId: string | null;
  parentId: string | null;
  identifier: string | null;
  title: string | null;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  status: string;
  createdAt: Date;
};

type RunUsage = NonNullable<WorkTimelineSpan["usage"]>;

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;
const MAX_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;
const DEFAULT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SOURCE_ROWS = 5_000;
const ACL_FILTER_CONCURRENCY = 16;
const QUERY_CONCURRENCY = 4;

async function runBounded<const T extends readonly (() => Promise<unknown>)[]>(
  tasks: T,
  concurrency = QUERY_CONCURRENCY,
): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  const results = new Array<unknown>(tasks.length);
  let nextIndex = 0;
  let failed = false;
  const workerCount = Math.min(concurrency, tasks.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!failed && nextIndex < tasks.length) {
        const current = nextIndex++;
        try {
          results[current] = await tasks[current]!();
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }),
  );
  return results as { [K in keyof T]: Awaited<ReturnType<T[K]>> };
}

function actorId(type: TimelineActorType, id: string) {
  return `${type}:${id}`;
}

function normalizeLimit(value: number | undefined) {
  if (!Number.isFinite(value)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(value ?? DEFAULT_LIMIT)));
}

function normalizeOffset(value: number | undefined) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value ?? 0));
}

export function normalizeTimelineWindow(input: { from?: Date; to?: Date }, now = new Date()) {
  const rawTo = input.to ?? now;
  const to = rawTo.getTime() > now.getTime() ? now : rawTo;
  const requestedFrom = input.from ?? new Date(to.getTime() - DEFAULT_WINDOW_MS);
  let from = requestedFrom;
  let capped = false;
  if (to.getTime() - from.getTime() > MAX_WINDOW_MS) {
    from = new Date(to.getTime() - MAX_WINDOW_MS);
    capped = true;
  }
  if (from.getTime() > to.getTime()) {
    from = new Date(to.getTime() - DEFAULT_WINDOW_MS);
    capped = true;
  }
  return { from, to, capped };
}

function dateIso(value: Date | null | undefined) {
  return value ? value.toISOString() : null;
}

function readNumber(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function readNonNegativeInt(value: string | null) {
  const parsed = readNumber(value);
  return parsed != null ? Math.max(0, Math.floor(parsed)) : 0;
}

function normalizeRunUsageScalars(usage: RunUsageScalars): RunUsage | null {
  const inputTokens = readNonNegativeInt(usage.usageInputTokens);
  const cachedInputTokens = readNonNegativeInt(usage.usageCachedInputTokens);
  const outputTokens = readNonNegativeInt(usage.usageOutputTokens);
  const totalTokens = inputTokens + cachedInputTokens + outputTokens;
  return totalTokens > 0 ? { inputTokens, cachedInputTokens, outputTokens, totalTokens } : null;
}

function maybeUuidList(ids: Iterable<string>) {
  return Array.from(new Set(Array.from(ids).filter((id) => id.length > 0)));
}

export function workTimelineService(db: Db, options?: { maxSourceRows?: number }) {
  const maxSourceRows = options?.maxSourceRows ?? MAX_SOURCE_ROWS;
  async function filterReadableIssues(
    rows: IssueRow[],
    canReadIssue: NonNullable<WorkTimelineQuery["canReadIssue"]> | undefined,
  ) {
    if (!canReadIssue) return rows;

    const allowedRows: IssueRow[] = [];
    for (let index = 0; index < rows.length; index += ACL_FILTER_CONCURRENCY) {
      const batch = rows.slice(index, index + ACL_FILTER_CONCURRENCY);
      const decisions = await Promise.all(batch.map(async (issue) => ({
        issue,
        allowed: await canReadIssue({
          id: issue.id,
          companyId: issue.companyId,
          projectId: issue.projectId,
          parentId: issue.parentId,
          assigneeAgentId: issue.assigneeAgentId,
          assigneeUserId: issue.assigneeUserId,
          status: issue.status,
        }),
      })));
      for (const decision of decisions) {
        if (decision.allowed) allowedRows.push(decision.issue);
      }
    }
    return allowedRows;
  }

  async function loadIssues(input: WorkTimelineQuery, issueIds: string[]) {
    if (issueIds.length === 0) return [];
    return db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        projectId: issues.projectId,
        goalId: issues.goalId,
        parentId: issues.parentId,
        identifier: issues.identifier,
        title: issues.title,
        createdByAgentId: issues.createdByAgentId,
        createdByUserId: issues.createdByUserId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        status: issues.status,
        createdAt: issues.createdAt,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, input.companyId),
          executionIssueCondition(),
          inArray(issues.id, issueIds),
          input.readCondition,
          input.goalId ? eq(issues.goalId, input.goalId) : undefined,
          input.projectId ? eq(issues.projectId, input.projectId) : undefined,
          input.issueId ? eq(issues.id, input.issueId) : undefined,
        ),
      );
  }

  async function applyUserLens(input: WorkTimelineQuery, rows: IssueRow[], from: Date, to: Date) {
    if (!input.userId) return rows;

    const byId = new Map(rows.map((issue) => [issue.id, issue]));
    const selected = new Set<string>();
    for (const issue of rows) {
      if (issue.createdByUserId === input.userId || issue.assigneeUserId === input.userId) selected.add(issue.id);
    }

    const [commentRows, approvalRows, interactionRows, activityRows] = await runBounded([
      () =>
        db
          .select({ issueId: issueComments.issueId })
          .from(issueComments)
          .where(
            and(
              eq(issueComments.companyId, input.companyId),
              eq(issueComments.authorUserId, input.userId!),
              isNull(issueComments.deletedAt),
              gte(issueComments.createdAt, from),
              lte(issueComments.createdAt, to),
            ),
          ),
      () =>
        db
          .select({ issueId: issueApprovals.issueId })
          .from(issueApprovals)
          .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
          .where(
            and(
              eq(issueApprovals.companyId, input.companyId),
              eq(approvals.decidedByUserId, input.userId!),
              gte(approvals.decidedAt, from),
              lte(approvals.decidedAt, to),
            ),
          ),
      () =>
        db
          .select({ issueId: issueThreadInteractions.issueId })
          .from(issueThreadInteractions)
          .where(
            and(
              eq(issueThreadInteractions.companyId, input.companyId),
              eq(issueThreadInteractions.resolvedByUserId, input.userId!),
              gte(issueThreadInteractions.resolvedAt, from),
              lte(issueThreadInteractions.resolvedAt, to),
            ),
          ),
      () =>
        db
          .select({ issueId: activityLog.entityId })
          .from(activityLog)
          .where(
            and(
              eq(activityLog.companyId, input.companyId),
              eq(activityLog.actorType, "user"),
              eq(activityLog.actorId, input.userId!),
              eq(activityLog.entityType, "issue"),
              gte(activityLog.createdAt, from),
              lte(activityLog.createdAt, to),
            ),
          ),
    ]);

    for (const row of [...commentRows, ...approvalRows, ...interactionRows, ...activityRows]) {
      selected.add(row.issueId);
    }

    let changed = true;
    while (changed) {
      changed = false;
      for (const issue of rows) {
        if (issue.parentId && selected.has(issue.parentId) && !selected.has(issue.id)) {
          selected.add(issue.id);
          changed = true;
        }
      }
    }

    return rows.filter((issue) => selected.has(issue.id) || byId.get(issue.parentId ?? "") && selected.has(issue.parentId ?? ""));
  }

  async function loadActorMaps(companyId: string, actorIds: Set<string>) {
    const agentIds = Array.from(actorIds)
      .filter((id) => id.startsWith("agent:"))
      .map((id) => id.slice("agent:".length));
    const userIds = Array.from(actorIds)
      .filter((id) => id.startsWith("user:"))
      .map((id) => id.slice("user:".length));

    const [agentRows, userRows] = await Promise.all([
      agentIds.length > 0
        ? db
          .select({ id: agents.id, name: agents.name, icon: agents.icon, appearance: agents.appearance })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), inArray(agents.id, maybeUuidList(agentIds))))
        : [],
      userIds.length > 0
        ? db
          .select({ id: authUsers.id, name: authUsers.name, image: authUsers.image })
          .from(authUsers)
          .where(and(inArray(authUsers.id, maybeUuidList(userIds)), activeTimelineUser(companyId, sql`${authUsers.id}`)))
        : [],
    ]);

    return {
      agents: new Map(agentRows.map((agent) => [agent.id, agent])),
      users: new Map(userRows.map((user) => [user.id, user])),
    };
  }

  function actorForIssueCreator(issue: IssueRow) {
    if (issue.createdByAgentId) return actorId("agent", issue.createdByAgentId);
    if (issue.createdByUserId) return actorId("user", issue.createdByUserId);
    return actorId("system", "system");
  }

  async function getTimeline(input: WorkTimelineQuery): Promise<WorkTimelineResult> {
    const { from, to, capped } = normalizeTimelineWindow(input);
    const limit = normalizeLimit(input.limit);
    const offset = normalizeOffset(input.offset);

    let candidateIssueIds: string[];
    let prefetchedRuns: OverlappingRunSummaryResult | null = null;
    if (input.issueId) {
      candidateIssueIds = [input.issueId];
    } else {
      const [nonRunIds, overlappingRuns] = await runBounded([
        () => collectNonRunCandidateIssueIds(db, input, from, to, maxSourceRows),
        () => loadOverlappingRunSummaries(db, input.companyId, from, to, maxSourceRows),
      ] as const);
      prefetchedRuns = overlappingRuns;
      const runCandidateIds = overlappingRuns.truncated
        ? await loadDistinctRunCandidateIssueIds(db, input.companyId, from, to, maxSourceRows)
        : extractRunCandidateIssueIds(overlappingRuns.rows, maxSourceRows);
      candidateIssueIds = maybeUuidList([...nonRunIds, ...runCandidateIds]);
    }

    const loadedIssues = await loadIssues(input, candidateIssueIds);
    const userScopedIssues = await applyUserLens(input, loadedIssues, from, to);
    const accessibleIssues = await filterReadableIssues(userScopedIssues, input.canReadIssue);
    const sortedIssues = accessibleIssues.sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime());
    const pagedIssues = sortedIssues.slice(offset, offset + limit);
    const issueById = new Map(sortedIssues.map((issue) => [issue.id, issue]));
    const readableIssueIds = pagedIssues.map((issue) => issue.id);

    if (readableIssueIds.length === 0) {
      return {
        actors: [],
        spans: [],
        events: [],
        edges: [],
        pagination: { limit, offset, totalIssues: sortedIssues.length, hasMore: offset + limit < sortedIssues.length },
        window: { from: from.toISOString(), to: to.toISOString(), capped },
      };
    }

    const actorIds = new Set<string>();
    const events: WorkTimelineEvent[] = [];
    const edges: WorkTimelineEdge[] = [];

    for (const issue of pagedIssues) {
      const creatorActorId = actorForIssueCreator(issue);
      actorIds.add(creatorActorId);
      events.push({
        actorId: creatorActorId,
        kind: "created",
        issueId: issue.id,
        at: issue.createdAt.toISOString(),
      });
    }

    const queryStraddlingPairs = (straddlingRunIds: string[]) =>
      straddlingRunIds.length > 0
        ? db
          .select({ runId: activityLog.runId, issueId: activityLog.entityId })
          .from(activityLog)
          .where(
            and(
              eq(activityLog.companyId, input.companyId),
              eq(activityLog.entityType, "issue"),
              sql`${activityLog.runId} = any(${sql.param(straddlingRunIds)}::uuid[])`,
              inArray(activityLog.entityId, readableIssueIds),
            ),
          )
          .groupBy(activityLog.runId, activityLog.entityId)
        : Promise.resolve([]);

    const queryComments = () =>
      db
        .select({
          issueId: issueComments.issueId,
          authorAgentId: issueComments.authorAgentId,
          authorUserId: issueComments.authorUserId,
          createdAt: issueComments.createdAt,
        })
        .from(issueComments)
        .where(
          and(
            eq(issueComments.companyId, input.companyId),
            isNull(issueComments.deletedAt),
            inArray(issueComments.issueId, readableIssueIds),
            gte(issueComments.createdAt, from),
            lte(issueComments.createdAt, to),
          ),
        );

    const useCompletePrefetch = prefetchedRuns !== null && !prefetchedRuns.truncated;
    const prefetchedRunById = new Map<string, OverlappingRunSummary>();
    const contextIssueByRunId = new Map<string, string>();
    const prefetchedStraddlingRunIds: string[] = [];
    if (prefetchedRuns !== null && !prefetchedRuns.truncated) {
      const readableIssueIdSet = new Set(readableIssueIds);
      for (const run of prefetchedRuns.rows) {
        prefetchedRunById.set(run.runId, run);
        if (run.issueId !== null && readableIssueIdSet.has(run.issueId)) {
          contextIssueByRunId.set(run.runId, run.issueId);
        }
        if (run.isStraddling) {
          prefetchedStraddlingRunIds.push(run.runId);
        }
      }
    }
    const contextRunIds = maybeUuidList(contextIssueByRunId.keys());

    const [
      scopedContextRuns,
      prefetchedContextUsageRows,
      activityFacts,
      prefetchedStraddlingPairs,
      loadedStraddlingRuns,
      commentRows,
      approvalRows,
      interactionRows,
    ] = await runBounded([
      () => (useCompletePrefetch ? Promise.resolve([] as OverlappingRunRow[]) : loadOverlappingRuns(db, input.companyId, from, to, readableIssueIds)),
      () => (useCompletePrefetch && contextRunIds.length > 0 ? loadRunUsageByIds(db, input.companyId, contextRunIds) : Promise.resolve([])),
      () => loadScopedActivityFacts(db, input.companyId, readableIssueIds, from, to),
      () => (useCompletePrefetch ? queryStraddlingPairs(maybeUuidList(prefetchedStraddlingRunIds)) : Promise.resolve([])),
      () => (useCompletePrefetch ? Promise.resolve([]) : loadStraddlingRunIds(db, input.companyId, from, to)),
      queryComments,
      () => loadScopedApprovals(db, input.companyId, readableIssueIds, from, to),
      () => loadScopedInteractions(db, input.companyId, readableIssueIds, from, to),
    ] as const);

    const { inWindowPairs, ownershipLogs: logRows } = activityFacts;
    const straddlingPairs = useCompletePrefetch
      ? prefetchedStraddlingPairs
      : await queryStraddlingPairs(maybeUuidList(loadedStraddlingRuns.map((row) => row.runId)));

    const pairs = [...inWindowPairs, ...straddlingPairs];
    const usageByRunId = new Map<string, RunUsageScalars>(
      prefetchedContextUsageRows.map((row) => [row.runId, row]),
    );
    const emptyUsage: RunUsageScalars = {
      usageInputTokens: null,
      usageCachedInputTokens: null,
      usageOutputTokens: null,
    };

    const contextRunRows: OverlappingRunRow[] = useCompletePrefetch
      ? Array.from(contextIssueByRunId.entries()).flatMap(([runId, issueId]) => {
        const run = prefetchedRunById.get(runId);
        if (!run) return [];
        const usage = usageByRunId.get(runId) ?? emptyUsage;
        return [{
          runId: run.runId,
          agentId: run.agentId,
          issueId,
          status: run.status,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
          createdAt: run.createdAt,
          retryOfRunId: run.retryOfRunId,
          continuationAttempt: run.continuationAttempt,
          invocationSource: run.invocationSource,
          ...usage,
        }];
      })
      : scopedContextRuns;

    const alreadyLoadedRunIds = new Set(contextRunRows.map((row) => row.runId));
    const missingActivityRunIds = maybeUuidList(
      pairs.map((pair) => pair.runId ?? "").filter((id) => id.length > 0 && !alreadyLoadedRunIds.has(id)),
    );

    const extraRunById = new Map<string, Omit<OverlappingRunRow, "issueId">>();
    if (missingActivityRunIds.length > 0) {
      if (useCompletePrefetch) {
        const prefetchedMissingIds = missingActivityRunIds.filter((id) => prefetchedRunById.has(id));
        const unprefetchedMissingIds = missingActivityRunIds.filter((id) => !prefetchedRunById.has(id));
        const [prefetchedMissingUsage, unprefetchedRuns] = await Promise.all([
          prefetchedMissingIds.length > 0 ? loadRunUsageByIds(db, input.companyId, prefetchedMissingIds) : [],
          unprefetchedMissingIds.length > 0 ? loadRunsByIds(db, input.companyId, from, to, unprefetchedMissingIds) : [],
        ]);
        for (const row of prefetchedMissingUsage) {
          usageByRunId.set(row.runId, row);
        }
        for (const runId of prefetchedMissingIds) {
          const run = prefetchedRunById.get(runId);
          if (!run) continue;
          const usage = usageByRunId.get(runId) ?? emptyUsage;
          extraRunById.set(runId, {
            runId: run.runId,
            agentId: run.agentId,
            status: run.status,
            startedAt: run.startedAt,
            finishedAt: run.finishedAt,
            createdAt: run.createdAt,
            retryOfRunId: run.retryOfRunId,
            continuationAttempt: run.continuationAttempt,
            invocationSource: run.invocationSource,
            ...usage,
          });
        }
        for (const run of unprefetchedRuns) {
          extraRunById.set(run.runId, run);
        }
      } else {
        const loadedActivityRuns = await loadRunsByIds(db, input.companyId, from, to, missingActivityRunIds);
        for (const run of loadedActivityRuns) {
          extraRunById.set(run.runId, run);
        }
      }
    }

    const activityRunRows: OverlappingRunRow[] = pairs.flatMap((pair) => {
      if (!pair.runId) return [];
      const run = extraRunById.get(pair.runId);
      return run ? [{ ...run, issueId: pair.issueId }] : [];
    });

    const spanByRunId = new Map<string, WorkTimelineSpan>();
    for (const row of [...contextRunRows, ...activityRunRows]) {
      if (!row.issueId || !issueById.has(row.issueId) || spanByRunId.has(row.runId)) continue;
      const runActorId = actorId("agent", row.agentId);
      actorIds.add(runActorId);
      spanByRunId.set(row.runId, {
        actorId: runActorId,
        laneHint: row.invocationSource ?? null,
        runId: row.runId,
        issueId: row.issueId,
        issueIdentifier: issueById.get(row.issueId)?.identifier ?? null,
        issueTitle: issueById.get(row.issueId)?.title ?? null,
        start: (row.startedAt ?? row.createdAt).toISOString(),
        end: dateIso(row.finishedAt),
        status: row.status,
        retryOfRunId: row.retryOfRunId ?? null,
        continuationAttempt: row.continuationAttempt,
        invocationSource: row.invocationSource ?? null,
        usage: normalizeRunUsageScalars(row),
      });
    }

    for (const row of commentRows) {
      const commentActorId = row.authorAgentId
        ? actorId("agent", row.authorAgentId)
        : row.authorUserId
          ? actorId("user", row.authorUserId)
          : actorId("system", "system");
      actorIds.add(commentActorId);
      events.push({ actorId: commentActorId, kind: "commented", issueId: row.issueId, at: row.createdAt.toISOString() });
    }

    for (const row of approvalRows) {
      const approvalActorId = row.decidedByUserId
        ? actorId("user", row.decidedByUserId)
        : row.requestedByAgentId
          ? actorId("agent", row.requestedByAgentId)
          : row.requestedByUserId
            ? actorId("user", row.requestedByUserId)
            : actorId("system", "system");
      actorIds.add(approvalActorId);
      events.push({
        actorId: approvalActorId,
        kind: "approved",
        issueId: row.issueId,
        at: (row.decidedAt ?? row.createdAt).toISOString(),
      });
    }

    for (const row of interactionRows) {
      const interactionActorId = row.resolvedByUserId
        ? actorId("user", row.resolvedByUserId)
        : row.resolvedByAgentId
          ? actorId("agent", row.resolvedByAgentId)
          : row.createdByAgentId
            ? actorId("agent", row.createdByAgentId)
            : row.createdByUserId
              ? actorId("user", row.createdByUserId)
              : actorId("system", "system");
      actorIds.add(interactionActorId);
      events.push({
        actorId: interactionActorId,
        kind: "approved",
        issueId: row.issueId,
        at: (row.resolvedAt ?? row.createdAt).toISOString(),
      });
    }

    // The first visible receipt is selected before validating its facts. A
    // later replay must not rescue an unknown original or invent its owner.
    const creationReceipts = new Map<string, typeof logRows[number]>();
    for (const row of logRows) {
      if (row.action !== "issue.created" && row.action !== "issue.child_created") continue;
      const first = creationReceipts.get(row.issueId);
      if (!first || row.createdAt < first.createdAt) creationReceipts.set(row.issueId, row);
    }

    for (const row of logRows) {
      const logActorType = row.actorType === "agent" || row.actorType === "user" || row.actorType === "plugin"
        ? row.actorType : "system";
      const fromActorId = actorId(logActorType, row.actorId);
      if (row.action === "issue.created" || row.action === "issue.child_created") {
        const issue = issueById.get(row.issueId);
        if (creationReceipts.get(row.issueId) !== row || !row.creationRecorded || !issue
          || issue.createdAt < from || issue.createdAt > to) continue;
        const toActorId = row.creationAgentId ? actorId("agent", row.creationAgentId)
          : actorId("user", row.creationUserId!);
        actorIds.add(fromActorId);
        actorIds.add(toActorId);
        edges.push({ fromActorId, toActorId, issueId: row.issueId, at: row.createdAt.toISOString(), kind: "assignment" });
        // Delegation is the recorded creating agent's action under a readable
        // parent, not an inference from that parent's mutable current owner.
        if (logActorType === "agent" && row.creationParentId
          && row.creationParentId !== row.issueId && issueById.has(row.creationParentId) && fromActorId !== toActorId) {
          edges.push({ fromActorId, toActorId, issueId: row.issueId, at: row.createdAt.toISOString(), kind: "delegation" });
          events.push({ actorId: fromActorId, kind: "delegated", issueId: row.issueId, at: row.createdAt.toISOString() });
        }
        continue;
      }
      if (!row.assignmentRecorded) continue;
      const toActorId = row.assignmentAgentId ? actorId("agent", row.assignmentAgentId)
        : row.assignmentUserId ? actorId("user", row.assignmentUserId) : null;
      if (!toActorId && !row.assignmentCleared) continue;
      actorIds.add(fromActorId);
      events.push({ actorId: fromActorId, kind: toActorId ? "assigned" : "unassigned", issueId: row.issueId, at: row.createdAt.toISOString() });
      if (!toActorId) continue;
      actorIds.add(toActorId);
      edges.push({ fromActorId, toActorId, issueId: row.issueId, at: row.createdAt.toISOString(), kind: "assignment" });
    }

    const actorMaps = await loadActorMaps(input.companyId, actorIds);
    const publicActorIds = new Set(Array.from(actorIds).filter(id => {
      if (id.startsWith("agent:")) return actorMaps.agents.has(id.slice("agent:".length));
      if (id.startsWith("user:")) return actorMaps.users.has(id.slice("user:".length));
      return true;
    }));
    const actors: WorkTimelineActor[] = Array.from(publicActorIds).map((id) => {
      const [type, rawId] = id.split(":", 2) as [TimelineActorType, string];
      if (type === "agent") {
        const agent = actorMaps.agents.get(rawId);
        const identity = withAgentAppearance(agent ?? { id: rawId });
        return { id, type, name: agent?.name ?? "Unknown agent", avatar: identity.avatarUrl, appearance: identity.appearance, avatarUrl: identity.avatarUrl };
      }
      if (type === "user") {
        const user = actorMaps.users.get(rawId);
        return { id, type, name: user?.name ?? rawId, avatar: user?.image ?? null };
      }
      return { id, type, name: type === "plugin" ? rawId : "System", avatar: null };
    });

    return {
      actors,
      spans: Array.from(spanByRunId.values()).filter(span => publicActorIds.has(span.actorId)).sort((left, right) => left.start.localeCompare(right.start)),
      events: events.filter(event => publicActorIds.has(event.actorId)).sort((left, right) => left.at.localeCompare(right.at)),
      edges: edges.filter(edge => publicActorIds.has(edge.fromActorId) && publicActorIds.has(edge.toActorId)).sort((left, right) => left.at.localeCompare(right.at)),
      pagination: {
        limit,
        offset,
        totalIssues: sortedIssues.length,
        hasMore: offset + limit < sortedIssues.length,
      },
      window: { from: from.toISOString(), to: to.toISOString(), capped },
    };
  }

  return { getTimeline };
}

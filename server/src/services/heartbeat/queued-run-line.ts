import { and, asc, desc, eq, gte, isNotNull, or, sql, type SQL } from "drizzle-orm";
import { inUuidArray } from "../../database-id-filter.js";
import { agentWakeupRequests, agents, chatActions, chatDeliveries, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import type { ExecutionAgentQueue } from "@paperclipai/shared";
import { parseObject } from "../../adapters/utils.js";
import {
  OLDEST_DISPATCH_SHARE,
  PERSON_WAKE_REASONS,
  RECOVERY_DISPATCH_SHARE,
  dispatchCountersFromStarts,
  dispatchHistoryStart,
  queuedRunDispatchLine,
  type QueuedRunDispatchFacts,
  type QueuedRunDispatchInput,
} from "./queued-run-dispatch-order.js";
import { isHeartbeatConcurrencyConfigurable, parseHeartbeatPolicy } from "./timer-policy.js";
import { QUEUED_RUN_ORDER_CONTEXT_KEYS, cleanContinuationSourceRunId, listCleanContinuationSourceRunIds } from "./queued-run-provenance.js";
import { instanceSettingsService, isTruthyRuntimeEnvValue, resolveWorktreeRunExecutionActivation } from "../instance-settings.js";

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;

const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PERSON_ORIGIN_CHAIN_DEPTH = 8;
const PERSON_TREE_ANCESTOR_DEPTH = 32;
const RECENT_START_LIMIT = Math.max(RECOVERY_DISPATCH_SHARE, OLDEST_DISPATCH_SHARE);

export type QueuedRunDispatchRun = Pick<HeartbeatRun, "id" | "createdAt" | "wakeupRequestId" | "retryOfRunId" | "contextSnapshot">;

type BatchQueuedRunRow = QueuedRunDispatchRun & { agentId: string };

type RecentStartRow = {
  id: string;
  wakeReason: string | null;
  startedAt: Date | null;
  createdAt: Date;
  issueId: string | null;
};

type BatchRecentStartRawRow = {
  agentId: string;
  id: string;
  wakeReason: string | null;
  startedAt: Date | string | null;
  createdAt: Date | string;
  issueId: string | null;
};

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function queuedRunContextSnapshotSql() {
  return sql<Record<string, unknown>>`jsonb_build_object(${sql.join(
    QUEUED_RUN_ORDER_CONTEXT_KEYS.map((key) => sql`${key}::text, ${heartbeatRuns.contextSnapshot}->${key}::text`),
    sql`, `,
  )})`;
}

export function issueRunPriorityRank(priority: string | null | undefined) {
  switch (priority) {
    case "critical": return 0;
    case "high": return 1;
    case "medium": return 2;
    case "low": return 3;
    default: return 4;
  }
}

export function personOriginRunSql(companyId: SQL, runId: SQL) {
  const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
  const personWakeReasonsSql = sql.join([...PERSON_WAKE_REASONS].map((reason) => sql`${reason}`), sql`, `);
  return sql`exists (
    with recursive origin_chain(run_id, next_run_id, wakeup_request_id, direct_hit, depth) as (
      select
        origin_root.id,
        coalesce(
          case when origin_root.context_snapshot->>'previousRunId' ~* ${uuidPattern}
            then (origin_root.context_snapshot->>'previousRunId')::uuid end,
          origin_root.retry_of_run_id),
        origin_root.wakeup_request_id,
        coalesce(
          origin_root.context_snapshot->>'wakeReason' in (${personWakeReasonsSql})
            or origin_root.context_snapshot->>'taskRetryRequestId' is not null,
          false),
        0
      from heartbeat_runs origin_root
      where origin_root.id = ${runId}
      union all
      select
        parent.id,
        coalesce(
          case when parent.context_snapshot->>'previousRunId' ~* ${uuidPattern}
            then (parent.context_snapshot->>'previousRunId')::uuid end,
          parent.retry_of_run_id),
        parent.wakeup_request_id,
        coalesce(
          parent.context_snapshot->>'wakeReason' in (${personWakeReasonsSql})
            or parent.context_snapshot->>'taskRetryRequestId' is not null,
          false),
        origin_chain.depth + 1
      from origin_chain
      join heartbeat_runs parent
        on parent.company_id = ${companyId}
        and parent.id = origin_chain.next_run_id
      where origin_chain.depth < ${PERSON_ORIGIN_CHAIN_DEPTH}
        and origin_chain.next_run_id is not null
        and not origin_chain.direct_hit
    )
    select 1 from origin_chain where origin_chain.direct_hit
    union all
    select 1 from origin_chain
    join lateral (
      select 1 from agent_wakeup_requests origin_wake
      where origin_wake.company_id = ${companyId}
        and origin_wake.id = origin_chain.wakeup_request_id
        and origin_wake.requested_by_actor_type = 'user'
      limit 1
    ) w1 on true
    where not origin_chain.direct_hit and origin_chain.wakeup_request_id is not null
    union all
    select 1 from origin_chain
    join lateral (
      select 1 from agent_wakeup_requests origin_wake
      where origin_wake.company_id = ${companyId}
        and origin_wake.run_id is not null
        and origin_wake.run_id = origin_chain.run_id
        and origin_wake.requested_by_actor_type = 'user'
      limit 1
    ) w2 on true
    where not origin_chain.direct_hit)`;
}

export async function listPersonOriginSourceRunIds(db: Db, companyId: string, sourceRunIds: string[]) {
  const ids = [...new Set(sourceRunIds.filter((id) => RUN_ID_PATTERN.test(id)))];
  if (!ids.length) return [];
  const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
  const personWakeReasonsSql = sql.join([...PERSON_WAKE_REASONS].map((reason) => sql`${reason}`), sql`, `);
  const result = await db.execute<{ root_id: string }>(sql`
    with recursive chain(root_id, run_id, next_run_id, wakeup_request_id, direct_hit, depth) as (
      select
        source.id,
        source.id,
        coalesce(
          case when source.context_snapshot->>'previousRunId' ~* ${uuidPattern}
            then (source.context_snapshot->>'previousRunId')::uuid end,
          source.retry_of_run_id),
        source.wakeup_request_id,
        coalesce(
          source.context_snapshot->>'wakeReason' in (${personWakeReasonsSql})
            or source.context_snapshot->>'taskRetryRequestId' is not null,
          false),
        0
      from ${heartbeatRuns} source
      where source.company_id = ${companyId} and ${inUuidArray(sql`source.id`, ids)}
      union all
      select
        chain.root_id,
        parent.id,
        coalesce(
          case when parent.context_snapshot->>'previousRunId' ~* ${uuidPattern}
            then (parent.context_snapshot->>'previousRunId')::uuid end,
          parent.retry_of_run_id),
        parent.wakeup_request_id,
        coalesce(
          parent.context_snapshot->>'wakeReason' in (${personWakeReasonsSql})
            or parent.context_snapshot->>'taskRetryRequestId' is not null,
          false),
        chain.depth + 1
      from chain
      join ${heartbeatRuns} parent
        on parent.company_id = ${companyId}
        and parent.id = chain.next_run_id
      where chain.depth < ${PERSON_ORIGIN_CHAIN_DEPTH}
        and chain.next_run_id is not null
        and not chain.direct_hit
    )
    select chain.root_id from chain where chain.direct_hit
    union
    select chain.root_id from chain
    join lateral (
      select 1 from ${agentWakeupRequests} wake
      where wake.company_id = ${companyId}
        and wake.id = chain.wakeup_request_id
        and wake.requested_by_actor_type = 'user'
      limit 1
    ) w1 on true
    where not chain.direct_hit and chain.wakeup_request_id is not null
    union
    select chain.root_id from chain
    join lateral (
      select 1 from ${agentWakeupRequests} wake
      where wake.company_id = ${companyId}
        and wake.run_id is not null
        and wake.run_id = chain.run_id
        and wake.requested_by_actor_type = 'user'
      limit 1
    ) w2 on true
    where not chain.direct_hit`);
  return [...result].map((row) => String(row.root_id));
}

export async function listPersonTreeIssueIds(db: Db, companyId: string, issueIds: string[]): Promise<Set<string>> {
  const ids = [...new Set(issueIds.filter((id) => RUN_ID_PATTERN.test(id)))];
  if (!ids.length) return new Set();
  const result = await db.execute<{ issue_id: string }>(sql`
    with recursive chain(issue_id, parent_id, has_user, depth) as (
      select ${issues.id}, ${issues.parentId}, ${issues.createdByUserId} is not null, 0
      from ${issues}
      where ${issues.companyId} = ${companyId} and ${inUuidArray(issues.id, ids)}
      union all
      select chain.issue_id, ancestor.parent_id, ancestor.created_by_user_id is not null, chain.depth + 1
      from chain
      join ${issues} ancestor on ancestor.id = chain.parent_id and ancestor.company_id = ${companyId}
      where not chain.has_user
        and chain.parent_id is not null
        and chain.depth < ${PERSON_TREE_ANCESTOR_DEPTH}
    )
    select distinct chain.issue_id from chain
    where chain.has_user`);
  return new Set([...result].map((row) => String(row.issue_id)));
}

/** Queued runs with a person's own request attached. A guest's chat message is saved
 * under a system actor. GitHub's automatic events were not written to the agent, and
 * are saved under the linked member or sponsor when there is one. */
async function listDirectRequestRunIds(db: Db, companyId: string, runs: ReadonlyArray<QueuedRunDispatchRun & { agentId: string }>) {
  const requestIds = runs.flatMap((run) => (run.wakeupRequestId ? [run.wakeupRequestId] : []));
  const rows = await db.select({ id: agentWakeupRequests.id, runId: agentWakeupRequests.runId, agentId: agentWakeupRequests.agentId })
    .from(agentWakeupRequests)
    .leftJoin(chatActions, and(
      eq(chatActions.id, agentWakeupRequests.id),
      eq(chatActions.companyId, agentWakeupRequests.companyId),
      eq(chatActions.kind, "inbound_wakeup"),
    ))
    .leftJoin(chatDeliveries, and(
      eq(chatDeliveries.id, chatActions.deliveryId),
      eq(chatDeliveries.companyId, chatActions.companyId),
    ))
    .where(and(
      eq(agentWakeupRequests.companyId, companyId),
      or(
        eq(agentWakeupRequests.requestedByActorType, "user"),
        and(eq(agentWakeupRequests.requestedByActorType, "system"), isNotNull(chatActions.id)),
      ),
      or(
        inUuidArray(agentWakeupRequests.id, requestIds),
        and(isNotNull(agentWakeupRequests.runId), inUuidArray(agentWakeupRequests.runId, runs.map((run) => run.id))),
      ),
      sql`not coalesce(${chatDeliveries.normalizedEvent} ?| array['githubAutomatic', 'githubIssue'], false)`,
    ));
  const own = new Set(rows.map((row) => row.id));
  const joined = new Set(rows.map((row) => `${row.agentId}:${row.runId}`));
  return new Set(runs.flatMap((run) =>
    (run.wakeupRequestId && own.has(run.wakeupRequestId)) || joined.has(`${run.agentId}:${run.id}`) ? [run.id] : []));
}

export async function queuedRunDispatchFacts<R extends QueuedRunDispatchRun>(
  db: Db,
  input: {
    agent: Pick<Agent, "id" | "companyId">;
    queuedRuns: R[];
    dependencyReadiness: Map<string, { isDependencyReady: boolean }>;
    issueById: Map<string, { status: string; priority: string | null; createdByUserId?: string | null }>;
    shareDeferred?: (runId: string) => boolean;
    now: Date;
  },
): Promise<{ facts: Array<QueuedRunDispatchFacts & { run: R }>; dispatchInput: QueuedRunDispatchInput; personOriginChecked: boolean }> {
  const { agent, queuedRuns, dependencyReadiness, issueById, now } = input;
  const wakeReasonOf = (run: R) => readNonEmptyString(parseObject(run.contextSnapshot).wakeReason);
  const issueIdOf = (run: R) => readNonEmptyString(parseObject(run.contextSnapshot).issueId);
  const sourceRunIdOf = (run: R) =>
    readNonEmptyString(parseObject(run.contextSnapshot).previousRunId) ?? run.retryOfRunId ?? null;
  const personOriginChecked = queuedRuns.length > 1;
  const requestIds = personOriginChecked
    ? [...new Set(queuedRuns.flatMap((run) => (run.wakeupRequestId ? [run.wakeupRequestId] : [])))]
    : [];
  const allSourceRunIds = personOriginChecked
    ? [...new Set(queuedRuns.flatMap((run) => {
      const sourceRunId = sourceRunIdOf(run);
      return sourceRunId && RUN_ID_PATTERN.test(sourceRunId) ? [sourceRunId] : [];
    }))]
    : [];
  const personTreeCandidateIssueIds = personOriginChecked
    ? queuedRuns.flatMap((run) => {
      const issueId = issueIdOf(run);
      return issueId && issueById.has(issueId) && !issueById.get(issueId)?.createdByUserId ? [issueId] : [];
    })
    : [];
  const cleanSourceCandidates = [...new Set(queuedRuns.flatMap((run) => cleanContinuationSourceRunId(run) ?? []))];

  const [
    userRequests,
    joinedUserRequests,
    sourceRows,
    personSourceRunIdList,
    personTreeIssueIds,
    cleanSources,
    directRequestRunIds,
  ] = await Promise.all([
    requestIds.length
      ? db.select({ id: agentWakeupRequests.id })
        .from(agentWakeupRequests)
        .where(and(
          eq(agentWakeupRequests.companyId, agent.companyId),
          inUuidArray(agentWakeupRequests.id, requestIds),
          eq(agentWakeupRequests.requestedByActorType, "user"),
        ))
      : Promise.resolve([]),
    personOriginChecked
      ? db.select({ runId: agentWakeupRequests.runId, agentId: agentWakeupRequests.agentId })
        .from(agentWakeupRequests)
        .where(and(
          eq(agentWakeupRequests.companyId, agent.companyId),
          isNotNull(agentWakeupRequests.runId),
          inUuidArray(agentWakeupRequests.runId, queuedRuns.map((run) => run.id)),
          eq(agentWakeupRequests.requestedByActorType, "user"),
        ))
      : Promise.resolve([]),
    allSourceRunIds.length
      ? db.select({ id: heartbeatRuns.id, finishedAt: heartbeatRuns.finishedAt })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, agent.companyId), inUuidArray(heartbeatRuns.id, allSourceRunIds)))
      : Promise.resolve([]),
    allSourceRunIds.length
      ? listPersonOriginSourceRunIds(db, agent.companyId, allSourceRunIds)
      : Promise.resolve([]),
    personTreeCandidateIssueIds.length
      ? listPersonTreeIssueIds(db, agent.companyId, personTreeCandidateIssueIds)
      : Promise.resolve(new Set<string>()),
    cleanSourceCandidates.length
      ? listCleanContinuationSourceRunIds(db, agent.companyId, cleanSourceCandidates)
      : Promise.resolve(new Set<string>()),
    personOriginChecked
      ? listDirectRequestRunIds(db, agent.companyId, queuedRuns.map((run) => ({ ...run, agentId: agent.id })))
      : Promise.resolve(new Set<string>()),
  ]);

  const userRequestIds = new Set(userRequests.map((row) => row.id));
  const userRunIds = new Set(
    joinedUserRequests.flatMap((row) => (row.runId && row.agentId === agent.id ? [row.runId] : [])),
  );
  const joinedByUser = (run: R) =>
    userRunIds.has(run.id) || Boolean(run.wakeupRequestId && userRequestIds.has(run.wakeupRequestId));
  const sourceEndedAt = new Map(sourceRows.map((row) => [row.id, row.finishedAt]));
  const personSourceRunIds = new Set(personSourceRunIdList);

  const facts = queuedRuns.map((run) => {
    const issueId = issueIdOf(run);
    const cleanSourceRunId = cleanContinuationSourceRunId(run);
    const ready = issueId ? (dependencyReadiness.get(issueId)?.isDependencyReady ?? true) : true;
    const issue = issueId ? issueById.get(issueId) : null;
    const joined = joinedByUser(run);
    const sourceRunId = sourceRunIdOf(run);
    return {
      run,
      id: run.id,
      createdAt: run.createdAt,
      wakeReason: wakeReasonOf(run),
      requestedByUser: joined || Boolean(sourceRunId && personSourceRunIds.has(sourceRunId)),
      askedDirectly: directRequestRunIds.has(run.id),
      sourceEndedAt: !joined && sourceRunId ? sourceEndedAt.get(sourceRunId) ?? null : null,
      readinessRank: issueId ? (ready ? (issue?.status === "in_progress" ? 0 : 1) : 3) : 2,
      priorityRank: issueRunPriorityRank(issue?.priority),
      shareDeferred: input.shareDeferred?.(run.id) ?? false,
      personTask: Boolean(issue?.createdByUserId) || Boolean(issueId && personTreeIssueIds.has(issueId)),
      cleanContinuation: Boolean(cleanSourceRunId && cleanSources.has(cleanSourceRunId)),
    };
  });

  const since = dispatchHistoryStart(facts, now);
  const startRows: RecentStartRow[] = since
    ? await db.select({
      id: heartbeatRuns.id,
      wakeReason: sql<string | null>`${heartbeatRuns.contextSnapshot}->>'wakeReason'`,
      startedAt: heartbeatRuns.startedAt,
      createdAt: heartbeatRuns.createdAt,
      issueId: sql<string | null>`${heartbeatRuns.contextSnapshot}->>'issueId'`,
    })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, agent.companyId),
        eq(heartbeatRuns.agentId, agent.id),
        isNotNull(heartbeatRuns.startedAt),
        gte(heartbeatRuns.startedAt, since),
      ))
      .orderBy(desc(heartbeatRuns.startedAt))
      .limit(RECENT_START_LIMIT)
    : [];

  const startedTaskIds = [...new Set(startRows.flatMap((row) => (row.issueId && RUN_ID_PATTERN.test(row.issueId) ? [row.issueId] : [])))];
  const [personStartIds, personTaskIds] = startRows.length
    ? await Promise.all([
      listPersonOriginSourceRunIds(db, agent.companyId, startRows.map((row) => row.id)),
      startedTaskIds.length ? listPersonTreeIssueIds(db, agent.companyId, startedTaskIds) : Promise.resolve(new Set<string>()),
    ])
    : [[], new Set<string>()];
  const personStarts = new Set(personStartIds);
  const recentStarts = startRows.map((row) => ({
    ...row,
    personOrigin: personStarts.has(row.id),
    personWaiting: personStarts.has(row.id) || Boolean(row.issueId && personTaskIds.has(row.issueId)),
  }));
  const { startsSinceRecovery, startsSinceOldest } = dispatchCountersFromStarts(facts, recentStarts, now);
  return { facts, dispatchInput: { now, startsSinceRecovery, startsSinceOldest }, personOriginChecked };
}

async function batchAgentQueuedRunLines(
  db: Db,
  issuesSvc: { listDependencyReadiness: (companyId: string, issueIds: string[]) => Promise<Map<string, { isDependencyReady: boolean }>> },
  companyId: string,
  agentList: Agent[],
  now: Date,
  options: { cutoff?: Date | null } = {},
): Promise<Map<string, string[]>> {
  const lines = new Map<string, string[]>();
  if (!agentList.length) return lines;
  const cutoff = options.cutoff !== undefined ? options.cutoff : await worktreeExecutionCutoff(db);
  const agentIds = agentList.map((agent) => agent.id);
  const allQueuedRows: BatchQueuedRunRow[] = await db.select({
    id: heartbeatRuns.id,
    agentId: heartbeatRuns.agentId,
    createdAt: heartbeatRuns.createdAt,
    wakeupRequestId: heartbeatRuns.wakeupRequestId,
    retryOfRunId: heartbeatRuns.retryOfRunId,
    contextSnapshot: queuedRunContextSnapshotSql(),
  }).from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, companyId),
      inUuidArray(heartbeatRuns.agentId, agentIds),
      sql`${heartbeatRuns.status} = 'queued'`,
      cutoff ? gte(heartbeatRuns.createdAt, cutoff) : undefined,
    ))
    .orderBy(asc(heartbeatRuns.createdAt));

  const queuedByAgent = new Map<string, BatchQueuedRunRow[]>();
  for (const row of allQueuedRows) {
    const existing = queuedByAgent.get(row.agentId);
    if (existing) existing.push(row);
    else queuedByAgent.set(row.agentId, [row]);
  }

  const multiRunAgents: Array<{ agent: Agent; queuedRuns: BatchQueuedRunRow[] }> = [];
  for (const agent of agentList) {
    const queuedRuns = queuedByAgent.get(agent.id) ?? [];
    if (queuedRuns.length === 0) {
      lines.set(agent.id, []);
    } else if (queuedRuns.length === 1) {
      lines.set(agent.id, [queuedRuns[0]!.id]);
    } else {
      multiRunAgents.push({ agent, queuedRuns });
    }
  }
  if (!multiRunAgents.length) return lines;

  const issueIdOf = (run: BatchQueuedRunRow) => readNonEmptyString(parseObject(run.contextSnapshot).issueId);
  const wakeReasonOf = (run: BatchQueuedRunRow) => readNonEmptyString(parseObject(run.contextSnapshot).wakeReason);
  const sourceRunIdOf = (run: BatchQueuedRunRow) =>
    readNonEmptyString(parseObject(run.contextSnapshot).previousRunId) ?? run.retryOfRunId ?? null;

  const multiRuns = multiRunAgents.flatMap((entry) => entry.queuedRuns);
  const allIssueIds = [...new Set(multiRuns.flatMap((run) => {
    const issueId = issueIdOf(run);
    return issueId && RUN_ID_PATTERN.test(issueId) ? [issueId] : [];
  }))];
  const allRequestIds = [...new Set(multiRuns.flatMap((run) => (run.wakeupRequestId ? [run.wakeupRequestId] : [])))];
  const allQueuedRunIds = multiRuns.map((run) => run.id);
  const allSourceRunIds = [...new Set(multiRuns.flatMap((run) => {
    const sourceRunId = sourceRunIdOf(run);
    return sourceRunId && RUN_ID_PATTERN.test(sourceRunId) ? [sourceRunId] : [];
  }))];
  const allCleanSourceRunIds = [...new Set(multiRuns.flatMap((run) => cleanContinuationSourceRunId(run) ?? []))];

  const [
    dependencyReadiness,
    issueRows,
    userRequests,
    joinedUserRequests,
    sourceRows,
    personSourceRunIdList,
    personTreeIssueIds,
    cleanSources,
    directRequestRunIds,
  ] = await Promise.all([
    allIssueIds.length
      ? issuesSvc.listDependencyReadiness(companyId, allIssueIds)
      : Promise.resolve(new Map<string, { isDependencyReady: boolean }>()),
    allIssueIds.length
      ? db.select({
        id: issues.id,
        status: issues.status,
        priority: issues.priority,
        createdByUserId: issues.createdByUserId,
      })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), inUuidArray(issues.id, allIssueIds)))
      : Promise.resolve([]),
    allRequestIds.length
      ? db.select({ id: agentWakeupRequests.id })
        .from(agentWakeupRequests)
        .where(and(
          eq(agentWakeupRequests.companyId, companyId),
          inUuidArray(agentWakeupRequests.id, allRequestIds),
          eq(agentWakeupRequests.requestedByActorType, "user"),
        ))
      : Promise.resolve([]),
    db.select({ runId: agentWakeupRequests.runId, agentId: agentWakeupRequests.agentId })
      .from(agentWakeupRequests)
      .where(and(
        eq(agentWakeupRequests.companyId, companyId),
        isNotNull(agentWakeupRequests.runId),
        inUuidArray(agentWakeupRequests.runId, allQueuedRunIds),
        eq(agentWakeupRequests.requestedByActorType, "user"),
      )),
    allSourceRunIds.length
      ? db.select({ id: heartbeatRuns.id, finishedAt: heartbeatRuns.finishedAt })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), inUuidArray(heartbeatRuns.id, allSourceRunIds)))
      : Promise.resolve([]),
    allSourceRunIds.length
      ? listPersonOriginSourceRunIds(db, companyId, allSourceRunIds)
      : Promise.resolve([]),
    allIssueIds.length
      ? listPersonTreeIssueIds(db, companyId, allIssueIds)
      : Promise.resolve(new Set<string>()),
    allCleanSourceRunIds.length
      ? listCleanContinuationSourceRunIds(db, companyId, allCleanSourceRunIds)
      : Promise.resolve(new Set<string>()),
    listDirectRequestRunIds(db, companyId, multiRuns),
  ]);

  const issueById = new Map(issueRows.map((row) => [row.id, row]));
  const userRequestIds = new Set(userRequests.map((row) => row.id));
  const joinedUserKeys = new Set(
    joinedUserRequests.flatMap((row) => (row.runId ? [`${row.agentId}:${row.runId}`] : [])),
  );
  const sourceEndedAt = new Map(sourceRows.map((row) => [row.id, row.finishedAt]));
  const personSourceRunIds = new Set(personSourceRunIdList);

  const factsByAgent = new Map<string, Array<QueuedRunDispatchFacts & { run: BatchQueuedRunRow }>>();
  const agentsNeedingStarts: Array<{ agentId: string; since: Date }> = [];

  for (const { agent, queuedRuns } of multiRunAgents) {
    const facts = queuedRuns.map((run) => {
      const issueId = issueIdOf(run);
      const cleanSourceRunId = cleanContinuationSourceRunId(run);
      const ready = issueId ? (dependencyReadiness.get(issueId)?.isDependencyReady ?? true) : true;
      const issue = issueId ? issueById.get(issueId) : null;
      const joined = joinedUserKeys.has(`${agent.id}:${run.id}`)
        || Boolean(run.wakeupRequestId && userRequestIds.has(run.wakeupRequestId));
      const sourceRunId = sourceRunIdOf(run);
      return {
        run,
        id: run.id,
        createdAt: run.createdAt,
        wakeReason: wakeReasonOf(run),
        requestedByUser: joined || Boolean(sourceRunId && personSourceRunIds.has(sourceRunId)),
        askedDirectly: directRequestRunIds.has(run.id),
        sourceEndedAt: !joined && sourceRunId ? sourceEndedAt.get(sourceRunId) ?? null : null,
        readinessRank: issueId ? (ready ? (issue?.status === "in_progress" ? 0 : 1) : 3) : 2,
        priorityRank: issueRunPriorityRank(issue?.priority),
        shareDeferred: false,
        personTask: Boolean(issue?.createdByUserId) || Boolean(issueId && personTreeIssueIds.has(issueId)),
        cleanContinuation: Boolean(cleanSourceRunId && cleanSources.has(cleanSourceRunId)),
      };
    });
    factsByAgent.set(agent.id, facts);
    const since = dispatchHistoryStart(facts, now);
    if (since) agentsNeedingStarts.push({ agentId: agent.id, since });
  }

  const startRowsByAgent = new Map<string, RecentStartRow[]>();
  const allStartRows: RecentStartRow[] = [];
  if (agentsNeedingStarts.length > 0) {
    const reqAgentIds = agentsNeedingStarts.map((entry) => entry.agentId);
    const reqSinces = agentsNeedingStarts.map((entry) => entry.since.toISOString());
    const rawStarts = await db.execute<BatchRecentStartRawRow>(sql`
      select req.agent_id as "agentId",
        hr.id,
        hr.context_snapshot->>'wakeReason' as "wakeReason",
        hr.started_at as "startedAt",
        hr.created_at as "createdAt",
        hr.context_snapshot->>'issueId' as "issueId"
      from unnest(${sql.param(reqAgentIds)}::uuid[], ${sql.param(reqSinces)}::text[]) as req(agent_id, since_iso)
      cross join lateral (
        select id, context_snapshot, started_at, created_at
        from ${heartbeatRuns}
        where company_id = ${companyId}
          and agent_id = req.agent_id
          and started_at is not null
          and started_at >= req.since_iso::timestamptz
        order by started_at desc
        limit ${RECENT_START_LIMIT}
      ) hr
      order by req.agent_id, hr.started_at desc
    `);
    for (const raw of rawStarts) {
      const row: RecentStartRow = {
        id: String(raw.id),
        wakeReason: raw.wakeReason ?? null,
        startedAt: raw.startedAt ? toDate(raw.startedAt) : null,
        createdAt: toDate(raw.createdAt),
        issueId: raw.issueId ?? null,
      };
      allStartRows.push(row);
      const agentId = String(raw.agentId);
      const existing = startRowsByAgent.get(agentId);
      if (existing) existing.push(row);
      else startRowsByAgent.set(agentId, [row]);
    }
  }

  const allStartedTaskIds = [...new Set(
    allStartRows.flatMap((row) => (row.issueId && RUN_ID_PATTERN.test(row.issueId) ? [row.issueId] : [])),
  )];
  const [personStartIdList, personTaskIds] = allStartRows.length
    ? await Promise.all([
      listPersonOriginSourceRunIds(db, companyId, allStartRows.map((row) => row.id)),
      allStartedTaskIds.length ? listPersonTreeIssueIds(db, companyId, allStartedTaskIds) : Promise.resolve(new Set<string>()),
    ])
    : [[], new Set<string>()];
  const personStarts = new Set(personStartIdList);

  for (const { agent } of multiRunAgents) {
    const facts = factsByAgent.get(agent.id) ?? [];
    const agentStarts = startRowsByAgent.get(agent.id) ?? [];
    const recentStarts = agentStarts.map((row) => ({
      ...row,
      personOrigin: personStarts.has(row.id),
      personWaiting: personStarts.has(row.id) || Boolean(row.issueId && personTaskIds.has(row.issueId)),
    }));
    const { startsSinceRecovery, startsSinceOldest } = dispatchCountersFromStarts(facts, recentStarts, now);
    lines.set(
      agent.id,
      queuedRunDispatchLine(facts, { now, startsSinceRecovery, startsSinceOldest }).map((entry) => entry.id),
    );
  }

  return lines;
}

export const MAX_AGENT_QUEUE_LINES_PER_READ = 8;

export async function agentQueueLinesForRuns(
  db: Db,
  companyId: string,
  queuedRuns: Array<{ id: string; agentId: string }>,
  now = new Date(),
  preloaded?: {
    agentRows?: Agent[];
    runningByAgent?: ReadonlyMap<string, number>;
  },
): Promise<Map<string, ExecutionAgentQueue>> {
  const result = new Map<string, ExecutionAgentQueue>();
  const agentIds = [...new Set(queuedRuns.map((run) => run.agentId))];
  if (!agentIds.length) return result;
  const agentIdSet = new Set(agentIds);
  const preloadedAgentRows = preloaded?.agentRows
    ? preloaded.agentRows.filter((agent) => agent.companyId === companyId && agentIdSet.has(agent.id))
    : undefined;
  const [agentRows, runningByAgent] = await Promise.all([
    preloadedAgentRows
      ? Promise.resolve(preloadedAgentRows)
      : db.select().from(agents).where(and(eq(agents.companyId, companyId), inUuidArray(agents.id, agentIds))),
    preloaded?.runningByAgent
      ? Promise.resolve(preloaded.runningByAgent)
      : db.select({ agentId: heartbeatRuns.agentId, count: sql<number>`count(*)::int` })
        .from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.companyId, companyId),
          inUuidArray(heartbeatRuns.agentId, agentIds),
          sql`${heartbeatRuns.status} = 'running'`,
        ))
        .groupBy(heartbeatRuns.agentId)
        .then((rows) => new Map(rows.map((row) => [row.agentId, Number(row.count)]))),
  ]);
  const fullAgents = agentRows.flatMap((agent) => {
    const maxConcurrentRuns = parseHeartbeatPolicy(agent).maxConcurrentRuns;
    const runningCount = runningByAgent.get(agent.id) ?? 0;
    return runningCount >= maxConcurrentRuns ? [{ agent, maxConcurrentRuns, runningCount }] : [];
  }).slice(0, MAX_AGENT_QUEUE_LINES_PER_READ);
  if (!fullAgents.length) return result;

  const { issueService } = await import("../issues.js");
  const issuesSvc = issueService(db);
  const wanted = new Set(queuedRuns.map((run) => run.id));
  const at = Date.now();
  for (const [entryKey, entry] of lineCache) {
    if (at - entry.at >= AGENT_QUEUE_LINE_TTL_MS) lineCache.delete(entryKey);
  }

  const linePromises = new Map<string, Promise<string[]>>();
  const uncachedAgents: Agent[] = [];
  for (const { agent } of fullAgents) {
    const key = `${agent.companyId}:${agent.id}`;
    const cached = lineCache.get(key);
    if (cached && at - cached.at < AGENT_QUEUE_LINE_TTL_MS) {
      linePromises.set(agent.id, cached.line);
    } else {
      uncachedAgents.push(agent);
    }
  }

  if (uncachedAgents.length > 0) {
    const batchPromise = batchAgentQueuedRunLines(db, issuesSvc, companyId, uncachedAgents, now);
    for (const agent of uncachedAgents) {
      const key = `${agent.companyId}:${agent.id}`;
      const agentLine = batchPromise.then((map) => map.get(agent.id) ?? []);
      lineCache.set(key, { at, line: agentLine });
      agentLine.catch(() => {
        if (lineCache.get(key)?.line === agentLine) lineCache.delete(key);
      });
      linePromises.set(agent.id, agentLine);
    }
  }

  await Promise.all(fullAgents.map(async ({ agent, maxConcurrentRuns, runningCount }) => {
    const line = await linePromises.get(agent.id)!;
    const concurrencyConfigurable = isHeartbeatConcurrencyConfigurable(agent);
    line.forEach((runId, index) => {
      if (!wanted.has(runId)) return;
      result.set(runId, {
        agentId: agent.id,
        agentName: agent.name,
        maxConcurrentRuns,
        concurrencyConfigurable,
        runningCount,
        position: index + 1,
        queuedCount: line.length,
      });
    });
  }));
  return result;
}

export async function agentQueuedRunLine(
  db: Db,
  issuesSvc: { listDependencyReadiness: (companyId: string, issueIds: string[]) => Promise<Map<string, { isDependencyReady: boolean }>> },
  agent: Agent,
  now = new Date(),
  options: { cutoff?: Date | null } = {},
): Promise<string[]> {
  const lines = await batchAgentQueuedRunLines(db, issuesSvc, agent.companyId, [agent], now, options);
  return lines.get(agent.id) ?? [];
}

export async function worktreeExecutionCutoff(db: Db, env: NodeJS.ProcessEnv = process.env): Promise<Date | null> {
  if (!isTruthyRuntimeEnvValue(env.PAPERCLIP_IN_WORKTREE)) return null;
  const activation = resolveWorktreeRunExecutionActivation(
    await instanceSettingsService(db).getExperimental(),
    env.PAPERCLIP_INSTANCE_ID?.trim() || null,
  );
  const cutoff = activation.armed ? new Date(activation.cutoff) : null;
  return cutoff && !Number.isNaN(cutoff.getTime()) ? cutoff : null;
}

export const AGENT_QUEUE_LINE_TTL_MS = 5_000;
const lineCache = new Map<string, { at: number; line: Promise<string[]> }>();

export function clearAgentQueueLineCache() {
  lineCache.clear();
}

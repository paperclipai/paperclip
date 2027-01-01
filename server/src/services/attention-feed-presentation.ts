import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  approvals,
  assets,
  chatConversations,
  chatEndpoints,
  decisionQueueItems,
  decisionQueues,
  decisionTriage,
  documents,
  issueAttachments,
  issueComments,
  issueDocuments,
  issueRelations,
  issueWorkProducts,
  issues,
  projectWorkspaces,
  projects,
} from "@paperclipai/db";
import {
  deriveProjectUrlKey,
  type AttentionDetailImage,
  type AttentionItem,
  type AttentionProjectRef,
  type AttentionWorkspaceRef,
  type IssueReviewPolicy,
} from "@paperclipai/shared";
import { firstApprovalIssueId } from "./approval-visibility.js";
import { inUuidArray } from "../database-id-filter.js";
import { groupedSourcePredicate } from "./attention-summary-enrichment.js";
import { pullRequestSeedProductCondition } from "./decision-queue-seed-rules.js";
import { DECISION_QUEUE_SEEDS, decisionQueueService } from "./decision-queues.js";
import { automaticReadRecoveryCleanupCondition } from "./issue-participation.js";
import { ISSUE_LOCAL_INBOX_ACTIVITY_ACTIONS } from "./issue-participation-candidates.js";
import { attentionIssueCondition, nonChatAndChannelIssueCondition, visibleIssueCondition } from "./issue-visibility.js";
import { nonIdleSlackIssueCondition } from "./slack-conversation-state.js";

const DETAIL_IMAGE_LIMIT = 3;

export type IssueSummaryRow = {
  id: string;
  companyId: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
  /** Who may give the `in_review` verdict; `null`/absent means anyone. */
  reviewPolicy?: IssueReviewPolicy | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  conversationAgentId?: string | null;
  conversationProjectId?: string | null;
  executionWorkspaceId?: string | null;
  createdAt: Date;
  updatedAt: Date;
  project: AttentionProjectRef | null;
  workspace: AttentionWorkspaceRef | null;
};

export type IssueSubjectRow = Omit<IssueSummaryRow, "project" | "workspace">;

export type PlanDocumentSummary = {
  title: string | null;
  body: string;
};

export type BlockingIssueSummary = {
  id: string | null;
  identifier: string | null;
  title: string | null;
  status?: string | null;
};

const LEGACY_PLUGIN_OPERATION_ORIGIN_KINDS = [
  "plugin:paperclipai.content-machine:case",
  "plugin:paperclipai.content-machine:evaluation",
  "plugin:paperclipai.content-machine:source-sync",
] as const;

const SEEDED_QUEUE_KEYS = DECISION_QUEUE_SEEDS.map((seed) => seed.key);
const WORK_PRODUCT_ISSUE_CHUNK_SIZE = 1_000;

/**
 * Load the exact set of issue ids in `companyId` that currently fail
 * `nonIdleSlackIssueCondition()` (`externalConversationStateSql() = 'waiting'`).
 *
 * Pre-filtering `chat_conversations` + `chat_endpoints` skips the correlated
 * 15-subplan check entirely when no waiting Slack or Speko conversation exists,
 * and evaluating `nonIdleSlackIssueCondition()` once over only those waiting
 * candidate ids avoids repeating its subplans across review, approval, and
 * issue-hydration queries.
 */
export async function loadIdleExternalChatIssueIds(db: Db, companyId: string): Promise<string[]> {
  const waitingCandidates = db.$with("waiting_external_chat_issues").as(
    db
      .selectDistinct({ issueId: chatConversations.issueId })
      .from(chatConversations)
      .innerJoin(chatEndpoints, and(
        eq(chatEndpoints.id, chatConversations.endpointId),
        eq(chatEndpoints.companyId, chatConversations.companyId),
      ))
      .where(and(
        eq(chatConversations.companyId, companyId),
        sql`${chatConversations.state} = 'waiting'`,
        isNotNull(chatConversations.issueId),
        sql`${chatEndpoints.provider} in ('slack', 'speko', 'microsoft-teams', 'discord')`,
        sql`${chatEndpoints.status} in ('active', 'verifying')`,
      )),
  );
  const idleRows = await db
    .with(waitingCandidates)
    .select({ id: issues.id })
    .from(waitingCandidates)
    .innerJoin(issues, and(
      eq(issues.id, waitingCandidates.issueId),
      eq(issues.companyId, companyId),
    ))
    .where(and(
      // Pre-filter columns that `externalConversationStateSql()` requires for
      // `'waiting'` so PostgreSQL skips the correlated subplan on other rows.
      sql`${issues.status} = 'in_review'`,
      isNull(issues.executionRunId),
      isNull(issues.monitorNextCheckAt),
      sql`not (${nonIdleSlackIssueCondition()})`,
    ));
  return idleRows.map((row) => row.id);
}

export function scopedNonIdleSlackIssueCondition(
  idleExternalChatIssueIds: readonly string[],
): SQL | undefined {
  if (idleExternalChatIssueIds.length === 0) return undefined;
  return sql<boolean>`not (${issues.id} = any(${sql.param([...idleExternalChatIssueIds])}::uuid[]))`;
}

export function scopedExecutionIssueCondition(
  idleExternalChatIssueIds: readonly string[],
): SQL {
  return and(
    visibleIssueCondition(),
    ne(issues.scope, "chat"),
    isNull(issues.conversationAgentId),
    scopedNonIdleSlackIssueCondition(idleExternalChatIssueIds),
  )!;
}

export function scopedAttentionIssueCondition(
  includeConversations: boolean,
  idleExternalChatIssueIds: readonly string[],
): SQL {
  const execution = scopedExecutionIssueCondition(idleExternalChatIssueIds);
  return includeConversations
    ? or(execution, and(visibleIssueCondition(), isNotNull(issues.conversationAgentId)))!
    : execution;
}

/**
 * An approval's first linked task must be visible work or a 1:1 chat. A chat
 * approval goes to the chat's person (PAP-15194).
 */
export function scopedApprovalAttentionIssueCondition(
  idleExternalChatIssueIds: readonly string[],
): SQL {
  const execution = scopedAttentionIssueCondition(true, idleExternalChatIssueIds);
  return sql`not exists (
    select 1 from issue_approvals linked where linked.company_id = ${approvals.companyId}
      and linked.approval_id = ${approvals.id} and linked.issue_id = ${firstApprovalIssueId()}
      and not exists (select 1 from ${issues} where ${issues.id} = linked.issue_id
        and ${issues.companyId} = ${approvals.companyId} and ${execution})
  )`;
}

export type FastBlockedAttentionRoot = {
  id: string;
  companyId: string;
  parentId: string | null;
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
  reviewPolicy: IssueReviewPolicy | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  executionRunId: string | null;
  unblockDescriptor: { owner: { userId: string } | { agentId: string } | "board"; action: string } | null;
  blockedTransitionAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

const BLOCKED_PRIORITY_RANK: Record<string, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

function blockedPriorityRank(priority: string): number {
  return BLOCKED_PRIORITY_RANK[priority] ?? 4;
}

/**
 * Load blocked-root rows matching the exact visibility, scope, plugin-operation,
 * and actor read predicates of `issueService.listBlockerAttentionRoots` without
 * the per-row `issue_comments`/`activity_log` sort subqueries or the tautological
 * `nonIdleSlackIssueCondition()` check (which can only match `in_review`).
 */
export async function loadBlockedAttentionRootsFast(
  db: Db,
  companyId: string,
  readCondition: SQL<boolean>,
): Promise<FastBlockedAttentionRoot[]> {
  const priorityOrder = sql`CASE ${issues.priority} WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`;
  const nonPluginOperation = sql<boolean>`NOT (
    ${issues.originKind} LIKE 'plugin:%:operation'
    OR ${issues.originKind} LIKE 'plugin:%:operation:%'
    OR ${inArray(issues.originKind, [...LEGACY_PLUGIN_OPERATION_ORIGIN_KINDS])}
  )`;
  const rows = await db
    .select({
      id: issues.id,
      companyId: issues.companyId,
      parentId: issues.parentId,
      identifier: issues.identifier,
      title: issues.title,
      status: issues.status,
      priority: issues.priority,
      reviewPolicy: issues.reviewPolicy,
      assigneeAgentId: issues.assigneeAgentId,
      assigneeUserId: issues.assigneeUserId,
      executionRunId: issues.executionRunId,
      unblockDescriptor: issues.unblockDescriptor,
      blockedTransitionAt: issues.blockedTransitionAt,
      createdAt: issues.createdAt,
      updatedAt: issues.updatedAt,
    })
    .from(issues)
    .where(and(
      eq(issues.companyId, companyId),
      sql`${issues.status} = 'blocked'`,
      visibleIssueCondition(),
      nonChatAndChannelIssueCondition(),
      nonPluginOperation,
      readCondition,
    ))
    .orderBy(priorityOrder, desc(issues.updatedAt), desc(issues.id));
  return rows.map((row) => ({
    ...row,
    reviewPolicy: row.reviewPolicy ?? null,
    unblockDescriptor: (row.unblockDescriptor ?? null) as FastBlockedAttentionRoot["unblockDescriptor"],
  }));
}

/**
 * Break exact-millisecond `updatedAt` ties among blocked issues targeting the
 * same terminal blocker using the exact `issueListOrderBy` tie-breaker
 * (`priority`, `GREATEST(updated_at, max_comment, max_activity) DESC`, `id DESC`).
 * Runs zero queries when no same-priority ties exist.
 */
export async function resolveTiedBlockedRootWinners<T extends { id: string; priority: string; updatedAt: Date }>(
  db: Db,
  companyId: string,
  tiedGroups: ReadonlyMap<string, T[]>,
): Promise<Map<string, T>> {
  const winners = new Map<string, T>();
  const issueIdsNeedingActivity = new Set<string>();
  const unresolvedGroups = new Map<string, T[]>();

  for (const [terminalIssueId, group] of tiedGroups) {
    let bestPriority = Infinity;
    for (const issue of group) {
      const rank = blockedPriorityRank(issue.priority);
      if (rank < bestPriority) bestPriority = rank;
    }
    const topPriority = group.filter((issue) => blockedPriorityRank(issue.priority) === bestPriority);
    if (topPriority.length === 1) {
      winners.set(terminalIssueId, topPriority[0]!);
      continue;
    }
    unresolvedGroups.set(terminalIssueId, topPriority);
    for (const issue of topPriority) issueIdsNeedingActivity.add(issue.id);
  }

  if (issueIdsNeedingActivity.size === 0) return winners;

  const ids = [...issueIdsNeedingActivity];
  const [commentRows, activityRows] = await Promise.all([
    db
      .select({
        issueId: issueComments.issueId,
        latestAt: sql<Date | null>`max(${issueComments.createdAt})`,
      })
      .from(issueComments)
      .where(and(
        eq(issueComments.companyId, companyId),
        sql`${issueComments.issueId} = any(${sql.param(ids)}::uuid[])`,
      ))
      .groupBy(issueComments.issueId),
    db
      .select({
        entityId: activityLog.entityId,
        latestAt: sql<Date | null>`max(${activityLog.createdAt})`,
      })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.entityType, "issue"),
        sql`${activityLog.entityId} = any(${sql.param(ids)}::text[])`,
        // Match `issueLatestLogAtExpr` so read marks, personal inbox changes,
        // and automatic read-projection recovery cleanups cannot shift winners.
        sql`not ${automaticReadRecoveryCleanupCondition()}`,
        notInArray(activityLog.action, [...ISSUE_LOCAL_INBOX_ACTIVITY_ACTIONS]),
      ))
      .groupBy(activityLog.entityId),
  ]);

  const latestCommentMs = new Map(commentRows.map((row) => [row.issueId, row.latestAt ? new Date(row.latestAt).getTime() : 0]));
  const latestActivityMs = new Map(activityRows.map((row) => [row.entityId, row.latestAt ? new Date(row.latestAt).getTime() : 0]));

  for (const [terminalIssueId, group] of unresolvedGroups) {
    let best = group[0]!;
    let bestActivity = Math.max(best.updatedAt.getTime(), latestCommentMs.get(best.id) ?? 0, latestActivityMs.get(best.id) ?? 0);
    for (let index = 1; index < group.length; index += 1) {
      const candidate = group[index]!;
      const candidateActivity = Math.max(
        candidate.updatedAt.getTime(),
        latestCommentMs.get(candidate.id) ?? 0,
        latestActivityMs.get(candidate.id) ?? 0,
      );
      const candidateUpdatedMs = candidate.updatedAt.getTime();
      const bestUpdatedMs = best.updatedAt.getTime();
      if (
        candidateActivity > bestActivity
        || (candidateActivity === bestActivity && candidateUpdatedMs > bestUpdatedMs)
        || (candidateActivity === bestActivity && candidateUpdatedMs === bestUpdatedMs && candidate.id > best.id)
      ) {
        best = candidate;
        bestActivity = candidateActivity;
      }
    }
    winners.set(terminalIssueId, best);
  }

  return winners;
}

export type DeferredIssueContext = {
  companyId: string;
  status: string;
  executionWorkspaceId: string | null;
  project: AttentionProjectRef | null;
  workspace: AttentionWorkspaceRef | null;
};

/**
 * Hydrate project, workspace, status, and executionWorkspaceId presentation
 * context only for the issues referenced by the final returned page of
 * attention cards. When `options?.alreadyReadChecked` is true (issues already
 * passed `readCondition` during `attention_sources`), omit re-evaluating the
 * recursive `readCondition` subplan.
 */
export async function loadIssueContextByIds(
  db: Db,
  companyId: string,
  issueIds: readonly string[],
  readCondition: SQL<boolean>,
  options?: { alreadyReadChecked?: boolean },
): Promise<Map<string, DeferredIssueContext>> {
  const uniqueIds = [...new Set(issueIds)];
  if (uniqueIds.length === 0) return new Map();
  const rows = await db
    .select({
      id: issues.id,
      companyId: issues.companyId,
      status: issues.status,
      executionWorkspaceId: issues.executionWorkspaceId,
      projectId: projects.id,
      projectName: projects.name,
      projectColor: projects.color,
      projectIcon: projects.icon,
      workspaceId: projectWorkspaces.id,
      workspaceName: projectWorkspaces.name,
    })
    .from(issues)
    .leftJoin(projects, and(eq(issues.projectId, projects.id), eq(projects.companyId, companyId)))
    .leftJoin(projectWorkspaces, and(
      eq(issues.projectWorkspaceId, projectWorkspaces.id),
      eq(projectWorkspaces.companyId, companyId),
    ))
    .where(and(
      eq(issues.companyId, companyId),
      inUuidArray(issues.id, uniqueIds),
      options?.alreadyReadChecked ? undefined : readCondition,
    ));
  return new Map(rows.map((row) => [row.id, {
    companyId: row.companyId,
    status: row.status,
    executionWorkspaceId: row.executionWorkspaceId,
    project: row.projectId && row.projectName
      ? {
          id: row.projectId,
          name: row.projectName,
          urlKey: deriveProjectUrlKey(row.projectName, row.projectId),
          color: row.projectColor,
          icon: row.projectIcon,
        }
      : null,
    workspace: row.workspaceId && row.workspaceName
      ? { id: row.workspaceId, name: row.workspaceName }
      : null,
  }]));
}

export type QueueMembershipRow = {
  sourceKind: string;
  sourceId: string;
  key: string;
  title: string;
  retentionDays: number | null;
};

function attentionSeedIssueId(item: AttentionItem): string | null {
  if (item.subject.kind === "issue") return item.subject.id;
  if (item.relatedIssue?.kind === "issue") return item.relatedIssue.id;
  const metaIssueId = item.subject.metadata?.issueId ?? item.subject.metadata?.originIssueId;
  return typeof metaIssueId === "string" && metaIssueId.length > 0 ? metaIssueId : null;
}

async function queryQueueMemberships(
  db: Db,
  companyId: string,
  queuePredicate: SQL | undefined,
): Promise<QueueMembershipRow[]> {
  if (!queuePredicate) return [];
  return db
    .select({
      sourceKind: decisionQueueItems.sourceKind,
      sourceId: decisionQueueItems.sourceId,
      key: decisionQueues.key,
      title: decisionQueues.title,
      retentionDays: decisionQueues.retentionDays,
    })
    .from(decisionQueueItems)
    .innerJoin(decisionQueues, and(
      eq(decisionQueueItems.queueId, decisionQueues.id),
      eq(decisionQueues.companyId, companyId),
    ))
    .where(and(eq(decisionQueueItems.companyId, companyId), queuePredicate))
    .orderBy(asc(decisionQueues.title), asc(decisionQueues.key));
}

/**
 * Steady-state read-only fast path for seeded decision queues plus queue and
 * triage lookup. Only invokes `decisionQueueService.materializeSeededQueues`
 * (and its `FOR UPDATE` transactions) when a matching seeded queue or queue
 * membership is genuinely missing.
 */
export async function materializeAndReadQueueAndTriage(
  writeDb: Db,
  readDb: Db,
  companyId: string,
  items: AttentionItem[],
  options?: {
    preloadedTriageRows?: Array<typeof decisionTriage.$inferSelect>;
  },
): Promise<{
  queueRows: QueueMembershipRow[];
  triageRows: Array<typeof decisionTriage.$inferSelect>;
  materialized: boolean;
}> {
  if (items.length === 0) {
    return { queueRows: [], triageRows: [], materialized: false };
  }

  const queuePredicate = groupedSourcePredicate(
    decisionQueueItems.sourceKind,
    decisionQueueItems.sourceId,
    items,
  );
  const triagePredicate = options?.preloadedTriageRows
    ? undefined
    : groupedSourcePredicate(
        decisionTriage.sourceKind,
        decisionTriage.sourceId,
        items,
      );
  const prCandidateIssueIds = [
    ...new Set(items.map(attentionSeedIssueId).filter((id): id is string => Boolean(id))),
  ];

  const [seededQueues, prIssueIds, initialQueueRows, triageRows] = await Promise.all([
    readDb
      .select({
        id: decisionQueues.id,
        key: decisionQueues.key,
        seedRulesEnabled: decisionQueues.seedRulesEnabled,
      })
      .from(decisionQueues)
      .where(and(
        eq(decisionQueues.companyId, companyId),
        inArray(decisionQueues.key, SEEDED_QUEUE_KEYS),
      )),
    (async () => {
      if (prCandidateIssueIds.length === 0) return new Set<string>();
      const chunks: string[][] = [];
      for (let start = 0; start < prCandidateIssueIds.length; start += WORK_PRODUCT_ISSUE_CHUNK_SIZE) {
        chunks.push(prCandidateIssueIds.slice(start, start + WORK_PRODUCT_ISSUE_CHUNK_SIZE));
      }
      const chunkRows = await Promise.all(
        chunks.map((chunk) =>
          readDb
            .select({ issueId: issueWorkProducts.issueId })
            .from(issueWorkProducts)
            .where(and(
              pullRequestSeedProductCondition(companyId),
              sql`${issueWorkProducts.issueId} = any(${sql.param(chunk)}::uuid[])`,
            )),
        ),
      );
      const found = new Set<string>();
      for (const rows of chunkRows) {
        for (const row of rows) found.add(row.issueId);
      }
      return found;
    })(),
    queryQueueMemberships(readDb, companyId, queuePredicate),
    options?.preloadedTriageRows
      ? Promise.resolve(options.preloadedTriageRows)
      : triagePredicate
        ? readDb
            .select()
            .from(decisionTriage)
            .where(and(eq(decisionTriage.companyId, companyId), triagePredicate))
        : Promise.resolve([]),
  ]);

  const queueByKey = new Map(seededQueues.map((row) => [row.key, row]));
  const existingMembership = new Set(
    initialQueueRows.map((row) => `${row.key}:${row.sourceKind}:${row.sourceId}`),
  );
  const missingBySourceKey = new Map<string, AttentionItem>();

  const collectMissingForSeed = (seedKey: string, matching: AttentionItem[]) => {
    if (matching.length === 0) return;
    const queue = queueByKey.get(seedKey);
    if (queue && !queue.seedRulesEnabled) return;
    for (const item of matching) {
      const membershipKey = `${seedKey}:${item.sourceKind}:${item.subject.id}`;
      if (!queue || !existingMembership.has(membershipKey)) {
        missingBySourceKey.set(`${item.sourceKind}:${item.subject.id}`, item);
      }
    }
  };

  const prMatches: AttentionItem[] = [];
  const planMatches: AttentionItem[] = [];
  const questionMatches: AttentionItem[] = [];
  for (const item of items) {
    const issueId = attentionSeedIssueId(item);
    if (issueId && prIssueIds.has(issueId)) prMatches.push(item);
    if (item.sourceKind === "issue_thread_interaction" && item.subject.metadata?.isPlanTarget === true) {
      planMatches.push(item);
    }
    if (item.sourceKind === "issue_thread_interaction" && item.subject.metadata?.kind === "ask_user_questions") {
      questionMatches.push(item);
    }
  }

  collectMissingForSeed("prs", prMatches);
  collectMissingForSeed("plans", planMatches);
  collectMissingForSeed("questions", questionMatches);

  if (missingBySourceKey.size === 0) {
    return { queueRows: initialQueueRows, triageRows, materialized: false };
  }

  await decisionQueueService(writeDb).materializeSeededQueues(companyId, [...missingBySourceKey.values()]);
  const refreshedQueueRows = await queryQueueMemberships(readDb, companyId, queuePredicate);
  return { queueRows: refreshedQueueRows, triageRows, materialized: true };
}

export async function issueSummaryMap(
  db: Db,
  companyId: string,
  issueIds: Array<string | null | undefined>,
  readCondition: SQL<boolean> = sql<boolean>`true`,
  includeConversations = false,
  /** False for a count: the same tasks, without their project and workspace. */
  includeContext = true,
  idleExternalChatIssueIds?: readonly string[],
) {
  const ids = [...new Set(issueIds.filter((value): value is string => Boolean(value)))];
  if (ids.length === 0) return new Map<string, IssueSummaryRow>();
  const visibilityCondition = idleExternalChatIssueIds !== undefined
    ? scopedAttentionIssueCondition(includeConversations, idleExternalChatIssueIds)
    : attentionIssueCondition(includeConversations);
  const readable = and(
    eq(issues.companyId, companyId),
    sql`${issues.id} = any(${sql.param(ids)}::uuid[])`,
    visibilityCondition,
    readCondition,
  );
  if (!includeContext) {
    const subjectRows = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
        priority: issues.priority,
        reviewPolicy: issues.reviewPolicy,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        conversationAgentId: issues.conversationAgentId,
        conversationProjectId: issues.conversationProjectId,
        executionWorkspaceId: issues.executionWorkspaceId,
        createdAt: issues.createdAt,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .where(readable);
    return new Map<string, IssueSummaryRow>(subjectRows.map((row) => [row.id, {
      ...row,
      reviewPolicy: row.reviewPolicy ?? null,
      project: null,
      workspace: null,
    }]));
  }
  const rows = await db
    .select({
      id: issues.id,
      companyId: issues.companyId,
      identifier: issues.identifier,
      title: issues.title,
      status: issues.status,
      priority: issues.priority,
      reviewPolicy: issues.reviewPolicy,
      assigneeAgentId: issues.assigneeAgentId,
      assigneeUserId: issues.assigneeUserId,
      conversationAgentId: issues.conversationAgentId,
      conversationProjectId: issues.conversationProjectId,
      executionWorkspaceId: issues.executionWorkspaceId,
      createdAt: issues.createdAt,
      updatedAt: issues.updatedAt,
      projectId: projects.id,
      projectName: projects.name,
      projectColor: projects.color,
      projectIcon: projects.icon,
      workspaceId: projectWorkspaces.id,
      workspaceName: projectWorkspaces.name,
    })
    .from(issues)
    .leftJoin(projects, and(eq(issues.projectId, projects.id), eq(projects.companyId, companyId)))
    .leftJoin(projectWorkspaces, and(
      eq(issues.projectWorkspaceId, projectWorkspaces.id),
      eq(projectWorkspaces.companyId, companyId),
    ))
    .where(readable);
  return new Map<string, IssueSummaryRow>(rows.map((row) => [row.id, {
    id: row.id,
    companyId: row.companyId,
    identifier: row.identifier,
    title: row.title,
    status: row.status,
    priority: row.priority,
    reviewPolicy: row.reviewPolicy ?? null,
    assigneeAgentId: row.assigneeAgentId,
    assigneeUserId: row.assigneeUserId,
    conversationAgentId: row.conversationAgentId,
    conversationProjectId: row.conversationProjectId,
    executionWorkspaceId: row.executionWorkspaceId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    project: row.projectId && row.projectName ? {
      id: row.projectId,
      name: row.projectName,
      urlKey: deriveProjectUrlKey(row.projectName, row.projectId),
      color: row.projectColor,
      icon: row.projectIcon,
    } : null,
    workspace: row.workspaceId && row.workspaceName ? {
      id: row.workspaceId,
      name: row.workspaceName,
    } : null,
  }]));
}

export async function issueImageMap(
  db: Db,
  companyId: string,
  issueIds: Array<string | null | undefined>,
  _readCondition?: SQL<boolean>,
) {
  const ids = [...new Set(issueIds.filter((value): value is string => Boolean(value)))];
  if (ids.length === 0) return new Map<string, AttentionDetailImage[]>();
  const rankedImages = db
    .select({
      issueId: issueAttachments.issueId,
      assetId: issueAttachments.assetId,
      originalFilename: assets.originalFilename,
      rn: sql<number>`row_number() over (partition by ${issueAttachments.issueId} order by ${issueAttachments.createdAt} asc, ${issueAttachments.id} asc)`.as("rn"),
    })
    .from(issueAttachments)
    .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
    .where(and(
      eq(issueAttachments.companyId, companyId),
      eq(assets.companyId, companyId),
      inUuidArray(issueAttachments.issueId, ids),
      sql`${assets.contentType} like 'image/%'`,
    ))
    .as("ranked_images");

  const rows = await db
    .select({
      issueId: rankedImages.issueId,
      assetId: rankedImages.assetId,
      originalFilename: rankedImages.originalFilename,
    })
    .from(rankedImages)
    .where(sql`${rankedImages.rn} <= ${DETAIL_IMAGE_LIMIT}`)
    .orderBy(asc(rankedImages.issueId), asc(rankedImages.rn));

  const map = new Map<string, AttentionDetailImage[]>();
  for (const row of rows) {
    const images = map.get(row.issueId) ?? [];
    images.push({ assetId: row.assetId, alt: row.originalFilename ?? null });
    map.set(row.issueId, images);
  }
  return map;
}

export async function planDocumentMap(
  db: Db,
  companyId: string,
  issueIds: Array<string | null | undefined>,
  _readCondition?: SQL<boolean>,
) {
  const ids = [...new Set(issueIds.filter((value): value is string => Boolean(value)))];
  if (ids.length === 0) return new Map<string, PlanDocumentSummary>();
  const strippedBacktickFences = sql`regexp_replace(left(${documents.latestBody}, 4096), '\`\`\`.*?\`\`\`', ' ', 'g')`;
  const strippedClosedFences = sql`regexp_replace(${strippedBacktickFences}, '~~~.*?~~~', ' ', 'g')`;
  const strippedCutOffBackticks = sql`regexp_replace(${strippedClosedFences}, '\`\`\`.*$', ' ')`;
  const strippedAllFences = sql`regexp_replace(${strippedCutOffBackticks}, '~~~.*$', ' ')`;
  const rows = await db
    .select({
      issueId: issueDocuments.issueId,
      title: documents.title,
      // Slice the first 4 KB TOAST prefix, strip closed backtick/tilde fenced
      // code blocks in separate non-greedy passes (avoiding POSIX `|` greedy
      // promotion across multiple blocks) and drop any trailing cut-off fence
      // before taking 1 KB.
      body: sql<string>`left(${strippedAllFences}, 1024)`,
    })
    .from(issueDocuments)
    .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
    .where(and(
      eq(issueDocuments.companyId, companyId),
      eq(documents.companyId, companyId),
      eq(issueDocuments.key, "plan"),
      inUuidArray(issueDocuments.issueId, ids),
    ));
  return new Map(rows.map((row) => [row.issueId, { title: row.title, body: row.body }]));
}

export async function blockingIssueMap(
  db: Db,
  companyId: string,
  blockedIssueIds: Array<string | null | undefined>,
  readCondition: SQL<boolean> = sql<boolean>`true`,
) {
  const ids = [...new Set(blockedIssueIds.filter((value): value is string => Boolean(value)))];
  if (ids.length === 0) return new Map<string, BlockingIssueSummary>();
  const rows = await db
    .selectDistinctOn([issueRelations.relatedIssueId], {
      blockedIssueId: issueRelations.relatedIssueId,
      id: issues.id,
      identifier: issues.identifier,
      title: issues.title,
      status: issues.status,
    })
    .from(issueRelations)
    .innerJoin(issues, eq(issueRelations.issueId, issues.id))
    .where(and(
      eq(issueRelations.companyId, companyId),
      eq(issues.companyId, companyId),
      eq(issueRelations.type, "blocks"),
      inUuidArray(issueRelations.relatedIssueId, ids),
      isNull(issues.hiddenAt),
      notInArray(issues.status, ["done", "cancelled"]),
      readCondition,
    ))
    .orderBy(asc(issueRelations.relatedIssueId), asc(issueRelations.createdAt), asc(issueRelations.id));
  return new Map<string, BlockingIssueSummary>(
    rows.map((row) => [row.blockedIssueId, { id: row.id, identifier: row.identifier, title: row.title, status: row.status }]),
  );
}

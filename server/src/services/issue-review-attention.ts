import { and, eq, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import {
  agentWakeupRequests,
  agents,
  approvals,
  authUsers,
  chatConversations,
  chatEndpoints,
  heartbeatRuns,
  issueApprovals,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
  toolActionDeliveries,
  toolActionRequests,
} from "@paperclipai/db";
import type {
  IssueReviewAttention,
  IssueReviewAttentionPath,
} from "@paperclipai/shared";
import type {
  AttentionReadSpanAttributes,
  AttentionReviewLivenessSubPhase,
  AttentionReviewLivenessTracer,
} from "./attention-read-timing.js";
import {
  ISSUE_BATCH_CHUNK_CONCURRENCY,
  mapWithConcurrency,
} from "./issue-comment-stats.js";
import { issueThreadInteractionAttentionAgentAllowed } from "./issue-thread-interaction-resolution.js";
import { visibleIssueCondition } from "./issue-visibility.js";
import {
  createExternalReviewWaitReader,
  type ExternalReviewWaitReader,
} from "./native-runtime/external-review-wait.js";
import {
  classifyIssueGraphLiveness,
  createIssueReviewPathClassifier,
  type IssueGraphLivenessInput,
} from "./recovery/issue-graph-liveness.js";
import {
  parseIssueGraphLivenessIncidentKey,
  RECOVERY_ORIGIN_KINDS,
} from "./recovery/origins.js";
import { nonIdleSlackIssueCondition } from "./slack-conversation-state.js";
import { activeWakeupRequestStatusCondition } from "./successful-run-handoff-state.js";

const REVIEW_ATTENTION_ISSUE_CHUNK_SIZE = 500;
const TOOL_ACTION_RESPONSE_PREFIX = "tool-action-response:";
const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type IssueRow = typeof issues.$inferSelect;

export type IssueReviewAttentionInput = Pick<
  IssueRow,
  "id" | "companyId" | "status"
> & {
  externalConversationState?: "active" | "waiting" | null;
};

export type ReviewAttentionAgentRow = {
  id: string;
  companyId: string;
  name: string;
  role: string;
  title?: string | null;
  status: string;
  reportsTo: string | null;
};

type SelectedReviewIssue = {
  id: string;
  companyId: string;
  identifier: string | null;
  title: string;
  status: string;
  projectId?: string | null;
  goalId?: string | null;
  parentId?: string | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  createdByAgentId: string | null;
  createdByUserId?: string | null;
  conversationAgentId: string | null;
  conversationUserId: string | null;
  conversationState: "active" | "waiting" | null;
  executionRunId?: string | null;
  executionPolicy: Record<string, unknown> | null;
  executionState: Record<string, unknown> | null;
  monitorNextCheckAt: Date | null;
  monitorAttemptCount: number | null;
  lastStatusDecisionId: string | null;
  updatedAt: Date;
};

export type PreloadedReviewAttentionIssue = SelectedReviewIssue & {
  externalConversationState: "active" | "waiting" | null;
};

export type ListReviewAttentionOptions = {
  readExternalReviewWaits?: ExternalReviewWaitReader;
  traceSubPhase?: AttentionReviewLivenessTracer;
  /**
   * Optional facts already loaded in the same attention read pass.
   * Callers must only supply complete company/suspect-scoped sets loaded under
   * the same visibility and read predicates so classification stays equivalent.
   */
  preloaded?: {
    reviewIssues?: readonly PreloadedReviewAttentionIssue[];
    agents?: readonly ReviewAttentionAgentRow[];
    /** True when the caller already excluded any review with an active/escalated recovery action. */
    noActiveRecoveryActions?: boolean;
    /** True when the caller already excluded any review with a pending or revision_requested approval. */
    noPendingOrRevisionRequestedApprovals?: boolean;
  };
};

// What the review classification reads of a task. It never reads the
// description, so a request for many reviews does not load every task body.
const reviewAttentionIssueSelect = {
  id: issues.id,
  companyId: issues.companyId,
  identifier: issues.identifier,
  title: issues.title,
  status: issues.status,
  projectId: issues.projectId,
  goalId: issues.goalId,
  parentId: issues.parentId,
  assigneeAgentId: issues.assigneeAgentId,
  assigneeUserId: issues.assigneeUserId,
  createdByAgentId: issues.createdByAgentId,
  createdByUserId: issues.createdByUserId,
  conversationAgentId: issues.conversationAgentId,
  conversationUserId: issues.conversationUserId,
  conversationState: issues.conversationState,
  executionRunId: issues.executionRunId,
  executionPolicy: issues.executionPolicy,
  executionState: issues.executionState,
  monitorNextCheckAt: issues.monitorNextCheckAt,
  monitorAttemptCount: issues.monitorAttemptCount,
  lastStatusDecisionId: issues.lastStatusDecisionId,
  updatedAt: issues.updatedAt,
};

type ActiveRunRow = { id: string; companyId: string; issueId: string | null; agentId: string; status: string; createdAt: Date };
type ActiveWakeRow = { id: string; companyId: string; issueId: string | null; agentId: string; status: string; reason: string | null; idempotencyKey: string | null; runId: string | null; createdAt: Date };
type ToolDeliveryCandidateRow = { id: string; companyId: string; issueId: string; agentId: string | null; createdAt: Date };
type InteractionRow = { id: string; companyId: string; issueId: string; status: string; kind: string; createdByAgentId: string | null; sourceRunId: string | null; addresseeAgentId: string | null; effectiveResolverPolicy: string; resolverPolicyProvenance: string | null; createdAt: Date };
type ApprovalOrRecoveryActionRow = { id: string; companyId: string; issueId: string; status: string; createdAt: Date };
type RecoveryIssueRow = { id: string; companyId: string; originKind: string; originId: string | null; status: string; createdAt: Date };

function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function chunkList<T>(values: T[], size: number): T[][] {
  if (values.length === 0) return [];
  const chunks: T[][] = [];
  for (let i = 0; i < values.length; i += size) {
    chunks.push(values.slice(i, i + size));
  }
  return chunks;
}

function reviewPathLabel(
  kind: IssueReviewAttentionPath["kind"],
  detail?: string | null,
) {
  switch (kind) {
    case "execution_participant":
      return "Execution review participant";
    case "interaction":
      return detail
        ? `Pending ${detail.replaceAll("_", " ")}`
        : "Pending issue interaction";
    case "approval":
      return "Linked approval";
    case "monitor":
      return "Scheduled review monitor";
    case "external_response":
      return "Waiting for an external update";
    case "human_reviewer":
      return "Human reviewer";
    case "active_run":
      return "Active review run";
    case "queued_wake":
      return detail
        ? `Queued ${detail.replaceAll("_", " ")} wake`
        : "Queued review wake";
    case "recovery":
      return "Open review recovery";
  }
}

export function reviewAttentionNone(): IssueReviewAttention {
  return { state: "none", paths: [], reason: null };
}

/**
 * Scalar preconditions matching `SLACK_WAITING_SCALAR_PRECONDITIONS` in
 * `slack-conversation-state.ts`. Rows failing any precondition cannot evaluate
 * `externalConversationStateSql()` to `'waiting'`.
 */
function meetsSlackWaitingScalarPreconditions(issue: SelectedReviewIssue): boolean {
  if (issue.status !== "in_review") return false;
  if (!issue.assigneeAgentId) return false;
  if (issue.executionRunId !== null && issue.executionRunId !== undefined) return false;
  if (issue.monitorNextCheckAt !== null) return false;
  const executionState = parseObject(issue.executionState);
  const stateStatus = typeof executionState.status === "string" ? executionState.status : "";
  if (stateStatus === "pending" || stateStatus === "changes_requested") return false;
  const monitor = parseObject(executionState.monitor);
  const monitorStatus = typeof monitor.status === "string" ? monitor.status : "";
  if (monitorStatus === "scheduled" || monitorStatus === "triggered") return false;
  return true;
}

function parseToolActionContinuationRequestId(idempotencyKey: string | null | undefined): string | null {
  if (!idempotencyKey || !idempotencyKey.startsWith(TOOL_ACTION_RESPONSE_PREFIX)) return null;
  const requestId = idempotencyKey.slice(TOOL_ACTION_RESPONSE_PREFIX.length);
  return CANONICAL_UUID_RE.test(requestId) ? requestId : null;
}

async function excludeIdleSlackReviewIssues(
  dbOrTx: any,
  companyId: string,
  unknownSlackRows: SelectedReviewIssue[],
): Promise<Set<string>> {
  const candidateIds = unknownSlackRows
    .filter(meetsSlackWaitingScalarPreconditions)
    .map((row) => row.id);
  if (candidateIds.length === 0) return new Set();

  // Pre-filter via `chat_conversations` + `chat_endpoints` so non-Slack issues
  // never execute the 15-subplan correlated `nonIdleSlackIssueCondition()`.
  const waitingChatRows = await dbOrTx
    .selectDistinct({ issueId: chatConversations.issueId })
    .from(chatConversations)
    .innerJoin(
      chatEndpoints,
      and(
        eq(chatEndpoints.id, chatConversations.endpointId),
        eq(chatEndpoints.companyId, chatConversations.companyId),
      ),
    )
    .where(
      and(
        eq(chatConversations.companyId, companyId),
        sql`${chatConversations.issueId} = any(${sql.param(candidateIds)}::uuid[])`,
        sql`${chatConversations.state} = 'waiting'`,
        sql`${chatEndpoints.provider} IN ('slack', 'speko')`,
        sql`${chatEndpoints.status} IN ('active', 'verifying')`,
      ),
    );
  const waitingIssueIds = (waitingChatRows as Array<{ issueId: string | null }>)
    .map((row) => row.issueId)
    .filter((id): id is string => Boolean(id));
  if (waitingIssueIds.length === 0) return new Set();

  const idleRows = await dbOrTx
    .select({ id: issues.id })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, companyId),
        sql`${issues.id} = any(${sql.param(waitingIssueIds)}::uuid[])`,
        sql`not (${nonIdleSlackIssueCondition()})`,
      ),
    );
  return new Set((idleRows as Array<{ id: string }>).map((row) => row.id));
}

function queryToolActionDeliveryCandidates(
  dbOrTx: any,
  companyId: string,
  extraWhere: SQL | undefined,
): Promise<ToolDeliveryCandidateRow[]> {
  return dbOrTx
    .select({
      id: toolActionDeliveries.actionRequestId,
      companyId: toolActionDeliveries.companyId,
      issueId: toolActionDeliveries.issueId,
      agentId: toolActionRequests.requestedByAgentId,
      createdAt: toolActionDeliveries.createdAt,
    })
    .from(toolActionDeliveries)
    .innerJoin(
      toolActionRequests,
      and(
        eq(toolActionRequests.id, toolActionDeliveries.actionRequestId),
        eq(toolActionRequests.companyId, companyId),
      ),
    )
    .innerJoin(
      issueThreadInteractions,
      and(
        eq(issueThreadInteractions.id, toolActionDeliveries.interactionId),
        eq(issueThreadInteractions.companyId, companyId),
      ),
    )
    .innerJoin(
      issues,
      and(
        eq(issues.id, toolActionDeliveries.issueId),
        eq(issues.companyId, companyId),
        eq(issues.assigneeAgentId, toolActionRequests.requestedByAgentId),
      ),
    )
    .innerJoin(
      agents,
      and(
        eq(agents.id, toolActionRequests.requestedByAgentId),
        eq(agents.companyId, companyId),
      ),
    )
    .where(and(eq(toolActionDeliveries.companyId, companyId), extraWhere));
}

export async function listIssueReviewAttentionMap(
  dbOrTx: any,
  companyId: string,
  issueRows: IssueReviewAttentionInput[],
  readExternalReviewWaitsOrOptions?: ExternalReviewWaitReader | ListReviewAttentionOptions,
): Promise<Map<string, IssueReviewAttention>> {
  const options: ListReviewAttentionOptions =
    typeof readExternalReviewWaitsOrOptions === "function"
      ? { readExternalReviewWaits: readExternalReviewWaitsOrOptions }
      : (readExternalReviewWaitsOrOptions ?? {});
  const traceSubPhase = options.traceSubPhase;
  const runSubPhase = <T>(
    subPhase: AttentionReviewLivenessSubPhase,
    work: (setAttrs: (attrs: AttentionReadSpanAttributes) => void) => Promise<T>,
    attributes?: AttentionReadSpanAttributes,
  ): Promise<T> =>
    traceSubPhase ? traceSubPhase(subPhase, work, attributes) : work(() => undefined);

  const readExternalReviewWaits: ExternalReviewWaitReader =
    options.readExternalReviewWaits ??
    createExternalReviewWaitReader(
      dbOrTx,
      companyId,
      undefined,
      traceSubPhase ? { traceSubPhase } : undefined,
    );

  const result = new Map<string, IssueReviewAttention>();
  for (const row of issueRows) result.set(row.id, reviewAttentionNone());

  const preloaded = options.preloaded;
  let reviewIssues: SelectedReviewIssue[] = [];

  if (preloaded?.reviewIssues) {
    for (const row of preloaded.reviewIssues) {
      if (row.companyId !== companyId || row.status !== "in_review") continue;
      if (row.externalConversationState === "waiting") continue;
      reviewIssues.push(row);
    }
    if (traceSubPhase) {
      await runSubPhase(
        "load_issues",
        async () => undefined,
        {
          "attention.read.review_liveness.skipped_issue_refetch": true,
          "attention.read.review_liveness.active_review_count": reviewIssues.length,
        },
      );
    }
  } else {
    const knownNonWaitingReviewIds: string[] = [];
    const unknownSlackReviewIds: string[] = [];
    for (const row of issueRows) {
      if (row.companyId !== companyId || row.status !== "in_review") continue;
      if (row.externalConversationState === "waiting") continue;
      if (row.externalConversationState !== undefined) {
        knownNonWaitingReviewIds.push(row.id);
      } else {
        unknownSlackReviewIds.push(row.id);
      }
    }
    if (knownNonWaitingReviewIds.length === 0 && unknownSlackReviewIds.length === 0) {
      return result;
    }

    const allTargetIds = [...knownNonWaitingReviewIds, ...unknownSlackReviewIds];
    const unknownSlackIdSet = new Set(unknownSlackReviewIds);

    reviewIssues = await runSubPhase(
      "load_issues",
      async (setAttrs) => {
        const reviewChunks = await mapWithConcurrency<string[], SelectedReviewIssue[]>(
          chunkList(allTargetIds, REVIEW_ATTENTION_ISSUE_CHUNK_SIZE),
          ISSUE_BATCH_CHUNK_CONCURRENCY,
          async (chunk) =>
            dbOrTx
              .select(reviewAttentionIssueSelect)
              .from(issues)
              .where(
                and(
                  eq(issues.companyId, companyId),
                  sql`${issues.id} = any(${sql.param(chunk)}::uuid[])`,
                ),
              ),
        );
        const fetched: SelectedReviewIssue[] = [];
        for (const rows of reviewChunks) fetched.push(...rows);
        if (unknownSlackIdSet.size === 0 || fetched.length === 0) {
          setAttrs({
            "attention.read.review_liveness.skipped_issue_refetch": false,
            "attention.read.review_liveness.active_review_count": fetched.length,
          });
          return fetched;
        }
        const unknownRows = fetched.filter((row) => unknownSlackIdSet.has(row.id));
        const idleSlackIds = await excludeIdleSlackReviewIssues(dbOrTx, companyId, unknownRows);
        const kept = idleSlackIds.size > 0
          ? fetched.filter((row) => !idleSlackIds.has(row.id))
          : fetched;
        setAttrs({
          "attention.read.review_liveness.skipped_issue_refetch": false,
          "attention.read.review_liveness.active_review_count": kept.length,
        });
        return kept;
      },
    );
  }

  if (reviewIssues.length === 0) return result;

  const activeReviewIds = reviewIssues.map((issue) => issue.id);
  const reviewIdSet = new Set(activeReviewIds);
  const externalWaitCandidateIds = reviewIssues
    .filter((issue) => issue.lastStatusDecisionId !== null && issue.assigneeAgentId !== null)
    .map((issue) => issue.id);

  const userIds = new Set<string>();
  for (const issue of reviewIssues) {
    if (issue.assigneeUserId) userIds.add(issue.assigneeUserId);
    const participant = parseObject(issue.executionState).currentParticipant;
    if (
      participant &&
      typeof participant === "object" &&
      !Array.isArray(participant)
    ) {
      const userId = (participant as Record<string, unknown>).userId;
      if (typeof userId === "string") userIds.add(userId);
    }
  }

  // Wave 1: bounded, index-backed reads with literal status/origin predicates
  // and `= ANY($2::...)` array parameters so PostgreSQL preserves partial and
  // composite index plans under both custom and generic prepared plans.
  // Start `external_waits` first so its multi-round-trip chain claims a slot
  // immediately under `ATTENTION_READ_CONCURRENCY` and overlaps the single-hop
  // liveness queries and tool-continuation follow-up.
  const externalWaitsPromise = externalWaitCandidateIds.length > 0
    ? runSubPhase(
        "external_waits",
        async (setAttrs) => {
          const waits = await readExternalReviewWaits(externalWaitCandidateIds);
          setAttrs({ "attention.read.review_liveness.row_count": waits.length });
          return waits;
        },
        { "attention.read.review_liveness.external_wait_candidate_count": externalWaitCandidateIds.length },
      )
    : Promise.resolve([]);

  const companyActiveRunsPromise = runSubPhase("active_runs", async (setAttrs) => {
    // Literal active statuses guarantee index scans on `(company_id, status)`
    // under generic prepared plans instead of bitmap-scanning historical runs
    // by `context_snapshot->>'issueId'`.
    const rows = (await dbOrTx
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        issueId: sql<string | null>`coalesce(${heartbeatRuns.contextSnapshot} ->> 'issueId', ${heartbeatRuns.contextSnapshot} ->> 'taskId')`,
        agentId: heartbeatRuns.agentId,
        status: heartbeatRuns.status,
        createdAt: heartbeatRuns.createdAt,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          sql`${heartbeatRuns.status} IN ('queued', 'running')`,
        ),
      )) as ActiveRunRow[];
    setAttrs({ "attention.read.review_liveness.row_count": rows.length });
    return rows;
  });

  const companyActiveWakesPromise = runSubPhase("wakes", async (setAttrs) => {
    // Scans the small partial index `agent_wakeup_requests_company_active_issue_idx`
    // (`WHERE status IN ('queued', 'deferred_issue_execution', 'claimed')`) with
    // 1 parameter, returning both active review wakes and active
    // `tool-action-response:*` continuations in a single read.
    const rows = (await dbOrTx
      .select({
        id: agentWakeupRequests.id,
        companyId: agentWakeupRequests.companyId,
        issueId: sql<string | null>`coalesce(
          ${agentWakeupRequests.payload} ->> 'issueId',
          ${agentWakeupRequests.payload} ->> 'taskId',
          ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId',
          ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId'
        )`,
        agentId: agentWakeupRequests.agentId,
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        idempotencyKey: agentWakeupRequests.idempotencyKey,
        runId: agentWakeupRequests.runId,
        createdAt: agentWakeupRequests.requestedAt,
      })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.companyId, companyId),
          activeWakeupRequestStatusCondition(),
        ),
      )) as ActiveWakeRow[];
    setAttrs({ "attention.read.review_liveness.row_count": rows.length });
    return rows;
  });

  // Runs in parallel with `external_waits`: Branch 1 reads only the tiny
  // undelivered outbox (`delivered_at IS NULL`), and Branch 2 probes active
  // run-linked continuations as soon as `active_runs` + `wakes` finish.
  const toolReviewContinuationsPromise = runSubPhase("tool_continuations", async (setAttrs) => {
    const undeliveredPromise = queryToolActionDeliveryCandidates(
      dbOrTx,
      companyId,
      and(
        isNull(toolActionDeliveries.deliveredAt),
        sql`${toolActionRequests.issueId} = any(${sql.param(activeReviewIds)}::uuid[])`,
        sql`${issueThreadInteractions.status} <> 'pending'`,
        sql`${agents.status} NOT IN ('paused', 'terminated', 'pending_approval')`,
      ),
    );

    const [undeliveredRows, companyActiveRuns, companyActiveWakes] = await Promise.all([
      undeliveredPromise,
      companyActiveRunsPromise,
      companyActiveWakesPromise,
    ]);

    const listedExecutionIds = new Set<string>();
    for (const row of companyActiveRuns) {
      if (row.issueId !== null && reviewIdSet.has(row.issueId)) listedExecutionIds.add(row.id);
    }
    for (const row of companyActiveWakes) {
      if (row.issueId !== null && reviewIdSet.has(row.issueId)) listedExecutionIds.add(row.id);
    }

    const activeContinuationByRequestId = new Map<string, { wakeId: string; runId: string | null }>();
    for (const wake of companyActiveWakes) {
      const requestId = parseToolActionContinuationRequestId(wake.idempotencyKey);
      if (requestId && !activeContinuationByRequestId.has(requestId)) {
        activeContinuationByRequestId.set(requestId, { wakeId: wake.id, runId: wake.runId });
      }
    }

    const allActiveRunIds = companyActiveRuns.map((row) => row.id);
    if (allActiveRunIds.length > 0) {
      const runLinkedToolWakes = (await dbOrTx
        .select({
          id: agentWakeupRequests.id,
          runId: agentWakeupRequests.runId,
          idempotencyKey: agentWakeupRequests.idempotencyKey,
        })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, companyId),
            sql`${agentWakeupRequests.runId} = any(${sql.param(allActiveRunIds)}::uuid[])`,
            sql`${agentWakeupRequests.idempotencyKey} LIKE 'tool-action-response:%'`,
            sql`${agentWakeupRequests.status} NOT IN ('skipped', 'failed', 'cancelled')`,
          ),
        )) as Array<{ id: string; runId: string | null; idempotencyKey: string | null }>;
      for (const wake of runLinkedToolWakes) {
        const requestId = parseToolActionContinuationRequestId(wake.idempotencyKey);
        if (requestId && !activeContinuationByRequestId.has(requestId)) {
          activeContinuationByRequestId.set(requestId, { wakeId: wake.id, runId: wake.runId });
        }
      }
    }

    const undeliveredByRequestId = new Set(undeliveredRows.map((row) => row.id));
    const extraContinuationRequestIds: string[] = [];
    for (const [requestId, continuation] of activeContinuationByRequestId) {
      if (undeliveredByRequestId.has(requestId)) continue;
      // Skip PK lookup if the wake or its active run is already represented in
      // `wakeRows` / `activeRunRows` (the dedupe filter below would drop it).
      if (
        listedExecutionIds.has(continuation.wakeId) ||
        (continuation.runId && listedExecutionIds.has(continuation.runId))
      ) {
        continue;
      }
      extraContinuationRequestIds.push(requestId);
    }

    const deliveredContinuationRows = extraContinuationRequestIds.length > 0
      ? await queryToolActionDeliveryCandidates(
          dbOrTx,
          companyId,
          and(
            sql`${toolActionDeliveries.actionRequestId} = any(${sql.param(extraContinuationRequestIds)}::uuid[])`,
            sql`${toolActionRequests.issueId} = any(${sql.param(activeReviewIds)}::uuid[])`,
          ),
        )
      : [];

    const paths = [...undeliveredRows, ...deliveredContinuationRows]
      .map((row) => {
        const continuation = activeContinuationByRequestId.get(row.id);
        return {
          ...row,
          status: "queued",
          reason: "tool_action_review",
          continuationWakeId: continuation?.wakeId ?? null,
          continuationRunId: continuation?.runId ?? null,
        };
      })
      .filter(
        (row) =>
          !(row.continuationWakeId && listedExecutionIds.has(row.continuationWakeId)) &&
          !(row.continuationRunId && listedExecutionIds.has(row.continuationRunId)),
      );
    setAttrs({ "attention.read.review_liveness.row_count": paths.length });
    return paths;
  });

  const [
    externalResponseWaits,
    companyActiveRunRows,
    companyActiveWakeRows,
    toolReviewContinuationPaths,
    agentRows,
    interactionRows,
    approvalRows,
    recoveryActionRows,
    recoveryIssueRows,
    userRows,
  ] = await Promise.all([
    externalWaitsPromise,
    companyActiveRunsPromise,
    companyActiveWakesPromise,
    toolReviewContinuationsPromise,
    preloaded?.agents
      ? Promise.resolve([...preloaded.agents])
      : runSubPhase("agents", async (setAttrs) => {
          const rows = await dbOrTx
            .select({
              id: agents.id,
              companyId: agents.companyId,
              name: agents.name,
              role: agents.role,
              title: agents.title,
              status: agents.status,
              reportsTo: agents.reportsTo,
            })
            .from(agents)
            .where(eq(agents.companyId, companyId));
          setAttrs({ "attention.read.review_liveness.row_count": rows.length });
          return rows as ReviewAttentionAgentRow[];
        }),
    runSubPhase("interactions", async (setAttrs) => {
      const rows = (await dbOrTx
        .select({
          id: issueThreadInteractions.id,
          companyId: issueThreadInteractions.companyId,
          issueId: issueThreadInteractions.issueId,
          status: issueThreadInteractions.status,
          kind: issueThreadInteractions.kind,
          createdByAgentId: issueThreadInteractions.createdByAgentId,
          sourceRunId: issueThreadInteractions.sourceRunId,
          addresseeAgentId: issueThreadInteractions.addresseeAgentId,
          effectiveResolverPolicy: issueThreadInteractions.effectiveResolverPolicy,
          resolverPolicyProvenance: issueThreadInteractions.resolverPolicyProvenance,
          createdAt: issueThreadInteractions.createdAt,
        })
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, companyId),
            sql`${issueThreadInteractions.status} = 'pending'`,
            sql`${issueThreadInteractions.issueId} = any(${sql.param(activeReviewIds)}::uuid[])`,
          ),
        )) as InteractionRow[];
      setAttrs({ "attention.read.review_liveness.row_count": rows.length });
      return rows;
    }),
    preloaded?.noPendingOrRevisionRequestedApprovals
      ? Promise.resolve([])
      : runSubPhase("approvals", async (setAttrs) => {
          const rows = (await dbOrTx
            .select({
              id: approvals.id,
              companyId: issueApprovals.companyId,
              issueId: issueApprovals.issueId,
              status: approvals.status,
              createdAt: approvals.createdAt,
            })
            .from(issueApprovals)
            .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
            .where(
              and(
                eq(issueApprovals.companyId, companyId),
                eq(approvals.companyId, companyId),
                sql`${approvals.status} IN ('pending', 'revision_requested')`,
                sql`${issueApprovals.issueId} = any(${sql.param(activeReviewIds)}::uuid[])`,
              ),
            )) as ApprovalOrRecoveryActionRow[];
          setAttrs({ "attention.read.review_liveness.row_count": rows.length });
          return rows;
        }),
    preloaded?.noActiveRecoveryActions
      ? Promise.resolve([])
      : runSubPhase("recovery_actions", async (setAttrs) => {
          const rows = (await dbOrTx
            .select({
              id: issueRecoveryActions.id,
              companyId: issueRecoveryActions.companyId,
              issueId: issueRecoveryActions.sourceIssueId,
              status: issueRecoveryActions.status,
              createdAt: issueRecoveryActions.createdAt,
            })
            .from(issueRecoveryActions)
            .where(
              and(
                eq(issueRecoveryActions.companyId, companyId),
                sql`${issueRecoveryActions.status} IN ('active', 'escalated')`,
                sql`${issueRecoveryActions.sourceIssueId} = any(${sql.param(activeReviewIds)}::uuid[])`,
              ),
            )) as ApprovalOrRecoveryActionRow[];
          setAttrs({ "attention.read.review_liveness.row_count": rows.length });
          return rows;
        }),
    runSubPhase("recovery_issues", async (setAttrs) => {
      // Literal origin_kind + status predicates match the partial unique
      // indexes `issues_active_stranded_issue_recovery_uq` and
      // `issues_active_liveness_recovery_incident_uq` even under generic plans.
      const [stranded, liveness] = await Promise.all([
        dbOrTx
          .select({
            id: issues.id,
            companyId: issues.companyId,
            originKind: issues.originKind,
            originId: issues.originId,
            status: issues.status,
            createdAt: issues.createdAt,
          })
          .from(issues)
          .where(
            and(
              eq(issues.companyId, companyId),
              sql`${issues.originKind} = 'stranded_issue_recovery'`,
              isNotNull(issues.originId),
              sql`${issues.originId} = any(${sql.param(activeReviewIds)}::text[])`,
              visibleIssueCondition(),
              sql`${issues.status} NOT IN ('done', 'cancelled')`,
            ),
          ),
        dbOrTx
          .select({
            id: issues.id,
            companyId: issues.companyId,
            originKind: issues.originKind,
            originId: issues.originId,
            status: issues.status,
            createdAt: issues.createdAt,
          })
          .from(issues)
          .where(
            and(
              eq(issues.companyId, companyId),
              sql`${issues.originKind} = 'harness_liveness_escalation'`,
              isNotNull(issues.originId),
              visibleIssueCondition(),
              sql`${issues.status} NOT IN ('done', 'cancelled')`,
            ),
          ),
      ]);
      const combined = [...stranded, ...liveness] as RecoveryIssueRow[];
      setAttrs({ "attention.read.review_liveness.row_count": combined.length });
      return combined;
    }),
    userIds.size > 0
      ? runSubPhase("users", async (setAttrs) => {
          const rows = await dbOrTx
            .select({ id: authUsers.id, name: authUsers.name })
            .from(authUsers)
            .where(sql`${authUsers.id} = any(${sql.param([...userIds])}::text[])`);
          setAttrs({ "attention.read.review_liveness.row_count": rows.length });
          return rows as Array<{ id: string; name: string }>;
        })
      : Promise.resolve([]),
  ]);

  const activeRunRows = companyActiveRunRows.filter(
    (row) => row.issueId !== null && reviewIdSet.has(row.issueId),
  );
  const wakeRows = companyActiveWakeRows.filter(
    (row) => row.issueId !== null && reviewIdSet.has(row.issueId),
  );

  const recoveryPaths = [...recoveryActionRows];
  for (const recovery of recoveryIssueRows) {
    if (
      recovery.originKind === RECOVERY_ORIGIN_KINDS.strandedIssueRecovery &&
      recovery.originId &&
      reviewIdSet.has(recovery.originId)
    ) {
      recoveryPaths.push({ ...recovery, issueId: recovery.originId });
      continue;
    }
    const parsed = parseIssueGraphLivenessIncidentKey(recovery.originId);
    if (parsed?.companyId === companyId && reviewIdSet.has(parsed.issueId)) {
      recoveryPaths.push({ ...recovery, issueId: parsed.issueId });
    }
  }

  await runSubPhase("classify", async (setAttrs) => {
    const livenessInput: IssueGraphLivenessInput = {
      issues: reviewIssues.map((issue) => ({
        id: issue.id,
        companyId: issue.companyId,
        identifier: issue.identifier,
        title: issue.title,
        status: issue.status,
        projectId: issue.projectId ?? null,
        goalId: issue.goalId ?? null,
        parentId: issue.parentId ?? null,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
        createdByAgentId: issue.createdByAgentId,
        createdByUserId: issue.createdByUserId ?? null,
        conversationAgentId: issue.conversationAgentId,
        conversationUserId: issue.conversationUserId,
        conversationState: issue.conversationState,
        executionPolicy: issue.executionPolicy,
        executionState: issue.executionState,
        monitorNextCheckAt: issue.monitorNextCheckAt,
        monitorAttemptCount: issue.monitorAttemptCount,
      })),
      relations: [],
      agents: agentRows,
      activeRuns: activeRunRows,
      queuedWakeRequests: [...wakeRows, ...toolReviewContinuationPaths],
      pendingInteractions: interactionRows,
      pendingApprovals: approvalRows,
      externalResponseWaits,
      openRecoveryIssues: recoveryPaths,
      now: new Date(),
    };
    const findingsByIssueId = new Map(
      classifyIssueGraphLiveness(livenessInput).map((finding) => [
        finding.issueId,
        finding,
      ]),
    );
    const agentNameById = new Map(
      agentRows.map((agent) => [agent.id, agent.name]),
    );
    const userNameById = new Map(
      userRows.map((user) => [user.id, user.name]),
    );
    const interactionKindById = new Map(
      interactionRows.map((row) => [row.id, row.kind]),
    );
    const interactionAudienceById = new Map(
      interactionRows.map((row) => [row.id, row]),
    );
    const wakeReasonById = new Map(
      [...wakeRows, ...toolReviewContinuationPaths].map((row) => [
        row.id,
        row.reason,
      ]),
    );

    // One index of the agents and paths for every review of the request.
    const reviewPathsOf = createIssueReviewPathClassifier(livenessInput);
    for (const [reviewIndex, issue] of reviewIssues.entries()) {
      const pathFacts = reviewPathsOf(livenessInput.issues[reviewIndex]!);
      const paths: IssueReviewAttentionPath[] = pathFacts.map((path) => {
        const interactionAudience =
          path.kind === "interaction" && path.ref
            ? (interactionAudienceById.get(path.ref) ?? null)
            : null;
        const candidateAgentId =
          interactionAudience?.addresseeAgentId ?? issue.assigneeAgentId;
        const interactionResponderAgentId =
          interactionAudience &&
          candidateAgentId &&
          issueThreadInteractionAttentionAgentAllowed({
            agentId: candidateAgentId,
            interaction: interactionAudience,
          })
            ? candidateAgentId
            : null;
        return {
          kind: path.kind,
          label: reviewPathLabel(
            path.kind,
            path.kind === "interaction" && path.ref
              ? (interactionKindById.get(path.ref) ?? null)
              : path.kind === "queued_wake" && path.ref
                ? (wakeReasonById.get(path.ref) ?? null)
                : null,
          ),
          responder: path.agentId
            ? (agentNameById.get(path.agentId) ?? path.agentId)
            : path.userId
              ? (userNameById.get(path.userId) ?? path.userId)
              : path.kind === "interaction" && interactionResponderAgentId
                ? (agentNameById.get(interactionResponderAgentId) ??
                  interactionResponderAgentId)
                : path.kind === "interaction" || path.kind === "approval"
                  ? "Board"
                  : null,
          since: path.since
            ? (path.since instanceof Date
                ? path.since
                : new Date(path.since)
              ).toISOString()
            : issue.updatedAt.toISOString(),
          ref: path.ref,
        };
      });

      if (paths.length > 0) {
        result.set(issue.id, {
          state: "covered",
          paths,
          reason:
            paths.length === 1
              ? "Review has a maintained action path."
              : `Review has ${paths.length} maintained action paths.`,
        });
        continue;
      }

      const finding = findingsByIssueId.get(issue.id);
      result.set(issue.id, {
        state: "stalled",
        paths: [],
        reason:
          finding?.reason ??
          "Issue is in review without a maintained action path.",
      });
    }
    setAttrs({ "attention.read.review_liveness.row_count": reviewIssues.length });
  });

  return result;
}

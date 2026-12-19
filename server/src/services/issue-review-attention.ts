import { userDisplayName } from "./user-display-name.js";
import { and, eq, sql } from "drizzle-orm";
import {
  issues,
  toolActionDeliveries,
  toolActionRequests,
  type Db,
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
import {
  excludeIdleSlackReviewIssues,
  loadConsolidatedReviewAttentionFacts,
  parseObject,
  queryToolActionDeliveryCandidates,
  reviewAttentionIssueSelect,
  type ActiveChatEndpointFact,
  type ActiveRunFact,
  type ActiveWakeFact,
  type InteractionFact,
  type RecoveryIssueFact,
  type ReviewAttentionAgentRow,
  type ReviewAttentionDb,
  type ReviewAttentionFactRow,
  type RunLinkedToolWakeFact,
  type SelectedReviewIssue,
  type ToolDeliveryCandidateFact,
  type UserNameFact,
} from "./issue-review-attention-queries.js";
import { issueThreadInteractionAttentionAgentAllowed } from "./issue-thread-interaction-resolution.js";
import {
  createExternalReviewWaitReader,
  type ExternalReviewWaitReader,
} from "./native-runtime/external-review-wait.js";
import {
  classifyIssueGraphLiveness,
  createIssueGraphLivenessIndex,
  createIssueReviewPathClassifier,
  type IssueGraphLivenessInput,
} from "./recovery/issue-graph-liveness.js";
import {
  parseIssueGraphLivenessIncidentKey,
  RECOVERY_ORIGIN_KINDS,
} from "./recovery/origins.js";

const REVIEW_ATTENTION_ISSUE_CHUNK_SIZE = 500;
const TOOL_ACTION_RESPONSE_PREFIX = "tool-action-response:";
const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type IssueRow = typeof issues.$inferSelect;

export type IssueReviewAttentionInput = Pick<
  IssueRow,
  "id" | "companyId" | "status"
> & {
  externalConversationState?: "active" | "waiting" | null;
  lastStatusDecisionId?: string | null;
  assigneeAgentId?: string | null;
};

export type {
  ActiveChatEndpointFact,
  ActiveRunFact,
  ActiveWakeFact,
  InteractionFact,
  RecoveryIssueFact,
  ReviewAttentionAgentRow,
  ReviewAttentionFactRow,
};

export type PreloadedReviewAttentionIssue = SelectedReviewIssue & {
  externalConversationState: "active" | "waiting" | null;
};

export type ListReviewAttentionOptions = {
  readExternalReviewWaits?: ExternalReviewWaitReader;
  traceSubPhase?: AttentionReviewLivenessTracer;
  /**
   * Optional facts already loaded in the same attention read pass.
   * Callers supply complete company/review-scoped fact sets loaded under the
   * same visibility and read predicates, and `listIssueReviewAttentionMap`
   * applies its own review-id and status filters to them.
   */
  preloaded?: {
    reviewIssues?: readonly PreloadedReviewAttentionIssue[];
    agents?: readonly ReviewAttentionAgentRow[];
    /** Complete active/escalated recovery actions for the company. */
    activeRecoveryActions?: readonly ReviewAttentionFactRow[];
    /** Complete pending or revision_requested linked approvals for the review set. */
    pendingOrRevisionApprovals?: readonly ReviewAttentionFactRow[];
    /** Complete pending interactions for the company. */
    pendingInteractions?: readonly InteractionFact[];
    /** Complete live (`queued` / `running`) runs for the company. */
    activeRuns?: readonly ActiveRunFact[];
    /** Complete active wakeup requests for the company. */
    activeWakes?: readonly ActiveWakeFact[];
    /** Complete active visible `harness_liveness_escalation` issues for the company. */
    livenessEscalationIssues?: readonly RecoveryIssueFact[];
    /** Complete active visible `stranded_issue_recovery` issues for the company. */
    strandedRecoveryIssues?: readonly RecoveryIssueFact[];
    /** Complete undelivered `in_review` tool-action deliveries for the company. */
    undeliveredToolDeliveries?: readonly ToolDeliveryCandidateFact[];
    /** Complete live-run-linked tool-action continuation wakes for the company. */
    runLinkedToolWakes?: readonly RunLinkedToolWakeFact[];
    /** Complete delivered `in_review` tool-action delivery candidates referenced by active/run-linked wakes. */
    deliveredToolContinuationCandidates?: readonly ToolDeliveryCandidateFact[];
    /** Complete active chat endpoints for the company. */
    activeChatEndpoints?: readonly ActiveChatEndpointFact[];
    /** Skip `auth_users` display-name hydration when callers only read review `state`. */
    skipUserNames?: boolean;
  };
};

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

function parseToolActionContinuationRequestId(idempotencyKey: string | null | undefined): string | null {
  if (!idempotencyKey || !idempotencyKey.startsWith(TOOL_ACTION_RESPONSE_PREFIX)) return null;
  const requestId = idempotencyKey.slice(TOOL_ACTION_RESPONSE_PREFIX.length);
  return CANONICAL_UUID_RE.test(requestId) ? requestId : null;
}

function collectReviewUserIds(reviewIssues: readonly SelectedReviewIssue[]): string[] {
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
  return [...userIds];
}

async function resolveToolReviewContinuationPaths(
  dbOrTx: ReviewAttentionDb,
  companyId: string,
  activeReviewIds: string[],
  reviewIdSet: Set<string>,
  undeliveredRows: ToolDeliveryCandidateFact[],
  companyActiveRuns: ActiveRunFact[],
  companyActiveWakes: ActiveWakeFact[],
  runLinkedToolWakes: RunLinkedToolWakeFact[],
  preloadedDeliveredContinuationCandidates?: readonly ToolDeliveryCandidateFact[],
) {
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
  for (const wake of runLinkedToolWakes) {
    const requestId = parseToolActionContinuationRequestId(wake.idempotencyKey);
    if (requestId && !activeContinuationByRequestId.has(requestId)) {
      activeContinuationByRequestId.set(requestId, { wakeId: wake.id, runId: wake.runId });
    }
  }

  const undeliveredByRequestId = new Set(undeliveredRows.map((row) => row.id));
  const extraContinuationRequestIds: string[] = [];
  for (const [requestId, continuation] of activeContinuationByRequestId) {
    if (undeliveredByRequestId.has(requestId)) continue;
    if (
      listedExecutionIds.has(continuation.wakeId) ||
      (continuation.runId && listedExecutionIds.has(continuation.runId))
    ) {
      continue;
    }
    extraContinuationRequestIds.push(requestId);
  }

  const activeReviewIdSet = new Set(activeReviewIds);
  const extraContinuationRequestIdSet = new Set(extraContinuationRequestIds);
  const deliveredContinuationRows =
    extraContinuationRequestIds.length === 0
      ? []
      : preloadedDeliveredContinuationCandidates !== undefined
        ? preloadedDeliveredContinuationCandidates.filter(
            (row) =>
              row.companyId === companyId &&
              extraContinuationRequestIdSet.has(row.id) &&
              activeReviewIdSet.has(row.requestIssueId ?? row.issueId),
          )
        : await queryToolActionDeliveryCandidates(
            dbOrTx,
            companyId,
            and(
              sql`${toolActionDeliveries.actionRequestId} = any(${sql.param(extraContinuationRequestIds)}::uuid[])`,
              sql`${toolActionRequests.issueId} = any(${sql.param(activeReviewIds)}::uuid[])`,
            ),
          );

  return [...undeliveredRows, ...deliveredContinuationRows]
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
}

export async function listIssueReviewAttentionMap(
  dbOrTx: ReviewAttentionDb,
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

  const preloaded = options.preloaded;
  const preloadedActiveChatEndpoints = !options.readExternalReviewWaits
    ? preloaded?.activeChatEndpoints
    : undefined;
  const activeChatEndpointAgentIds = preloadedActiveChatEndpoints
    ? new Set(preloadedActiveChatEndpoints.map((endpoint) => endpoint.assignedAgentId))
    : null;
  const isExternalWaitCandidate = (issue: {
    lastStatusDecisionId?: string | null;
    assigneeAgentId?: string | null;
  }) =>
    Boolean(
      issue.lastStatusDecisionId &&
        issue.assigneeAgentId &&
        (!activeChatEndpointAgentIds || activeChatEndpointAgentIds.has(issue.assigneeAgentId)),
    );

  const readExternalReviewWaits: ExternalReviewWaitReader =
    options.readExternalReviewWaits ??
    createExternalReviewWaitReader(
      dbOrTx as Db,
      companyId,
      undefined,
      traceSubPhase || preloadedActiveChatEndpoints
        ? {
            ...(traceSubPhase ? { traceSubPhase } : {}),
            ...(preloadedActiveChatEndpoints
              ? { activeEndpoints: preloadedActiveChatEndpoints }
              : {}),
          }
        : undefined,
    );

  const result = new Map<string, IssueReviewAttention>();
  for (const row of issueRows) result.set(row.id, reviewAttentionNone());

  let reviewIssues: SelectedReviewIssue[] = [];
  let externalResponseWaits: Awaited<ReturnType<ExternalReviewWaitReader>> = [];
  let companyActiveRunRows: ActiveRunFact[] = [];
  let companyActiveWakeRows: ActiveWakeFact[] = [];
  let toolReviewContinuationPaths: Awaited<ReturnType<typeof resolveToolReviewContinuationPaths>> = [];
  let agentRows: ReviewAttentionAgentRow[] = [];
  let interactionRows: InteractionFact[] = [];
  let approvalRows: ReviewAttentionFactRow[] = [];
  let recoveryActionRows: ReviewAttentionFactRow[] = [];
  let recoveryIssueRows: RecoveryIssueFact[] = [];
  let userRows: UserNameFact[] = [];

  const loadIssuesByIds = async (targetIds: string[], unknownSlackIdSet: Set<string>) => {
    const reviewChunks = await mapWithConcurrency<string[], SelectedReviewIssue[]>(
      chunkList(targetIds, REVIEW_ATTENTION_ISSUE_CHUNK_SIZE),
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
      return fetched;
    }
    const unknownRows = fetched.filter((row) => unknownSlackIdSet.has(row.id));
    const idleSlackIds = await excludeIdleSlackReviewIssues(dbOrTx, companyId, unknownRows);
    return idleSlackIds.size > 0
      ? fetched.filter((row) => !idleSlackIds.has(row.id))
      : fetched;
  };

  {
    let targetReviewIds: string[] = [];
    let loadIssuesInBundle = false;
    let earlyExternalWaitCandidateIds: string[] | null = null;

    if (preloaded?.reviewIssues) {
      for (const row of preloaded.reviewIssues) {
        if (row.companyId !== companyId || row.status !== "in_review") continue;
        if (row.externalConversationState === "waiting") continue;
        reviewIssues.push(row);
      }
      await runSubPhase(
        "load_issues",
        async () => undefined,
        {
          "attention.read.review_liveness.skipped_issue_refetch": true,
          "attention.read.review_liveness.active_review_count": reviewIssues.length,
        },
      );
      if (reviewIssues.length === 0) return result;
      targetReviewIds = reviewIssues.map((issue) => issue.id);
      earlyExternalWaitCandidateIds = reviewIssues
        .filter(isExternalWaitCandidate)
        .map((issue) => issue.id);
    } else {
      const knownNonWaitingReviewRows: IssueReviewAttentionInput[] = [];
      const unknownSlackReviewIds: string[] = [];
      for (const row of issueRows) {
        if (row.companyId !== companyId || row.status !== "in_review") continue;
        if (row.externalConversationState === "waiting") continue;
        if (row.externalConversationState !== undefined) {
          knownNonWaitingReviewRows.push(row);
        } else {
          unknownSlackReviewIds.push(row.id);
        }
      }
      if (knownNonWaitingReviewRows.length === 0 && unknownSlackReviewIds.length === 0) {
        return result;
      }

      if (
        unknownSlackReviewIds.length === 0 &&
        knownNonWaitingReviewRows.length <= REVIEW_ATTENTION_ISSUE_CHUNK_SIZE
      ) {
        loadIssuesInBundle = true;
        targetReviewIds = knownNonWaitingReviewRows.map((row) => row.id);
        await runSubPhase(
          "load_issues",
          async () => undefined,
          {
            "attention.read.review_liveness.skipped_issue_refetch": true,
            "attention.read.review_liveness.active_review_count": targetReviewIds.length,
          },
        );
        const hasExternalWaitHints = knownNonWaitingReviewRows.every(
          (row) => row.lastStatusDecisionId !== undefined && row.assigneeAgentId !== undefined,
        );
        if (hasExternalWaitHints) {
          earlyExternalWaitCandidateIds = knownNonWaitingReviewRows
            .filter(isExternalWaitCandidate)
            .map((row) => row.id);
        }
      } else {
        const allTargetIds = [
          ...knownNonWaitingReviewRows.map((row) => row.id),
          ...unknownSlackReviewIds,
        ];
        reviewIssues = await runSubPhase("load_issues", async (setAttrs) => {
          const kept = await loadIssuesByIds(allTargetIds, new Set(unknownSlackReviewIds));
          setAttrs({
            "attention.read.review_liveness.skipped_issue_refetch": false,
            "attention.read.review_liveness.active_review_count": kept.length,
          });
          return kept;
        });
        if (reviewIssues.length === 0) return result;
        targetReviewIds = reviewIssues.map((issue) => issue.id);
        earlyExternalWaitCandidateIds = reviewIssues
          .filter(isExternalWaitCandidate)
          .map((issue) => issue.id);
      }
    }

    const preloadedActiveRunIds =
      preloaded?.activeRuns !== undefined
        ? preloaded.activeRuns
            .filter(
              (row) =>
                row.companyId === companyId &&
                (row.status === "queued" || row.status === "running"),
            )
            .map((row) => row.id)
        : undefined;
    const preloadedAgentAssignedReviewIds = !loadIssuesInBundle
      ? reviewIssues
          .filter((issue) => issue.assigneeAgentId !== null)
          .map((issue) => issue.id)
      : undefined;
    const preloadedEligibleToolDeliveryAgentIds =
      preloaded?.agents !== undefined
        ? new Set(
            preloaded.agents
              .filter(
                (agent) =>
                  agent.companyId === companyId &&
                  agent.status !== "paused" &&
                  agent.status !== "terminated" &&
                  agent.status !== "pending_approval",
              )
              .map((agent) => agent.id),
          )
        : null;
    const preloadedUndeliveredToolDeliveryIssueIds = !loadIssuesInBundle
      ? reviewIssues
          .filter(
            (issue) =>
              issue.assigneeAgentId !== null &&
              (!preloadedEligibleToolDeliveryAgentIds ||
                preloadedEligibleToolDeliveryAgentIds.has(issue.assigneeAgentId)),
          )
          .map((issue) => issue.id)
      : undefined;

    const bundlePromise = runSubPhase("consolidated_facts", async (setAttrs) => {
      const loaded = await loadConsolidatedReviewAttentionFacts(
        dbOrTx,
        companyId,
        targetReviewIds,
        {
          loadIssues: loadIssuesInBundle,
          loadAgents: !preloaded?.agents,
          loadApprovals: preloaded?.pendingOrRevisionApprovals === undefined,
          loadRecoveryActions: preloaded?.activeRecoveryActions === undefined,
          loadActiveRuns: preloaded?.activeRuns === undefined,
          loadActiveWakes: preloaded?.activeWakes === undefined,
          loadRunLinkedToolWakes:
            preloaded?.runLinkedToolWakes === undefined &&
            (preloadedActiveRunIds === undefined || preloadedActiveRunIds.length > 0),
          activeRunIds: preloadedActiveRunIds,
          toolActionReviewIds: preloadedAgentAssignedReviewIds,
          loadUndeliveredToolDeliveries: preloaded?.undeliveredToolDeliveries === undefined,
          undeliveredToolDeliveryIssueIds: preloadedUndeliveredToolDeliveryIssueIds,
          loadInteractions: preloaded?.pendingInteractions === undefined,
          loadStrandedRecoveryIssues: preloaded?.strandedRecoveryIssues === undefined,
          loadLivenessEscalations: preloaded?.livenessEscalationIssues === undefined,
          skipUserNames: Boolean(preloaded?.skipUserNames),
          knownUserIds:
            loadIssuesInBundle || preloaded?.skipUserNames
              ? undefined
              : collectReviewUserIds(reviewIssues),
        },
      );
      setAttrs({ "attention.read.review_liveness.active_review_count": targetReviewIds.length });
      return loaded;
    });
    const earlyExternalWaitsPromise =
      earlyExternalWaitCandidateIds !== null
        ? earlyExternalWaitCandidateIds.length > 0
          ? runSubPhase(
              "external_waits",
              async (setAttrs) => {
                const waits = await readExternalReviewWaits(earlyExternalWaitCandidateIds);
                setAttrs({ "attention.read.review_liveness.row_count": waits.length });
                return waits;
              },
              {
                "attention.read.review_liveness.external_wait_candidate_count":
                  earlyExternalWaitCandidateIds.length,
              },
            )
          : Promise.resolve([])
        : null;

    const [bundle, earlyWaits] = await Promise.all([
      bundlePromise,
      earlyExternalWaitsPromise ?? Promise.resolve(null),
    ]);

    if (loadIssuesInBundle) {
      reviewIssues = bundle.reviewIssues;
    }
    if (reviewIssues.length === 0) return result;

    const activeReviewIds = reviewIssues.map((issue) => issue.id);
    const reviewIdSet = new Set(activeReviewIds);

    const resolvedActiveRuns =
      preloaded?.activeRuns !== undefined
        ? preloaded.activeRuns.filter(
            (row) =>
              row.companyId === companyId &&
              (row.status === "queued" || row.status === "running") &&
              row.issueId !== null &&
              reviewIdSet.has(row.issueId),
          )
        : bundle.activeRuns;
    const resolvedActiveWakes =
      preloaded?.activeWakes !== undefined
        ? preloaded.activeWakes.filter((row) => row.companyId === companyId)
        : bundle.activeWakes;

    const lateExternalWaitsPromise =
      earlyWaits !== null
        ? Promise.resolve(earlyWaits)
        : (() => {
            const candidateIds = reviewIssues
              .filter(isExternalWaitCandidate)
              .map((issue) => issue.id);
            return candidateIds.length > 0
              ? runSubPhase(
                  "external_waits",
                  async (setAttrs) => {
                    const waits = await readExternalReviewWaits(candidateIds);
                    setAttrs({ "attention.read.review_liveness.row_count": waits.length });
                    return waits;
                  },
                  { "attention.read.review_liveness.external_wait_candidate_count": candidateIds.length },
                )
              : Promise.resolve([]);
          })();

    const agentAssignedReviewIds = reviewIssues
      .filter((issue) => issue.assigneeAgentId !== null)
      .map((issue) => issue.id);
    const agentAssignedReviewIdSet = new Set(agentAssignedReviewIds);
    const resolvedUndeliveredToolDeliveries =
      preloaded?.undeliveredToolDeliveries !== undefined
        ? preloaded.undeliveredToolDeliveries.filter(
            (row) =>
              row.companyId === companyId &&
              agentAssignedReviewIdSet.has(row.requestIssueId ?? row.issueId),
          )
        : bundle.undeliveredToolDeliveries;
    const resolvedRunLinkedToolWakes =
      preloaded?.runLinkedToolWakes !== undefined
        ? preloaded.runLinkedToolWakes.filter(
            (row) =>
              row.issueId === undefined ||
              (row.issueId !== null && agentAssignedReviewIdSet.has(row.issueId)),
          )
        : bundle.runLinkedToolWakes;
    const hasToolContinuationCandidates =
      agentAssignedReviewIds.length > 0 &&
      (resolvedUndeliveredToolDeliveries.length > 0 ||
        resolvedRunLinkedToolWakes.length > 0 ||
        resolvedActiveWakes.some(
          (wake) => parseToolActionContinuationRequestId(wake.idempotencyKey) !== null,
        ));

    const [resolvedWaits, resolvedToolContinuations] = await Promise.all([
      lateExternalWaitsPromise,
      hasToolContinuationCandidates
        ? runSubPhase("tool_continuations", async (setAttrs) => {
            const paths = await resolveToolReviewContinuationPaths(
              dbOrTx,
              companyId,
              agentAssignedReviewIds,
              reviewIdSet,
              resolvedUndeliveredToolDeliveries,
              resolvedActiveRuns,
              resolvedActiveWakes,
              resolvedRunLinkedToolWakes,
              preloaded?.deliveredToolContinuationCandidates,
            );
            setAttrs({ "attention.read.review_liveness.row_count": paths.length });
            return paths;
          })
        : Promise.resolve([]),
    ]);

    externalResponseWaits = resolvedWaits;
    companyActiveRunRows = resolvedActiveRuns;
    companyActiveWakeRows = resolvedActiveWakes;
    toolReviewContinuationPaths = resolvedToolContinuations;
    agentRows = preloaded?.agents ? [...preloaded.agents] : bundle.agents;
    interactionRows =
      preloaded?.pendingInteractions !== undefined
        ? preloaded.pendingInteractions.filter(
            (row) =>
              row.companyId === companyId &&
              row.status === "pending" &&
              reviewIdSet.has(row.issueId),
          )
        : bundle.interactions;
    approvalRows =
      preloaded?.pendingOrRevisionApprovals !== undefined
        ? preloaded.pendingOrRevisionApprovals.filter(
            (row) =>
              row.companyId === companyId &&
              reviewIdSet.has(row.issueId) &&
              (row.status === "pending" || row.status === "revision_requested"),
          )
        : bundle.approvals;
    recoveryActionRows =
      preloaded?.activeRecoveryActions !== undefined
        ? preloaded.activeRecoveryActions.filter(
            (row) =>
              row.companyId === companyId &&
              reviewIdSet.has(row.issueId) &&
              (row.status === "active" || row.status === "escalated"),
          )
        : bundle.recoveryActions;
    const preloadedRecoveryIssues: RecoveryIssueFact[] = [];
    if (preloaded?.strandedRecoveryIssues !== undefined) {
      for (const row of preloaded.strandedRecoveryIssues) {
        if (
          row.companyId === companyId &&
          row.originKind === RECOVERY_ORIGIN_KINDS.strandedIssueRecovery &&
          row.originId !== null &&
          reviewIdSet.has(row.originId) &&
          row.status !== "done" &&
          row.status !== "cancelled"
        ) {
          preloadedRecoveryIssues.push(row);
        }
      }
    }
    if (preloaded?.livenessEscalationIssues !== undefined) {
      for (const row of preloaded.livenessEscalationIssues) {
        if (
          row.companyId === companyId &&
          row.originKind === RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation &&
          row.originId !== null &&
          row.status !== "done" &&
          row.status !== "cancelled"
        ) {
          preloadedRecoveryIssues.push(row);
        }
      }
    }
    recoveryIssueRows =
      preloadedRecoveryIssues.length > 0
        ? [...bundle.recoveryIssues, ...preloadedRecoveryIssues]
        : bundle.recoveryIssues;
    userRows = bundle.users;
  }

  const reviewIdSet = new Set(reviewIssues.map((issue) => issue.id));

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
    const livenessIndex = createIssueGraphLivenessIndex(livenessInput);
    const findingsByIssueId = new Map(
      classifyIssueGraphLiveness(livenessInput, {
        index: livenessIndex,
        includeOwnerCandidates: false,
      }).map((finding) => [
        finding.issueId,
        finding,
      ]),
    );
    const agentNameById = new Map(
      agentRows.map((agent) => [agent.id, agent.name]),
    );
    const userNameById = new Map(
      userRows.map((user) => [user.id, userDisplayName(user.id, user.name)]),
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
    const reviewPathsOf = createIssueReviewPathClassifier(livenessInput, {
      index: livenessIndex,
    });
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
                : path.kind === "approval"
                  ? "Eligible approver"
                  : path.kind === "interaction"
                    ? "Eligible responder"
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

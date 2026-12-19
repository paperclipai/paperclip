import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agentRuntimeState,
  agents,
  approvals,
  budgetIncidents,
  decisionBundles,
  decisions,
  invites,
  issueApprovals,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
  joinRequests,
} from "@paperclipai/db";
import { RESPONSIBILITY_DASHBOARD_ORIGIN_KIND } from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";
import { firstApprovalIssueId } from "./approval-visibility.js";
import { evaluateAgentInvokability } from "./agent-invokability.js";
import { listAttentionExhaustedRuns } from "./attention-exhausted-runs.js";
import {
  issueSummaryMap,
  loadBlockedAttentionRootsFast,
  loadIdleExternalChatIssueIds,
  scopedApprovalExecutionIssueCondition,
  scopedExecutionIssueCondition,
  type IssueSubjectRow,
  type IssueSummaryRow,
} from "./attention-feed-presentation.js";
import { providerHoldRuns, scheduledProviderWaits } from "./attention-provider-limits.js";
import type { AttentionReadTiming } from "./attention-read-timing.js";
import {
  ATTENTION_AGENT_ERROR_STATUS,
  HUMAN_RECOVERY_OWNER_TYPES,
  collapsePendingConfirmationsToNewest,
  listFailedRunsWithNewerRun,
  loadNewestSettledConfirmationAt,
  readRunIssueId,
  terminalBlockerRequiresAttention,
} from "./attention-source-eligibility.js";
import {
  REVIEW_MONITOR_PREFILTER_MARGIN_MS,
  extractDismissedUuidIds,
  filterSuspectReviews,
} from "./attention-summary-enrichment.js";
import { budgetService } from "./budgets.js";
import { activeIssueInteractionCondition, deferrableInteractionCondition } from "./issue-question-context.js";
import { loadSharedAttentionLivenessFacts, type InteractionFact } from "./issue-review-attention-queries.js";
import { canonicalizeStoredResolverPolicy } from "./issue-thread-interaction-resolution.js";
import { listActiveChatEndpoints, listExternalReviewWaits, type ExternalWaitActiveEndpointRow } from "./native-runtime/external-review-wait.js";
import {
  BLOCKER_ATTENTION_MAX_NODES,
  issueService,
  preloadBlockerAttentionGraph,
  type PreloadedBlockerAttentionFacts,
  type PreloadedBlockerAttentionGraph,
} from "./issues.js";

const EXCLUDED_FEED_INTERACTION_KINDS: ReadonlySet<string> = new Set([
  "suggest_routine",
  "propose_responsibility_bar",
  "propose_automation",
  "propose_dashboard_changes",
]);

export const PENDING_INTERACTION_STATUSES = ["pending"] as const;
const _assertSinglePendingInteractionStatus: readonly ["pending"] = PENDING_INTERACTION_STATUSES;
void _assertSinglePendingInteractionStatus;
const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export type BlockedAttentionIssue = IssueSubjectRow & {
  parentId: string | null;
  blockerAttention?: {
    state?: string;
    sampleStalledBlockerIdentifier?: string | null;
    sampleBlockerIdentifier?: string | null;
    blockingTreeLive?: boolean;
    terminalBlockerIssueId?: string | null;
  } | null;
  unblockDescriptor?: { owner: { userId: string } | { agentId: string } | "board"; action: string } | null;
  blockedTransitionAt?: Date | null;
};

export function readRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function isPlanDocumentTarget(payload: Record<string, unknown>) {
  const target = readRecord(payload.target);
  return target.type === "issue_document" && target.key === "plan";
}

function jsonbTruthy(expr: SQL) {
  return sql`coalesce((${expr}) not in ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '""'::jsonb), false)`;
}

function changeHashExpr(
  summaryOnly: boolean,
  dismissals: ReadonlyMap<string, unknown>,
  idColumn: typeof approvals.id | typeof issueThreadInteractions.id | typeof decisions.id,
  keyPrefix: string,
  hashSql: SQL<string>,
) {
  if (!summaryOnly) return hashSql;
  const dismissedIds = extractDismissedUuidIds(dismissals, keyPrefix);
  if (dismissedIds.length === 0) return sql<string>`''`;
  return sql<string>`case when ${inArray(idColumn, dismissedIds)} then ${hashSql} else '' end`;
}

export type AttentionSourceLaneOptions = {
  readDb: Db;
  companyId: string;
  readCondition: SQL<boolean>;
  dismissals: ReadonlyMap<string, unknown>;
  timing: AttentionReadTiming;
  summaryOnly: boolean;
  countsOnly: boolean;
  includeQueues: boolean;
  includeApprovals: boolean;
  includeAllSources: boolean;
  includeJoins: boolean;
  all?: boolean;
  openDecisionLimit: number;
  questionIssueIds?: readonly string[];
};

const HUMAN_RECOVERY_OWNER_SET: ReadonlySet<string> = new Set(HUMAN_RECOVERY_OWNER_TYPES);

async function loadApprovalLane(
  options: AttentionSourceLaneOptions,
  idleExternalChatIssueIdsPromise: Promise<readonly string[]>,
) {
  const { readDb, companyId, summaryOnly, dismissals, includeApprovals, timing } = options;
  if (!includeApprovals) return [];
  const idleExternalChatIssueIds = await idleExternalChatIssueIdsPromise;
  return timing.time("lane_approvals", () =>
    readDb
      .select({
        id: approvals.id,
        linkedIssueId: firstApprovalIssueId(),
        type: approvals.type,
        status: approvals.status,
        requestedByAgentId: approvals.requestedByAgentId,
        requestedByUserId: approvals.requestedByUserId,
        changeContent: changeHashExpr(
          summaryOnly,
          dismissals,
          approvals.id,
          "attention:approval:",
          sql<string>`md5(jsonb_build_object('type', ${approvals.type}, 'payload', ${approvals.payload})::text)`,
        ),
        payload: summaryOnly ? sql<Record<string, unknown>>`'{}'::jsonb` : approvals.payload,
        createdAt: approvals.createdAt,
        updatedAt: approvals.updatedAt,
      })
      .from(approvals)
      .where(and(
        eq(approvals.companyId, companyId),
        eq(approvals.status, "pending"),
        scopedApprovalExecutionIssueCondition(idleExternalChatIssueIds),
      ))
      .orderBy(desc(approvals.updatedAt), desc(approvals.id)),
  );
}

export async function loadInteractionLane(
  options: Pick<
    AttentionSourceLaneOptions,
    "readDb" | "companyId" | "summaryOnly" | "includeQueues" | "dismissals" | "questionIssueIds" | "timing"
  >,
) {
  const { readDb, companyId, summaryOnly, includeQueues, dismissals, questionIssueIds, timing } = options;
  const interactionPayloadSelect = !summaryOnly
    ? issueThreadInteractions.payload
    : includeQueues
      ? sql<Record<string, unknown>>`jsonb_build_object(
          'target', ${issueThreadInteractions.payload}->'target',
          'qualityReview', ${jsonbTruthy(sql`${issueThreadInteractions.payload}->'qualityReview'`)},
          'toolAction', ${jsonbTruthy(sql`${issueThreadInteractions.payload}->'toolAction'`)},
          'secretProposal', ${jsonbTruthy(sql`${issueThreadInteractions.payload}->'secretProposal'`)},
          'connectionAuthorization', ${jsonbTruthy(sql`${issueThreadInteractions.payload}->'connectionAuthorization'`)}
        )`
      : sql<Record<string, unknown>>`jsonb_build_object(
          'qualityReview', ${jsonbTruthy(sql`${issueThreadInteractions.payload}->'qualityReview'`)},
          'toolAction', ${jsonbTruthy(sql`${issueThreadInteractions.payload}->'toolAction'`)},
          'secretProposal', ${jsonbTruthy(sql`${issueThreadInteractions.payload}->'secretProposal'`)},
          'connectionAuthorization', ${jsonbTruthy(sql`${issueThreadInteractions.payload}->'connectionAuthorization'`)}
        )`;
  const rows = questionIssueIds && questionIssueIds.length === 0
    ? []
    : await timing.time("lane_interactions", () =>
    readDb
      .select({
        id: issueThreadInteractions.id,
        issueId: issueThreadInteractions.issueId,
        kind: issueThreadInteractions.kind,
        status: issueThreadInteractions.status,
        continuationPolicy: issueThreadInteractions.continuationPolicy,
        sourceRunId: issueThreadInteractions.sourceRunId,
        title: summaryOnly && !includeQueues ? sql<string | null>`null` : issueThreadInteractions.title,
        summary: summaryOnly && !includeQueues ? sql<string | null>`null` : issueThreadInteractions.summary,
        changeContent: changeHashExpr(
          summaryOnly,
          dismissals,
          issueThreadInteractions.id,
          "attention:interaction:",
          sql<string>`md5(jsonb_build_object('kind', ${issueThreadInteractions.kind}, 'payload', ${issueThreadInteractions.payload})::text)`,
        ),
        payload: interactionPayloadSelect,
        addresseeAgentId: issueThreadInteractions.addresseeAgentId,
        addresseeUserId: issueThreadInteractions.addresseeUserId,
        createdByAgentId: issueThreadInteractions.createdByAgentId,
        createdByUserId: issueThreadInteractions.createdByUserId,
        requestedResolverPolicy: issueThreadInteractions.requestedResolverPolicy,
        effectiveResolverPolicy: issueThreadInteractions.effectiveResolverPolicy,
        resolverPolicyProvenance: issueThreadInteractions.resolverPolicyProvenance,
        effectiveResolverPolicySource: issueThreadInteractions.effectiveResolverPolicySource,
        createdAt: issueThreadInteractions.createdAt,
        updatedAt: issueThreadInteractions.updatedAt,
        active: sql<boolean>`coalesce(${activeIssueInteractionCondition()}, false)`,
        required: sql<boolean>`coalesce(not (${deferrableInteractionCondition()}), true)`,
        isDashboardIssue: sql<boolean>`exists (select 1 from ${issues} dashboard_issue where dashboard_issue.id = ${issueThreadInteractions.issueId} and dashboard_issue.origin_kind = ${RESPONSIBILITY_DASHBOARD_ORIGIN_KIND})`,
      })
      .from(issueThreadInteractions)
      .where(and(
        eq(issueThreadInteractions.companyId, companyId),
        sql`${issueThreadInteractions.status} = 'pending'`,
        questionIssueIds ? inUuidArray(issueThreadInteractions.issueId, [...questionIssueIds]) : undefined,
        questionIssueIds ? eq(issueThreadInteractions.kind, "ask_user_questions") : undefined,
        questionIssueIds ? activeIssueInteractionCondition() : undefined,
      ))
      .orderBy(desc(issueThreadInteractions.updatedAt), desc(issueThreadInteractions.id)),
  );
  const feedInteractionRows = rows.filter(
    (row) =>
      !EXCLUDED_FEED_INTERACTION_KINDS.has(row.kind) &&
      (row.kind === "request_confirmation" || row.active) &&
      !row.isDashboardIssue,
  );
  const pendingInteractionFacts: InteractionFact[] = rows.map((row) => ({
    id: row.id,
    companyId,
    issueId: row.issueId,
    status: row.status,
    kind: row.kind,
    continuationPolicy: row.continuationPolicy,
    createdByAgentId: row.createdByAgentId,
    sourceRunId: row.sourceRunId,
    addresseeAgentId: row.addresseeAgentId,
    effectiveResolverPolicy: row.effectiveResolverPolicy,
    resolverPolicyProvenance: row.resolverPolicyProvenance,
    createdAt: row.createdAt,
  }));
  return { feedInteractionRows, pendingInteractionFacts };
}

export type InteractionLaneRow = Awaited<ReturnType<typeof loadInteractionLane>>["feedInteractionRows"][number];

type RecoveryLaneRow = {
  id: string; sourceIssueId: string; recoveryIssueId: string | null; kind: string; status: string;
  ownerType: string; ownerAgentId: string | null; ownerUserId: string | null; cause: string;
  fingerprint: string; evidence: Record<string, unknown>; nextAction: string; createdAt: Date; updatedAt: Date;
};
type ActiveRecoveryActionFact = {
  id: string; companyId: string; issueId: string; sourceIssueId: string; status: string;
  ownerType: string; ownerAgentId: string | null; ownerUserId: string | null; createdAt: Date;
};

async function loadRecoveryLane(options: AttentionSourceLaneOptions) {
  const { readDb, companyId, summaryOnly, dismissals, includeAllSources, timing } = options;
  if (!includeAllSources) {
    return {
      recoveryRows: [] as RecoveryLaneRow[],
      allActiveRecoveryIssueIds: new Set<string>(),
      activeRecoveryActionFacts: [] as ActiveRecoveryActionFact[],
    };
  }
  const dismissedRecoveryIssueIds = summaryOnly
    ? [...dismissals.keys()].flatMap((k) => {
        const id = k.startsWith("attention:recovery:") ? k.slice("attention:recovery:".length).split(":")[1] : undefined;
        return id && UUID_RE.test(id) ? [id] : [];
      })
    : [];
  const baseQuery = readDb
    .select({
      id: issueRecoveryActions.id,
      sourceIssueId: issueRecoveryActions.sourceIssueId,
      recoveryIssueId: issueRecoveryActions.recoveryIssueId,
      kind: issueRecoveryActions.kind,
      status: issueRecoveryActions.status,
      ownerType: issueRecoveryActions.ownerType,
      ownerAgentId: issueRecoveryActions.ownerAgentId,
      ownerUserId: issueRecoveryActions.ownerUserId,
      cause: issueRecoveryActions.cause,
      fingerprint: issueRecoveryActions.fingerprint,
      evidence: summaryOnly
        ? sql<Record<string, unknown>>`case when ${issueRecoveryActions.ownerType} in ('user', 'board') and ${issueRecoveryActions.cause} = 'native_provider_usage_limit' then ${issueRecoveryActions.evidence} else '{}'::jsonb end`
        : sql<Record<string, unknown>>`case when ${issueRecoveryActions.ownerType} in ('user', 'board') then ${issueRecoveryActions.evidence} else '{}'::jsonb end`,
      nextAction: summaryOnly
        ? dismissedRecoveryIssueIds.length > 0
          ? sql<string>`case when ${issueRecoveryActions.ownerType} in ('user', 'board') and (${issueRecoveryActions.cause} = 'native_provider_usage_limit' or ${inUuidArray(issueRecoveryActions.sourceIssueId, dismissedRecoveryIssueIds)}) then ${issueRecoveryActions.nextAction} else '' end`
          : sql<string>`case when ${issueRecoveryActions.ownerType} in ('user', 'board') and ${issueRecoveryActions.cause} = 'native_provider_usage_limit' then ${issueRecoveryActions.nextAction} else '' end`
        : sql<string>`case when ${issueRecoveryActions.ownerType} in ('user', 'board') then ${issueRecoveryActions.nextAction} else '' end`,
      createdAt: issueRecoveryActions.createdAt,
      updatedAt: issueRecoveryActions.updatedAt,
    })
    .from(issueRecoveryActions)
    .where(and(
      eq(issueRecoveryActions.companyId, companyId),
      sql`${issueRecoveryActions.status} IN ('active', 'escalated')`,
    ));
  const allRows = await timing.time("lane_recovery", () =>
    summaryOnly ? baseQuery : baseQuery.orderBy(desc(issueRecoveryActions.updatedAt), desc(issueRecoveryActions.id)),
  );
  const allActiveRecoveryIssueIds = new Set<string>();
  const recoveryRows: RecoveryLaneRow[] = [];
  const activeRecoveryActionFacts: ActiveRecoveryActionFact[] = [];
  for (const row of allRows) {
    allActiveRecoveryIssueIds.add(row.sourceIssueId);
    activeRecoveryActionFacts.push({
      id: row.id, companyId, issueId: row.sourceIssueId, sourceIssueId: row.sourceIssueId, status: row.status,
      ownerType: row.ownerType, ownerAgentId: row.ownerAgentId, ownerUserId: row.ownerUserId, createdAt: row.createdAt,
    });
    if (HUMAN_RECOVERY_OWNER_SET.has(row.ownerType)) recoveryRows.push(row);
  }
  return { recoveryRows, allActiveRecoveryIssueIds, activeRecoveryActionFacts };
}

async function loadReviewLane(
  options: AttentionSourceLaneOptions,
  idleExternalChatIssueIdsPromise: Promise<readonly string[]>,
) {
  const { readDb, companyId, readCondition, includeAllSources, timing } = options;
  if (!includeAllSources) return [];
  const idleExternalChatIssueIds = await idleExternalChatIssueIdsPromise;
  return timing.time("lane_reviews", async (setAttrs) => {
    const rows = await readDb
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
        createdByAgentId: issues.createdByAgentId,
        lastStatusDecisionId: issues.lastStatusDecisionId,
        executionState: issues.executionState,
        executionPolicy: sql<Record<string, unknown> | null>`case when ${issues.monitorNextCheckAt} is not null then jsonb_build_object('monitor', ${issues.executionPolicy} -> 'monitor') else null end`,
        monitorNextCheckAt: issues.monitorNextCheckAt,
        monitorAttemptCount: issues.monitorAttemptCount,
        createdAt: issues.createdAt,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .where(and(
        eq(issues.companyId, companyId),
        sql`${issues.status} = 'in_review'`,
        scopedExecutionIssueCondition(idleExternalChatIssueIds),
        readCondition,
      ))
      .orderBy(desc(issues.updatedAt), desc(issues.id));
    setAttrs({ "attention.read.review_count": rows.length });
    return rows.map((row) => ({ ...row, reviewPolicy: row.reviewPolicy ?? null }));
  });
}

async function loadFastBlockedRootsLane(options: AttentionSourceLaneOptions) {
  const { readDb, companyId, readCondition, includeAllSources, timing } = options;
  if (!includeAllSources) return [] as Awaited<ReturnType<typeof loadBlockedAttentionRootsFast>>;
  return timing.time("lane_blocked_roots", async (setAttrs) => {
    const rows = await loadBlockedAttentionRootsFast(readDb, companyId, readCondition);
    setAttrs({ "attention.read.blocked_root_count": rows.length });
    return rows;
  });
}

async function loadBlockedGraphLane(
  options: AttentionSourceLaneOptions,
  fastRoots: Awaited<ReturnType<typeof loadBlockedAttentionRootsFast>>,
  preloaded: PreloadedBlockerAttentionFacts,
  preloadedGraph?: PreloadedBlockerAttentionGraph,
) {
  const { readDb, companyId, readCondition, includeAllSources, timing } = options;
  if (!includeAllSources) {
    return {
      blockedIssues: [] as BlockedAttentionIssue[],
      countedBlockerAttention: null as Awaited<ReturnType<ReturnType<typeof issueService>["listBlockerAttention"]>> | null,
      usedFastBlockedOrder: false,
    };
  }
  if (fastRoots.length === 0) {
    return {
      blockedIssues: [] as BlockedAttentionIssue[],
      countedBlockerAttention: null as Awaited<ReturnType<ReturnType<typeof issueService>["listBlockerAttention"]>> | null,
      usedFastBlockedOrder: true,
    };
  }
  const issuesSvc = issueService(readDb);
  // If the blocker graph fits inside the node/edge traversal cap, classification
  // is order-invariant across roots, so we avoid per-row comment/activity sort
  // subqueries and full `issuesSvc.list` hydration on both summary and feed.
  if (fastRoots.length <= BLOCKER_ATTENTION_MAX_NODES) {
    const batch = await timing.time("lane_blocker_graph", () =>
      issuesSvc.listBlockerAttentionBatch(companyId, fastRoots, readDb, {
        preloaded,
        ...(preloadedGraph !== undefined ? { preloadedGraph } : {}),
      }),
    );
    const fitsWithinCap = batch.deferredRootIds.size === 0
      && batch.nodeCount < BLOCKER_ATTENTION_MAX_NODES
      && batch.edgeCount < BLOCKER_ATTENTION_MAX_NODES * 2;
    if (fitsWithinCap) {
      return {
        blockedIssues: fastRoots as BlockedAttentionIssue[],
        countedBlockerAttention: batch.attention,
        usedFastBlockedOrder: true,
      };
    }
  }
  // Graph hit the 2,000-node or 4,000-edge cap: fall back to canonical
  // `listBlockerAttentionRoots` order and go straight to the canonical
  // depth-by-depth traversal without repeating the capped recursive query.
  const orderedRoots = await timing.time("lane_blocked_roots", () =>
    issuesSvc.listBlockerAttentionRoots(companyId, { status: "blocked", readCondition }),
  );
  const countedBlockerAttention = await timing.time("lane_blocker_graph", () =>
    issuesSvc.listBlockerAttention(companyId, orderedRoots, readDb, {
      preloaded,
      disableRecursiveFastPath: true,
    }),
  );
  return {
    blockedIssues: orderedRoots as BlockedAttentionIssue[],
    countedBlockerAttention,
    usedFastBlockedOrder: false,
  };
}

async function loadDecisionLane(options: AttentionSourceLaneOptions) {
  const { readDb, companyId, summaryOnly, dismissals, includeAllSources, all, openDecisionLimit, timing } = options;
  if (!includeAllSources) {
    return { openDecisions: [], bundleRows: [] as Array<{ id: string; title: string }> };
  }
  return timing.time("lane_decisions", async () => {
    const openDecisionQuery = readDb
      .select({
        id: decisions.id,
        bundleId: decisions.bundleId,
        originAgentId: decisions.originAgentId,
        ruleKey: decisions.ruleKey,
        title: decisions.title,
        changeContent: changeHashExpr(
          summaryOnly,
          dismissals,
          decisions.id,
          "attention:decision:",
          sql<string>`md5(jsonb_build_object('title', ${decisions.title}, 'body', ${decisions.body}, 'options', ${decisions.options})::text)`,
        ),
        body: summaryOnly ? sql<string>`''` : decisions.body,
        status: decisions.status,
        expiresAt: decisions.expiresAt,
        originIssueId: decisions.originIssueId,
        createdAt: decisions.createdAt,
        updatedAt: decisions.updatedAt,
      })
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open")))
      .orderBy(desc(decisions.updatedAt), desc(decisions.id));
    const openDecisions = await (all ? openDecisionQuery : openDecisionQuery.limit(openDecisionLimit));
    const bundleIds = !summaryOnly
      ? [...new Set(openDecisions.map((decision) => decision.bundleId).filter((value): value is string => Boolean(value)))]
      : [];
    const bundleRows = bundleIds.length > 0
      ? await readDb
          .select({ id: decisionBundles.id, title: decisionBundles.title })
          .from(decisionBundles)
          .where(and(eq(decisionBundles.companyId, companyId), inArray(decisionBundles.id, bundleIds)))
      : [];
    return { openDecisions, bundleRows };
  });
}

function loadJoinLane(options: AttentionSourceLaneOptions) {
  const { readDb, companyId, includeJoins, timing } = options;
  if (!includeJoins) return Promise.resolve([]);
  return timing.time("lane_joins", () =>
    readDb
      .select({
        id: joinRequests.id,
        requestType: joinRequests.requestType,
        status: joinRequests.status,
        requestingUserId: joinRequests.requestingUserId,
        requestEmailSnapshot: joinRequests.requestEmailSnapshot,
        agentName: joinRequests.agentName,
        adapterType: joinRequests.adapterType,
        createdAt: joinRequests.createdAt,
        updatedAt: joinRequests.updatedAt,
      })
      .from(joinRequests)
      .innerJoin(invites, eq(joinRequests.inviteId, invites.id))
      .where(and(
        eq(joinRequests.companyId, companyId),
        eq(invites.companyId, companyId),
        eq(joinRequests.status, "pending_approval"),
      ))
      .orderBy(desc(joinRequests.updatedAt), desc(joinRequests.id)),
  );
}

function extractProviderHoldRunIds(recoveryRows: readonly RecoveryLaneRow[]) {
  return recoveryRows.flatMap((row) =>
    row.cause === "native_provider_usage_limit" && typeof row.evidence?.runId === "string" && UUID_RE.test(row.evidence.runId) ? [row.evidence.runId] : []);
}

async function loadFailedRunLane(options: AttentionSourceLaneOptions, recoveryPromise: ReturnType<typeof loadRecoveryLane>) {
  const { readDb, companyId, summaryOnly, includeAllSources, timing } = options;
  if (!includeAllSources) {
    return {
      scheduledByRun: new Map<string, Awaited<ReturnType<typeof scheduledProviderWaits>>[number]["limit"]>(),
      failedRows: [] as Array<
        | Awaited<ReturnType<typeof listAttentionExhaustedRuns>>[number]
        | Awaited<ReturnType<typeof scheduledProviderWaits>>[number]
      >,
      failedRunsWithNewerRun: new Set<string>(),
    };
  }
  return timing.time("lane_failed_runs", async () => {
    const [exhausted, scheduled, { recoveryRows }] = await Promise.all([
      listAttentionExhaustedRuns(readDb, companyId, { excludeClosedIssues: true, compact: summaryOnly }),
      scheduledProviderWaits(readDb, companyId),
      recoveryPromise,
    ]);
    const holdRunIds = new Set(extractProviderHoldRunIds(recoveryRows));
    const scheduledByRun = new Map(scheduled.map((run) => [run.id, run.limit]));
    const failedRows = [...exhausted, ...scheduled];
    const newerRunProbes = exhausted.flatMap((row) => {
      if (scheduledByRun.has(row.id) || holdRunIds.has(row.id)) return [];
      if (row.providerLimited && row.providerResumed) return [];
      if (row.settledProviderHold) return [];
      return [{ id: row.id, agentId: row.agentId, issueId: row.boundTaskId ?? readRunIssueId(row.contextSnapshot), createdAt: row.createdAt }];
    });
    const failedRunsWithNewerRun = newerRunProbes.length > 0
      ? await listFailedRunsWithNewerRun(readDb, companyId, newerRunProbes)
      : new Set<string>();
    return { scheduledByRun, failedRows, failedRunsWithNewerRun };
  });
}

async function loadBudgetIncidentLane(options: AttentionSourceLaneOptions) {
  const { readDb, companyId, summaryOnly, includeAllSources, timing } = options;
  if (!includeAllSources) return [];
  return timing.time("lane_budget_incidents", async () => {
    // Check open incidents with one cheap indexed read first: summary reads and
    // companies with zero open incidents avoid opening an accounting snapshot
    // transaction; when open incidents exist on feed reads, use `openIncidents`
    // instead of `overview` so we never compute spend for every budget policy.
    const rows = await readDb
      .select({
        id: budgetIncidents.id,
        policyId: budgetIncidents.policyId,
        scopeType: budgetIncidents.scopeType,
        scopeId: budgetIncidents.scopeId,
        windowStart: budgetIncidents.windowStart,
        thresholdType: budgetIncidents.thresholdType,
        amountLimit: budgetIncidents.amountLimit,
        amountObserved: budgetIncidents.amountObserved,
        status: budgetIncidents.status,
        approvalId: budgetIncidents.approvalId,
        createdAt: budgetIncidents.createdAt,
        updatedAt: budgetIncidents.updatedAt,
      })
      .from(budgetIncidents)
      .where(and(eq(budgetIncidents.companyId, companyId), eq(budgetIncidents.status, "open")))
      .orderBy(desc(budgetIncidents.createdAt));
    if (rows.length === 0 || summaryOnly) {
      return rows.map((row) => ({
        ...row,
        scopeName: "",
        approvalStatus: null as string | null,
      }));
    }
    return budgetService(readDb).openIncidents(companyId);
  });
}

function loadErroredAgentLane(options: AttentionSourceLaneOptions) {
  const { readDb, companyId, includeAllSources, timing } = options;
  if (!includeAllSources) return Promise.resolve([]);
  return timing.time("lane_errored_agents", () =>
    readDb
      .select({
        id: agents.id,
        companyId: agents.companyId,
        name: agents.name,
        role: agents.role,
        status: agents.status,
        errorReason: agents.errorReason,
        lastRunId: agentRuntimeState.lastRunId,
        lastError: agentRuntimeState.lastError,
        createdAt: agents.createdAt,
        updatedAt: agents.updatedAt,
      })
      .from(agents)
      .leftJoin(agentRuntimeState, and(eq(agentRuntimeState.agentId, agents.id), eq(agentRuntimeState.companyId, companyId)))
      .where(and(eq(agents.companyId, companyId), eq(agents.status, ATTENTION_AGENT_ERROR_STATUS)))
      .orderBy(desc(agents.updatedAt), desc(agents.id)),
  );
}

export async function loadCompanyAgents(readDb: Db, companyId: string) {
  return readDb.select({
    id: agents.id, companyId: agents.companyId, name: agents.name,
    role: agents.role, reportsTo: agents.reportsTo, status: agents.status,
  }).from(agents).where(eq(agents.companyId, companyId));
}

async function loadCompanyPendingOrRevisionApprovals(readDb: Db, companyId: string) {
  return readDb.select({
    issueId: issueApprovals.issueId, approvalId: approvals.id,
    status: approvals.status, createdAt: approvals.createdAt,
  }).from(approvals)
    .innerJoin(issueApprovals, and(eq(issueApprovals.approvalId, approvals.id), eq(issueApprovals.companyId, companyId)))
    .where(and(
      eq(approvals.companyId, companyId),
      sql`${approvals.status} IN ('pending', 'revision_requested')`,
    ))
    .orderBy(asc(approvals.createdAt), asc(approvals.id));
}

async function loadReviewAndInteractionPreLane(
  options: AttentionSourceLaneOptions,
  interactionsPromise: ReturnType<typeof loadInteractionLane>,
  recoveryPromise: ReturnType<typeof loadRecoveryLane>,
  reviewsPromise: ReturnType<typeof loadReviewLane>,
  fastBlockedRootsPromise: ReturnType<typeof loadFastBlockedRootsLane>,
) {
  const { readDb, companyId, summaryOnly, includeAllSources, timing } = options;
  let companyAgentsPromise: ReturnType<typeof loadCompanyAgents> | null = null;
  const ensureCompanyAgents = () => {
    if (!companyAgentsPromise) {
      companyAgentsPromise = loadCompanyAgents(readDb, companyId);
      void companyAgentsPromise.catch(() => undefined);
    }
    return companyAgentsPromise;
  };
  const companyPendingOrRevisionApprovalsPromise = includeAllSources
    ? loadCompanyPendingOrRevisionApprovals(readDb, companyId)
    : Promise.resolve([] as Array<{ issueId: string; approvalId: string; status: string; createdAt: Date }>);
  void companyPendingOrRevisionApprovalsPromise.catch(() => undefined);
  const interactionNeedsAgents = (rows: Awaited<ReturnType<typeof loadInteractionLane>>["feedInteractionRows"]) =>
    rows.some((row) => row.addresseeAgentId !== null
      || (!summaryOnly && (row.createdByAgentId !== null
        || canonicalizeStoredResolverPolicy(row.effectiveResolverPolicy, row.resolverPolicyProvenance) === "not_creator")));

  void interactionsPromise.then(({ feedInteractionRows }) => {
    if (interactionNeedsAgents(feedInteractionRows)) ensureCompanyAgents();
  }, () => undefined);
  if (includeAllSources) {
    void fastBlockedRootsPromise.then((rows) => { if (rows.length > 0) ensureCompanyAgents(); }, () => undefined);
    void reviewsPromise.then((rows) => { if (rows.length > 0) ensureCompanyAgents(); }, () => undefined);
  }
  const newestSettledConfirmationAtPromise = interactionsPromise.then(({ feedInteractionRows }) => {
    const ids = feedInteractionRows.filter((row) => row.kind === "request_confirmation").map((row) => row.issueId);
    return ids.length > 0 ? loadNewestSettledConfirmationAt(readDb, companyId, ids) : new Map<string, Date>();
  });
  const holdRunsPromise = recoveryPromise.then(({ recoveryRows }) => {
    const ids = extractProviderHoldRunIds(recoveryRows);
    return ids.length > 0
      ? providerHoldRuns(readDb, companyId, ids)
      : new Map<string, Awaited<ReturnType<typeof providerHoldRuns>> extends Map<string, infer V> ? V : never>();
  });
  void newestSettledConfirmationAtPromise.catch(() => undefined);
  void holdRunsPromise.catch(() => undefined);
  const [
    { feedInteractionRows: interactionRows, pendingInteractionFacts },
    { recoveryRows, allActiveRecoveryIssueIds, activeRecoveryActionFacts },
    reviewRows,
    fastBlockedRoots,
  ] = await Promise.all([interactionsPromise, recoveryPromise, reviewsPromise, fastBlockedRootsPromise]);
  return timing.time("lane_review_prefilter", async (setAttrs) => {
    const pendingInteractionIssueIds = new Set(pendingInteractionFacts.map((row) => row.issueId));
    const reviewIssueIds = reviewRows.map((row) => row.id);
    const reviewIssueIdSet = new Set(reviewIssueIds);
    const hasReviewsOrBlockedRoots = includeAllSources && (reviewRows.length > 0 || fastBlockedRoots.length > 0);
    const hasAgentParticipantReview = reviewRows.some((review) => {
      const participant = review.executionState?.status === "pending" ? readRecord(review.executionState.currentParticipant) : null;
      return participant?.type === "agent" && typeof participant.agentId === "string" && participant.agentId.length > 0;
    });
    const needsCompanyAgents = hasReviewsOrBlockedRoots || interactionNeedsAgents(interactionRows) || hasAgentParticipantReview;
    const [companyAgentRows, newestSettledConfirmationAt, companyPendingOrRevisionApprovals, holdRuns] = await Promise.all([
      needsCompanyAgents ? ensureCompanyAgents() : Promise.resolve([]),
      newestSettledConfirmationAtPromise,
      companyPendingOrRevisionApprovalsPromise,
      holdRunsPromise,
    ]);

    const companyAgentMap = new Map(companyAgentRows.map((agent) => [agent.id, agent]));
    const invokabilityCache = new Map<string, boolean>();
    const isAgentInvokable = (agentId: string) => {
      const cached = invokabilityCache.get(agentId);
      if (cached !== undefined) return cached;
      const result = evaluateAgentInvokability(companyAgentMap.get(agentId), companyAgentRows).invokable;
      invokabilityCache.set(agentId, result);
      return result;
    };

    const boardInteractionRows = interactionRows.filter((row) =>
      row.addresseeAgentId === null || !isAgentInvokable(row.addresseeAgentId),
    );
    const visibleInteractionRows = collapsePendingConfirmationsToNewest(
      boardInteractionRows,
      newestSettledConfirmationAt,
    ).filter((row) => row.active);

    // Keep the oldest pending approval per task so each review joins the same
    // approval card deterministically on every read. Both `pending` and
    // `revision_requested` approvals cover a review for liveness prefiltering.
    const pendingApprovalByIssueId = new Map<string, string>();
    const coveredApprovalIssueIds = new Set<string>();
    for (const row of companyPendingOrRevisionApprovals) {
      if (!reviewIssueIdSet.has(row.issueId)) continue;
      coveredApprovalIssueIds.add(row.issueId);
      if (row.status === "pending" && !pendingApprovalByIssueId.has(row.issueId)) {
        pendingApprovalByIssueId.set(row.issueId, row.approvalId);
      }
    }

    // Ask `listReviewAttention` only about reviews not already covered by facts
    // we have in hand, evaluated through the shared review-path classifier.
    const monitorSafetyNowMs = Date.now() + REVIEW_MONITOR_PREFILTER_MARGIN_MS;
    const suspectReviewRows = filterSuspectReviews(companyId, reviewRows, {
      agents: companyAgentRows,
      pendingApprovalIssueIds: coveredApprovalIssueIds,
      pendingInteractionIssueIds,
      activeRecoveryIssueIds: allActiveRecoveryIssueIds,
      monitorSafetyNowMs,
    });
    setAttrs({ "attention.read.suspect_review_count": suspectReviewRows.length });

    return {
      recoveryRows,
      activeRecoveryActionFacts,
      reviewRows,
      reviewIssueIds,
      fastBlockedRoots,
      companyAgentMap,
      preloadedAgents: needsCompanyAgents ? companyAgentRows : undefined,
      visibleInteractionRows,
      pendingInteractionFacts,
      pendingApprovalByIssueId,
      pendingOrRevisionApprovalFacts: companyPendingOrRevisionApprovals.map((row) => ({
        id: row.approvalId,
        companyId,
        issueId: row.issueId,
        status: row.status,
        createdAt: row.createdAt,
      })),
      holdRuns,
      suspectReviewRows,
    };
  });
}

export async function loadAttentionSourceLanes(options: AttentionSourceLaneOptions) {
  const { readDb, companyId, readCondition, countsOnly, includeApprovals, includeAllSources, timing } = options;

  return timing.time("sources", async () => {
    const idleExternalChatIssueIdsPromise: Promise<readonly string[]> = includeApprovals || includeAllSources
      ? timing.time("lane_idle_chat", async (setAttrs) => {
          const ids = await loadIdleExternalChatIssueIds(readDb, companyId);
          setAttrs({ "attention.read.idle_chat_issue_count": ids.length }); return ids;
        }) : Promise.resolve([]);
    const approvalsPromise = loadApprovalLane(options, idleExternalChatIssueIdsPromise);
    const interactionsPromise = loadInteractionLane(options);
    const recoveryPromise = loadRecoveryLane(options);
    const reviewsPromise = loadReviewLane(options, idleExternalChatIssueIdsPromise);
    const fastBlockedRootsPromise = loadFastBlockedRootsLane(options);
    const decisionsLanePromise = loadDecisionLane(options);
    const joinsPromise = loadJoinLane(options);
    const failedLanePromise = loadFailedRunLane(options, recoveryPromise);
    const budgetIncidentsPromise = loadBudgetIncidentLane(options);
    const erroredAgentsPromise = loadErroredAgentLane(options);

    const reviewAndInteractionPrePromise = loadReviewAndInteractionPreLane(
      options,
      interactionsPromise,
      recoveryPromise,
      reviewsPromise,
      fastBlockedRootsPromise,
    );

    let activeChatEndpointsPromise: Promise<ExternalWaitActiveEndpointRow[]> | null = null;
    const getActiveChatEndpointsPromise = () => {
      if (!activeChatEndpointsPromise) {
        activeChatEndpointsPromise = listActiveChatEndpoints(readDb, companyId);
        void activeChatEndpointsPromise.catch(() => undefined);
      }
      return activeChatEndpointsPromise;
    };
    if (includeAllSources) {
      // Overlap the tiny active-chat-endpoints read with `lane_review_prefilter`
      // as soon as `reviewsPromise` returns any external-wait-eligible review so
      // `lane_review_liveness` does not pay an extra serial DB RTT before
      // starting `listExternalReviewWaits`.
      void reviewsPromise.then((rows) => {
        if (rows.some((row) => row.lastStatusDecisionId !== null && row.assigneeAgentId !== null)) {
          getActiveChatEndpointsPromise();
        }
      }, () => undefined);
    }
    const sharedLivenessFactsPromise = includeAllSources
      ? new Promise<Awaited<ReturnType<typeof loadSharedAttentionLivenessFacts>> | null>((resolve, reject) => {
          let settled = false;
          let remaining = 2;
          let reviewsEmpty = false;
          void reviewsPromise.then((rows) => { if (rows.length === 0) reviewsEmpty = true; }, () => undefined);
          const start = (loadReviewFacts: boolean) => {
            if (settled) return;
            settled = true;
            loadSharedAttentionLivenessFacts(readDb, companyId, { loadActiveChatEndpoints: false, loadReviewFacts }).then(resolve, reject);
          };
          const doneEmpty = () => { if (!settled && --remaining === 0) { settled = true; resolve(null); } };
          const fail = (err: unknown) => { if (!settled) { settled = true; reject(err); } };
          fastBlockedRootsPromise.then((rows) => rows.length > 0 ? start(!reviewsEmpty) : doneEmpty(), fail);
          reviewAndInteractionPrePromise.then((pre) => pre.suspectReviewRows.length > 0 ? start(true) : doneEmpty(), fail);
        })
      : Promise.resolve(null);
    void sharedLivenessFactsPromise.catch(() => undefined);

    const preloadedBlockedGraphPromise: Promise<PreloadedBlockerAttentionGraph | undefined> = includeAllSources
      ? fastBlockedRootsPromise.then((roots) =>
          roots.length > 0 && roots.length < BLOCKER_ATTENTION_MAX_NODES
            ? timing.time("lane_blocker_graph", () =>
                preloadBlockerAttentionGraph(readDb, companyId, roots),
              )
            : undefined,
        )
      : Promise.resolve(undefined);
    void preloadedBlockedGraphPromise.catch(() => undefined);

    const blockedLanePromise = reviewAndInteractionPrePromise.then(async (pre) => {
      const [shared, preloadedGraph] =
        includeAllSources && pre.fastBlockedRoots.length > 0
          ? await Promise.all([sharedLivenessFactsPromise, preloadedBlockedGraphPromise])
          : [null, undefined];
      return loadBlockedGraphLane(options, pre.fastBlockedRoots, {
        activeRuns: shared?.activeRuns ?? [], activeWakes: shared?.activeWakes ?? [],
        pendingInteractions: pre.pendingInteractionFacts, pendingOrRevisionApprovals: pre.pendingOrRevisionApprovalFacts,
        livenessEscalationIssues: shared?.livenessEscalationIssues ?? [], activeRecoveryActions: pre.activeRecoveryActionFacts,
        agents: pre.preloadedAgents ?? [],
      }, preloadedGraph);
    });

    const reviewAttentionLanePromise = reviewAndInteractionPrePromise.then((pre) => {
      if (pre.suspectReviewRows.length === 0) return new Map<string, { state: string }>();
      return timing.time("lane_review_liveness", async (setAttrs) => {
        setAttrs({ "attention.read.review_liveness.input_count": pre.suspectReviewRows.length });
        const externalWaitSuspectIds = pre.suspectReviewRows
          .filter((row) => row.lastStatusDecisionId !== null && row.assigneeAgentId !== null)
          .map((row) => row.id);
        const externalWaitsPromise = externalWaitSuspectIds.length > 0
          ? getActiveChatEndpointsPromise().then((activeEndpoints) => activeEndpoints.length === 0 ? [] : listExternalReviewWaits(readDb, companyId, externalWaitSuspectIds, { traceSubPhase: timing.traceReviewLiveness, activeEndpoints }))
          : null;
        void externalWaitsPromise?.catch(() => undefined);
        const [shared, externalWaits, activeChatEndpoints] = await Promise.all([
          sharedLivenessFactsPromise, externalWaitsPromise ?? Promise.resolve(null), activeChatEndpointsPromise ?? Promise.resolve(undefined),
        ]);
        return issueService(readDb).listReviewAttention(companyId, pre.suspectReviewRows, readDb, {
          traceSubPhase: timing.traceReviewLiveness,
          ...(externalWaits !== null ? { readExternalReviewWaits: async (ids) => { const set = new Set(ids); return externalWaits.filter((w) => set.has(w.issueId)); } } : {}),
          preloaded: {
            reviewIssues: pre.suspectReviewRows.map((row) => ({
              id: row.id, companyId: row.companyId, identifier: row.identifier, title: row.title,
              status: row.status, assigneeAgentId: row.assigneeAgentId, assigneeUserId: row.assigneeUserId,
              createdByAgentId: row.createdByAgentId, conversationAgentId: null, conversationUserId: null,
              conversationState: null, executionPolicy: row.executionPolicy, executionState: row.executionState,
              monitorNextCheckAt: row.monitorNextCheckAt, monitorAttemptCount: row.monitorAttemptCount,
              lastStatusDecisionId: row.lastStatusDecisionId, updatedAt: row.updatedAt, externalConversationState: null,
            })),
            agents: pre.preloadedAgents, activeRecoveryActions: pre.activeRecoveryActionFacts,
            pendingOrRevisionApprovals: pre.pendingOrRevisionApprovalFacts, pendingInteractions: pre.pendingInteractionFacts,
            activeRuns: shared?.activeRuns ?? [], activeWakes: shared?.activeWakes ?? [],
            livenessEscalationIssues: shared?.livenessEscalationIssues ?? [], strandedRecoveryIssues: shared?.strandedRecoveryIssues,
            undeliveredToolDeliveries: shared?.undeliveredToolDeliveries, runLinkedToolWakes: shared?.runLinkedToolWakes,
            deliveredToolContinuationCandidates: shared?.deliveredToolContinuationCandidates, activeChatEndpoints, skipUserNames: true,
          },
        });
      });
    });

    const hydrationLanePromise = Promise.all([
      idleExternalChatIssueIdsPromise,
      reviewAndInteractionPrePromise,
      approvalsPromise,
      decisionsLanePromise,
      joinsPromise,
      blockedLanePromise,
      failedLanePromise,
      budgetIncidentsPromise,
      erroredAgentsPromise,
    ]).then(async ([
      idleExternalChatIssueIds,
      pre,
      pendingApprovals,
      { openDecisions, bundleRows },
      pendingJoins,
      { blockedIssues, countedBlockerAttention, usedFastBlockedOrder },
      { scheduledByRun, failedRows, failedRunsWithNewerRun },
      openBudgetIncidents,
      erroredAgents,
    ]) => {
      const blockerAttentionOf = (issue: BlockedAttentionIssue) => countedBlockerAttention
        ? countedBlockerAttention.get(issue.id)
        : issue.blockerAttention;

      const terminalBlockerIssueIds = includeAllSources
        ? blockedIssues.flatMap((issue) => {
            const blockerAttention = blockerAttentionOf(issue);
            if (!terminalBlockerRequiresAttention(blockerAttention)) return [];
            const terminalIssueId = blockerAttention.terminalBlockerIssueId;
            if (!terminalIssueId) return [];
            if (terminalIssueId === issue.id && (countsOnly || usedFastBlockedOrder)) return [];
            return [terminalIssueId];
          })
        : [];

      const survivingFailedRows = failedRows.filter((run) => {
        const scheduledLimit = scheduledByRun.get(run.id);
        if (!scheduledLimit && (failedRunsWithNewerRun.has(run.id) || ("providerResumed" in run && run.providerLimited && run.providerResumed))) {
          return false;
        }
        if (pre.holdRuns.has(run.id) || ("settledProviderHold" in run && run.settledProviderHold)) {
          return false;
        }
        return true;
      });
      const survivingFailedIssueIds = survivingFailedRows.map(
        (row) => row.boundTaskId ?? readRunIssueId(row.contextSnapshot),
      );

      // Both `reviewRows` and fast-loaded `blockedIssues` already include the
      // complete `IssueSubjectRow` projection (including `reviewPolicy`) under
      // the same visibility and actor read predicates, so they never need to be
      // re-fetched here before view filtering and pagination.
      const reviewRowById = new Map<string, IssueSubjectRow>(pre.reviewRows.map((row) => [row.id, row]));
      const blockedRowById = usedFastBlockedOrder
        ? new Map<string, IssueSubjectRow>(blockedIssues.map((row) => [row.id, row]))
        : new Map<string, IssueSubjectRow>();
      const alreadyLoaded = (id: string) => reviewRowById.has(id) || blockedRowById.has(id);

      const sharedExecutionIssueIds: Array<string | null | undefined> = [];
      if (includeApprovals) {
        for (const row of pendingApprovals) sharedExecutionIssueIds.push(row.linkedIssueId);
      }
      if (includeAllSources) {
        for (const decision of openDecisions) sharedExecutionIssueIds.push(decision.originIssueId);
        for (const recovery of pre.recoveryRows) {
          sharedExecutionIssueIds.push(recovery.sourceIssueId, recovery.recoveryIssueId);
        }
        if (!countsOnly && !usedFastBlockedOrder) {
          for (const issue of blockedIssues) sharedExecutionIssueIds.push(issue.id);
        }
        for (const issueId of terminalBlockerIssueIds) sharedExecutionIssueIds.push(issueId);
        for (const issueId of survivingFailedIssueIds) sharedExecutionIssueIds.push(issueId);
      }
      const neededExecutionIssueIds = sharedExecutionIssueIds.filter(
        (id): id is string => Boolean(id) && !alreadyLoaded(id!),
      );
      const neededInteractionIssueIds = pre.visibleInteractionRows
        .map((row) => row.issueId)
        .filter((id) => !alreadyLoaded(id));
      const allNeededIssueIds = [...neededExecutionIssueIds, ...neededInteractionIssueIds];
      const hasInteractionIssueIds = neededInteractionIssueIds.length > 0;

      // Project/workspace context is loaded only for the final visible page in
      // `attention.ts`; keep this lookup lean (`includeContext = false`) for
      // both summary and feed reads.
      const fetchedIssues = allNeededIssueIds.length > 0
        ? await timing.time("lane_issue_hydration", () =>
            issueSummaryMap(
              readDb,
              companyId,
              allNeededIssueIds,
              readCondition,
              hasInteractionIssueIds,
              false,
              idleExternalChatIssueIds,
            ),
          )
        : new Map<string, IssueSummaryRow>();

      return {
        pre,
        pendingApprovals,
        openDecisions,
        bundleRows,
        pendingJoins,
        blockedIssues,
        blockedRowById,
        usedFastBlockedOrder,
        blockerAttentionOf,
        scheduledByRun,
        survivingFailedRows,
        openBudgetIncidents,
        erroredAgents,
        reviewRowById,
        fetchedIssues,
      };
    });

    const [hydrated, reviewAttentionByIssueId] = await Promise.all([
      hydrationLanePromise,
      reviewAttentionLanePromise,
    ]);

    return {
      ...hydrated,
      reviewAttentionByIssueId,
    };
  });
}

export type AttentionSourceLanes = Awaited<ReturnType<typeof loadAttentionSourceLanes>>;

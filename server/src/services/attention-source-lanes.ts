import { and, asc, desc, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agentRuntimeState,
  agents,
  approvals,
  assets,
  budgetIncidents,
  decisionBundles,
  decisions,
  documents,
  invites,
  issueApprovals,
  issueAttachments,
  issueDocuments,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issues,
  joinRequests,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import {
  RESPONSIBILITY_DASHBOARD_ORIGIN_KIND,
  deriveProjectUrlKey,
  type AttentionDetailImage,
  type AttentionProjectRef,
  type AttentionWorkspaceRef,
  type IssueReviewPolicy,
} from "@paperclipai/shared";
import { approvalExecutionIssueCondition, firstApprovalIssueId } from "./approval-visibility.js";
import { evaluateAgentInvokability } from "./agent-invokability.js";
import { listAttentionExhaustedRuns } from "./attention-exhausted-runs.js";
import { providerHoldRuns, scheduledProviderWaits } from "./attention-provider-limits.js";
import {
  ATTENTION_AGENT_ERROR_STATUS,
  collapsePendingConfirmationsToNewest,
  listFailedRunsWithNewerRun,
  loadNewestSettledConfirmationAt,
  readRunIssueId,
  recoveryActionAttentionCondition,
  terminalBlockerRequiresAttention,
} from "./attention-source-eligibility.js";
import {
  REVIEW_MONITOR_PREFILTER_MARGIN_MS,
  extractDismissedUuidIds,
  filterSuspectReviews,
} from "./attention-summary-enrichment.js";
import { budgetService } from "./budgets.js";
import { activeIssueInteractionCondition, deferrableInteractionCondition } from "./issue-question-context.js";
import { canonicalizeStoredResolverPolicy } from "./issue-thread-interaction-resolution.js";
import { attentionIssueCondition, executionIssueCondition } from "./issue-visibility.js";
import { issueService } from "./issues.js";

export const PENDING_INTERACTION_STATUSES = ["pending"] as const;
const DETAIL_IMAGE_LIMIT = 3;
const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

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
};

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

export async function issueSummaryMap(
  db: Db,
  companyId: string,
  issueIds: Array<string | null | undefined>,
  readCondition: SQL<boolean> = sql<boolean>`true`,
  includeConversations = false,
  /** False for a count: the same tasks, without their project and workspace. */
  includeContext = true,
) {
  const ids = [...new Set(issueIds.filter((value): value is string => Boolean(value)))];
  if (ids.length === 0) return new Map<string, IssueSummaryRow>();
  const readable = and(
    eq(issues.companyId, companyId),
    inArray(issues.id, ids),
    attentionIssueCondition(includeConversations),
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
  readCondition: SQL<boolean> = sql<boolean>`true`,
) {
  const ids = [...new Set(issueIds.filter((value): value is string => Boolean(value)))];
  if (ids.length === 0) return new Map<string, AttentionDetailImage[]>();
  const rows = await db
    .select({
      issueId: issueAttachments.issueId,
      assetId: issueAttachments.assetId,
      originalFilename: assets.originalFilename,
    })
    .from(issueAttachments)
    .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
    .innerJoin(issues, and(eq(issueAttachments.issueId, issues.id), eq(issues.companyId, companyId)))
    .where(and(
      eq(issueAttachments.companyId, companyId),
      eq(assets.companyId, companyId),
      inArray(issueAttachments.issueId, ids),
      sql`${assets.contentType} like 'image/%'`,
      readCondition,
    ))
    .orderBy(asc(issueAttachments.issueId), asc(issueAttachments.createdAt), asc(issueAttachments.id));

  const map = new Map<string, AttentionDetailImage[]>();
  for (const row of rows) {
    const images = map.get(row.issueId) ?? [];
    if (images.length >= DETAIL_IMAGE_LIMIT) continue;
    images.push({ assetId: row.assetId, alt: row.originalFilename ?? null });
    map.set(row.issueId, images);
  }
  return map;
}

export async function planDocumentMap(
  db: Db,
  companyId: string,
  issueIds: Array<string | null | undefined>,
  readCondition: SQL<boolean> = sql<boolean>`true`,
) {
  const ids = [...new Set(issueIds.filter((value): value is string => Boolean(value)))];
  if (ids.length === 0) return new Map<string, PlanDocumentSummary>();
  const rows = await db
    .select({
      issueId: issueDocuments.issueId,
      title: documents.title,
      body: documents.latestBody,
    })
    .from(issueDocuments)
    .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
    .innerJoin(issues, and(eq(issueDocuments.issueId, issues.id), eq(issues.companyId, companyId)))
    .where(and(
      eq(issueDocuments.companyId, companyId),
      eq(documents.companyId, companyId),
      eq(issueDocuments.key, "plan"),
      inArray(issueDocuments.issueId, ids),
      readCondition,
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
    .select({
      blockedIssueId: issueRelations.relatedIssueId,
      id: issues.id,
      identifier: issues.identifier,
      title: issues.title,
    })
    .from(issueRelations)
    .innerJoin(issues, eq(issueRelations.issueId, issues.id))
    .where(and(
      eq(issueRelations.companyId, companyId),
      eq(issues.companyId, companyId),
      eq(issueRelations.type, "blocks"),
      inArray(issueRelations.relatedIssueId, ids),
      isNull(issues.hiddenAt),
      readCondition,
    ))
    .orderBy(asc(issueRelations.relatedIssueId), asc(issueRelations.createdAt), asc(issueRelations.id));
  const map = new Map<string, BlockingIssueSummary>();
  for (const row of rows) {
    if (!map.has(row.blockedIssueId)) {
      map.set(row.blockedIssueId, { id: row.id, identifier: row.identifier, title: row.title });
    }
  }
  return map;
}

export type AttentionSourceLaneOptions = {
  readDb: Db;
  companyId: string;
  readCondition: SQL<boolean>;
  dismissals: ReadonlyMap<string, unknown>;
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

function loadApprovalLane(options: AttentionSourceLaneOptions) {
  const { readDb, companyId, summaryOnly, dismissals, includeApprovals } = options;
  if (!includeApprovals) return Promise.resolve([]);
  return readDb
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
    .where(and(eq(approvals.companyId, companyId), eq(approvals.status, "pending"), approvalExecutionIssueCondition()))
    .orderBy(desc(approvals.updatedAt), desc(approvals.id));
}

function loadInteractionLane(options: AttentionSourceLaneOptions) {
  const { readDb, companyId, summaryOnly, includeQueues, dismissals, questionIssueIds } = options;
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
  return readDb
    .select({
      id: issueThreadInteractions.id,
      issueId: issueThreadInteractions.issueId,
      kind: issueThreadInteractions.kind,
      status: issueThreadInteractions.status,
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
      active: sql<boolean>`${activeIssueInteractionCondition()}`,
      required: sql<boolean>`not ${deferrableInteractionCondition()}`,
    })
    .from(issueThreadInteractions)
    .where(and(
      eq(issueThreadInteractions.companyId, companyId),
      inArray(issueThreadInteractions.status, [...PENDING_INTERACTION_STATUSES]),
      ne(issueThreadInteractions.kind, "suggest_routine"),
      ne(issueThreadInteractions.kind, "propose_responsibility_bar"),
      ne(issueThreadInteractions.kind, "propose_automation"),
      ne(issueThreadInteractions.kind, "propose_dashboard_changes"),
      // Non-confirmation kinds never supersede older pending rows, so drop
      // inactive historical questions in SQL instead of shipping them.
      or(
        eq(issueThreadInteractions.kind, "request_confirmation"),
        activeIssueInteractionCondition(),
      ),
      sql`not exists (select 1 from ${issues} dashboard_issue where dashboard_issue.id = ${issueThreadInteractions.issueId} and dashboard_issue.origin_kind = ${RESPONSIBILITY_DASHBOARD_ORIGIN_KIND})`,
      questionIssueIds ? inArray(issueThreadInteractions.issueId, [...questionIssueIds]) : undefined,
      questionIssueIds ? eq(issueThreadInteractions.kind, "ask_user_questions") : undefined,
    ))
    .orderBy(desc(issueThreadInteractions.updatedAt), desc(issueThreadInteractions.id));
}

function loadRecoveryLane(options: AttentionSourceLaneOptions) {
  const { readDb, companyId, summaryOnly, includeAllSources } = options;
  if (!includeAllSources) return Promise.resolve([]);
  return readDb
    .select({
      id: issueRecoveryActions.id,
      sourceIssueId: issueRecoveryActions.sourceIssueId,
      recoveryIssueId: issueRecoveryActions.recoveryIssueId,
      kind: issueRecoveryActions.kind,
      status: issueRecoveryActions.status,
      ownerType: issueRecoveryActions.ownerType,
      ownerUserId: issueRecoveryActions.ownerUserId,
      cause: issueRecoveryActions.cause,
      fingerprint: issueRecoveryActions.fingerprint,
      evidence: summaryOnly
        ? sql<Record<string, unknown>>`case when ${issueRecoveryActions.cause} = 'native_provider_usage_limit' then ${issueRecoveryActions.evidence} else '{}'::jsonb end`
        : issueRecoveryActions.evidence,
      nextAction: issueRecoveryActions.nextAction,
      createdAt: issueRecoveryActions.createdAt,
      updatedAt: issueRecoveryActions.updatedAt,
    })
    .from(issueRecoveryActions)
    .where(and(
      eq(issueRecoveryActions.companyId, companyId),
      recoveryActionAttentionCondition(),
    ))
    .orderBy(desc(issueRecoveryActions.updatedAt), desc(issueRecoveryActions.id));
}

function loadReviewLane(options: AttentionSourceLaneOptions) {
  const { readDb, companyId, readCondition, includeAllSources } = options;
  if (!includeAllSources) return Promise.resolve([]);
  return readDb
    .select({
      id: issues.id,
      companyId: issues.companyId,
      identifier: issues.identifier,
      title: issues.title,
      status: issues.status,
      priority: issues.priority,
      assigneeAgentId: issues.assigneeAgentId,
      assigneeUserId: issues.assigneeUserId,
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
      eq(issues.status, "in_review"),
      executionIssueCondition(),
      readCondition,
    ))
    .orderBy(desc(issues.updatedAt), desc(issues.id));
}

async function loadBlockedLane(options: AttentionSourceLaneOptions) {
  const { readDb, companyId, readCondition, summaryOnly, includeAllSources } = options;
  if (!includeAllSources) {
    return {
      blockedIssues: [] as BlockedAttentionIssue[],
      countedBlockerAttention: null as Awaited<ReturnType<ReturnType<typeof issueService>["listBlockerAttention"]>> | null,
    };
  }
  const issuesSvc = issueService(readDb);
  const blockedIssues = (await (summaryOnly
    ? issuesSvc.listBlockerAttentionRoots(companyId, { status: "blocked", readCondition })
    : issuesSvc.list(companyId, { status: "blocked", includeBlockedBy: true, readCondition })
  )) as BlockedAttentionIssue[];
  const countedBlockerAttention = summaryOnly && blockedIssues.length > 0
    ? await issuesSvc.listBlockerAttention(companyId, blockedIssues)
    : null;
  return { blockedIssues, countedBlockerAttention };
}

async function loadDecisionLane(options: AttentionSourceLaneOptions) {
  const { readDb, companyId, summaryOnly, dismissals, includeAllSources, all, openDecisionLimit } = options;
  if (!includeAllSources) {
    return { openDecisions: [], bundleRows: [] as Array<{ id: string; title: string }> };
  }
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
}

function loadJoinLane(options: AttentionSourceLaneOptions) {
  const { readDb, companyId, includeJoins } = options;
  if (!includeJoins) return Promise.resolve([]);
  return readDb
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
    .orderBy(desc(joinRequests.updatedAt), desc(joinRequests.id));
}

async function loadFailedRunLane(options: AttentionSourceLaneOptions) {
  const { readDb, companyId, summaryOnly, includeAllSources } = options;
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
  const [exhausted, scheduled] = await Promise.all([
    listAttentionExhaustedRuns(readDb, companyId, {
      excludeClosedIssues: true,
      compact: summaryOnly,
    }),
    scheduledProviderWaits(readDb, companyId),
  ]);
  const scheduledByRun = new Map(scheduled.map((run) => [run.id, run.limit]));
  const failedRows = [...exhausted, ...scheduled];
  const newerRunProbes = failedRows.flatMap((row) => {
    if (scheduledByRun.has(row.id)) return [];
    if ("providerResumed" in row && row.providerLimited && row.providerResumed) return [];
    if ("settledProviderHold" in row && row.settledProviderHold) return [];
    return [{
      id: row.id,
      agentId: row.agentId,
      issueId: row.boundTaskId ?? readRunIssueId(row.contextSnapshot),
      createdAt: row.createdAt,
    }];
  });
  const failedRunsWithNewerRun = newerRunProbes.length > 0
    ? await listFailedRunsWithNewerRun(readDb, companyId, newerRunProbes)
    : new Set<string>();
  return { scheduledByRun, failedRows, failedRunsWithNewerRun };
}

async function loadBudgetIncidentLane(options: AttentionSourceLaneOptions) {
  const { readDb, companyId, summaryOnly, includeAllSources } = options;
  if (!includeAllSources) return [];
  // A count reads open budget incidents directly in one read query without
  // the overview's spend sums or scope-name hydration transaction.
  if (summaryOnly) {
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
    return rows.map((row) => ({
      ...row,
      scopeName: "",
      approvalStatus: null as string | null,
    }));
  }
  return (await budgetService(readDb).overview(companyId)).activeIncidents;
}

function loadErroredAgentLane(options: AttentionSourceLaneOptions) {
  const { readDb, companyId, includeAllSources } = options;
  if (!includeAllSources) return Promise.resolve([]);
  return readDb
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
    .orderBy(desc(agents.updatedAt), desc(agents.id));
}

async function loadReviewAndInteractionPreLane(
  options: AttentionSourceLaneOptions,
  interactionsPromise: ReturnType<typeof loadInteractionLane>,
  recoveryPromise: ReturnType<typeof loadRecoveryLane>,
  reviewsPromise: ReturnType<typeof loadReviewLane>,
) {
  const { readDb, companyId, summaryOnly, includeAllSources } = options;
  const [interactionRows, recoveryRows, reviewRows] = await Promise.all([
    interactionsPromise,
    recoveryPromise,
    reviewsPromise,
  ]);
  const pendingInteractionIssueIds = new Set(interactionRows.map((row) => row.issueId));
  const activeRecoveryIssueIds = new Set(recoveryRows.map((row) => row.sourceIssueId));
  const reviewIssueIds = reviewRows.map((row) => row.id);

  const hasAgentParticipantReview = reviewRows.some((review) => {
    const participant = review.executionState?.status === "pending"
      ? readRecord(review.executionState.currentParticipant)
      : null;
    return participant?.type === "agent"
      && typeof participant.agentId === "string"
      && participant.agentId.length > 0;
  });
  const needsCompanyAgents = interactionRows.some((row) =>
    row.addresseeAgentId !== null
    || (!summaryOnly && canonicalizeStoredResolverPolicy(row.effectiveResolverPolicy, row.resolverPolicyProvenance) === "not_creator"),
  ) || hasAgentParticipantReview;

  const hasUnaddressedConfirmation = interactionRows.some(
    (row) => row.kind === "request_confirmation" && row.addresseeAgentId === null,
  );
  const hasAgentAddressedConfirmation = interactionRows.some(
    (row) => row.kind === "request_confirmation" && row.addresseeAgentId !== null,
  );
  const holdRunIds = recoveryRows.flatMap((row) =>
    row.cause === "native_provider_usage_limit"
    && typeof row.evidence?.runId === "string"
    && UUID_RE.test(row.evidence.runId)
      ? [row.evidence.runId]
      : [],
  );

  const [companyAgentRows, initialSettledConfirmations, pendingReviewApprovalRows, holdRuns] = await Promise.all([
    needsCompanyAgents
      ? readDb
          .select({
            id: agents.id,
            companyId: agents.companyId,
            name: agents.name,
            role: agents.role,
            reportsTo: agents.reportsTo,
            status: agents.status,
          })
          .from(agents)
          .where(eq(agents.companyId, companyId))
      : Promise.resolve([]),
    hasUnaddressedConfirmation
      ? loadNewestSettledConfirmationAt(
          readDb,
          companyId,
          interactionRows.filter((row) => row.kind === "request_confirmation").map((row) => row.issueId),
        )
      : Promise.resolve(new Map<string, Date>()),
    includeAllSources && reviewIssueIds.length > 0
      ? readDb
          .select({ issueId: issueApprovals.issueId, approvalId: approvals.id })
          .from(issueApprovals)
          .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
          .where(and(
            eq(issueApprovals.companyId, companyId),
            eq(approvals.companyId, companyId),
            inArray(issueApprovals.issueId, reviewIssueIds),
            eq(approvals.status, "pending"),
          ))
          .orderBy(asc(approvals.createdAt), asc(approvals.id))
      : Promise.resolve([] as Array<{ issueId: string; approvalId: string }>),
    holdRunIds.length > 0
      ? providerHoldRuns(readDb, companyId, holdRunIds)
      : Promise.resolve(new Map<string, Awaited<ReturnType<typeof providerHoldRuns>> extends Map<string, infer V> ? V : never>()),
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
  let newestSettledConfirmationAt = initialSettledConfirmations;
  if (!hasUnaddressedConfirmation && hasAgentAddressedConfirmation) {
    const survivingConfirmationIssueIds = boardInteractionRows
      .filter((row) => row.kind === "request_confirmation")
      .map((row) => row.issueId);
    if (survivingConfirmationIssueIds.length > 0) {
      newestSettledConfirmationAt = await loadNewestSettledConfirmationAt(
        readDb,
        companyId,
        survivingConfirmationIssueIds,
      );
    }
  }
  const visibleInteractionRows = collapsePendingConfirmationsToNewest(
    boardInteractionRows,
    newestSettledConfirmationAt,
  ).filter((row) => row.active);

  // Keep the oldest pending approval per task so each review joins the same
  // approval card deterministically on every read.
  const pendingApprovalByIssueId = new Map<string, string>();
  for (const row of pendingReviewApprovalRows) {
    if (!pendingApprovalByIssueId.has(row.issueId)) pendingApprovalByIssueId.set(row.issueId, row.approvalId);
  }

  // Ask `listReviewAttention` only about reviews not already covered by facts
  // we have in hand, evaluated through the shared review-path classifier.
  const monitorSafetyNowMs = Date.now() + REVIEW_MONITOR_PREFILTER_MARGIN_MS;
  const suspectReviewRows = filterSuspectReviews(companyId, reviewRows, {
    agents: companyAgentRows,
    pendingApprovalIssueIds: pendingApprovalByIssueId.keys(),
    pendingInteractionIssueIds,
    activeRecoveryIssueIds,
    monitorSafetyNowMs,
  });

  return {
    recoveryRows,
    reviewRows,
    reviewIssueIds,
    companyAgentMap,
    visibleInteractionRows,
    pendingApprovalByIssueId,
    holdRuns,
    suspectReviewRows,
  };
}

/**
 * Load all attention source lanes and hydrate referenced issues, attachments,
 * plan documents, and blocker metadata in bounded concurrent SQL waves.
 *
 * Every read runs through `options.readDb`, which enforces a shared per-statement
 * concurrency ceiling across both direct queries and nested service fanouts
 * (`issueService.listReviewAttention`, `listBlockerAttention`, etc.).
 */
export async function loadAttentionSourceLanes(options: AttentionSourceLaneOptions) {
  const { readDb, companyId, readCondition, summaryOnly, countsOnly, includeApprovals, includeAllSources } = options;

  const approvalsPromise = loadApprovalLane(options);
  const interactionsPromise = loadInteractionLane(options);
  const recoveryPromise = loadRecoveryLane(options);
  const reviewsPromise = loadReviewLane(options);
  const blockedLanePromise = loadBlockedLane(options);
  const decisionsLanePromise = loadDecisionLane(options);
  const joinsPromise = loadJoinLane(options);
  const failedLanePromise = loadFailedRunLane(options);
  const budgetIncidentsPromise = loadBudgetIncidentLane(options);
  const erroredAgentsPromise = loadErroredAgentLane(options);

  const reviewAndInteractionPrePromise = loadReviewAndInteractionPreLane(
    options,
    interactionsPromise,
    recoveryPromise,
    reviewsPromise,
  );

  // Start review liveness as soon as the review pre-lane completes, in parallel
  // with blocker graph traversal and consolidated issue hydration.
  const reviewAttentionLanePromise = reviewAndInteractionPrePromise.then(({ suspectReviewRows }) =>
    suspectReviewRows.length > 0
      ? issueService(readDb).listReviewAttention(companyId, suspectReviewRows)
      : new Map<string, { state: string }>(),
  );

  const hydrationLanePromise = Promise.all([
    reviewAndInteractionPrePromise,
    approvalsPromise,
    decisionsLanePromise,
    joinsPromise,
    blockedLanePromise,
    failedLanePromise,
    budgetIncidentsPromise,
    erroredAgentsPromise,
  ]).then(async ([
    pre,
    pendingApprovals,
    { openDecisions, bundleRows },
    pendingJoins,
    { blockedIssues, countedBlockerAttention },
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
          if (countsOnly && terminalIssueId === issue.id) return [];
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

    const reviewRowById = new Map<string, IssueSubjectRow>(pre.reviewRows.map((row) => [row.id, row]));
    const sharedExecutionIssueIds: Array<string | null | undefined> = [];
    if (includeApprovals) {
      for (const row of pendingApprovals) sharedExecutionIssueIds.push(row.linkedIssueId);
    }
    if (includeAllSources) {
      for (const decision of openDecisions) sharedExecutionIssueIds.push(decision.originIssueId);
      for (const recovery of pre.recoveryRows) {
        sharedExecutionIssueIds.push(recovery.sourceIssueId, recovery.recoveryIssueId);
      }
      if (!countsOnly) {
        for (const issue of blockedIssues) sharedExecutionIssueIds.push(issue.id);
      }
      for (const issueId of terminalBlockerIssueIds) sharedExecutionIssueIds.push(issueId);
      if (!summaryOnly) {
        for (const issueId of pre.reviewIssueIds) sharedExecutionIssueIds.push(issueId);
      }
      for (const issueId of survivingFailedIssueIds) sharedExecutionIssueIds.push(issueId);
    }
    const neededExecutionIssueIds = summaryOnly
      ? sharedExecutionIssueIds.filter((id): id is string => Boolean(id) && !reviewRowById.has(id!))
      : sharedExecutionIssueIds.filter((id): id is string => Boolean(id));
    const neededInteractionIssueIds = summaryOnly
      ? pre.visibleInteractionRows.map((row) => row.issueId).filter((id) => !reviewRowById.has(id))
      : pre.visibleInteractionRows.map((row) => row.issueId);
    const allNeededIssueIds = [...neededExecutionIssueIds, ...neededInteractionIssueIds];
    const hasInteractionIssueIds = neededInteractionIssueIds.length > 0;

    const planConfirmationIssueIds = summaryOnly
      ? []
      : pre.visibleInteractionRows
        .filter((row) => row.kind === "request_confirmation" && isPlanDocumentTarget(readRecord(row.payload)))
        .map((row) => row.issueId);
    const allImageIssueIds = summaryOnly
      ? []
      : [
          ...pre.visibleInteractionRows.map((row) => row.issueId),
          ...pre.recoveryRows.map((row) => row.sourceIssueId),
          ...blockedIssues.map((issue) => issue.id),
          ...terminalBlockerIssueIds,
          ...pre.reviewIssueIds,
          ...survivingFailedIssueIds,
        ];

    // One consolidated `issues` query covers both execution-only sources
    // (`conversationAgentId === null`) and persistent chat interactions
    // (`includeConversations = true`, whose branches are disjoint on
    // `conversation_agent_id`).
    const [fetchedIssues, allImageMap, interactionPlanDocumentMap, blockingIssues] = await Promise.all([
      allNeededIssueIds.length > 0
        ? issueSummaryMap(readDb, companyId, allNeededIssueIds, readCondition, hasInteractionIssueIds, !summaryOnly)
        : Promise.resolve(new Map<string, IssueSummaryRow>()),
      !summaryOnly && allImageIssueIds.length > 0
        ? issueImageMap(readDb, companyId, allImageIssueIds, readCondition)
        : Promise.resolve(new Map<string, AttentionDetailImage[]>()),
      planConfirmationIssueIds.length > 0
        ? planDocumentMap(readDb, companyId, planConfirmationIssueIds, readCondition)
        : Promise.resolve(new Map<string, PlanDocumentSummary>()),
      !summaryOnly && blockedIssues.length > 0
        ? blockingIssueMap(readDb, companyId, blockedIssues.map((issue) => issue.id), readCondition)
        : Promise.resolve(new Map<string, BlockingIssueSummary>()),
    ]);

    return {
      pre,
      pendingApprovals,
      openDecisions,
      bundleRows,
      pendingJoins,
      blockedIssues,
      blockerAttentionOf,
      scheduledByRun,
      survivingFailedRows,
      openBudgetIncidents,
      erroredAgents,
      reviewRowById,
      fetchedIssues,
      allImageMap,
      interactionPlanDocumentMap,
      blockingIssues,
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
}

export type AttentionSourceLanes = Awaited<ReturnType<typeof loadAttentionSourceLanes>>;

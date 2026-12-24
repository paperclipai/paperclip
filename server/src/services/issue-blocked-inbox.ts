import { and, desc, eq, gt, inArray, isNull, like, lt, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { unprocessable } from "../errors.js";
import { redactSensitiveText } from "../redaction.js";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  approvals,
  heartbeatRuns,
  issueApprovals,
  issueComments,
  issueDocuments,
  issueLabels,
  issueReadStates,
  issueRelations,
  issueThreadInteractions,
  issues,
  labels,
} from "@paperclipai/db";
import type {
  IssueBlockerAttention,
  IssueBlockedInboxAttention,
  IssueBlockedInboxIssueRef,
  IssueRelationIssueSummary,
  IssueReviewAttention,
  SuccessfulRunHandoffState,
} from "@paperclipai/shared";
import { effectiveLabelCatalogKey, isUuidLike } from "@paperclipai/shared";
import {
  BLOCKER_ATTENTION_MAX_NODES,
  activeRunMapForIssues,
  liveDescendantCountMapForIssues,
  readIssueBlockerAttentionBatch,
  type LiveDescendantCounts,
} from "./issue-blocker-attention.js";
import { createdFromIssueCondition } from "./issue-creation-origin.js";
import { issueDisplayStatusSql } from "./issue-display-status.js";
import {
  ISSUE_BATCH_CHUNK_CONCURRENCY,
  mapWithConcurrency,
  parseSqlTimestamp,
  readUserCommentStatsForIssues,
} from "./issue-comment-stats.js";
import {
  automaticReadRecoveryCleanupCondition,
  touchedByUserCondition,
} from "./issue-participation.js";
import { reviewCoverageInteractionCondition } from "./issue-question-context.js";
import {
  listIssueReviewAttentionMap,
  reviewAttentionNone,
} from "./issue-review-attention.js";
import {
  parseScopeFilter,
  surfaceScopeCondition,
  visibleIssueCondition,
} from "./issue-visibility.js";
import {
  createExternalReviewWaitReader,
  type ExternalReviewWaitReader,
} from "./native-runtime/external-review-wait.js";
import {
  classifyIssueGraphLiveness,
  type IssueLivenessFinding,
} from "./recovery/issue-graph-liveness.js";
import { parseIssueGraphLivenessIncidentKey } from "./recovery/origins.js";
import {
  externalConversationStateSql,
  nonIdleSlackIssueCondition,
} from "./slack-conversation-state.js";
import {
  activeWakeupRequestStatusCondition,
  hydrateSuccessfulRunHandoffLiveness,
} from "./successful-run-handoff-state.js";
import {
  ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
  chunkList,
  decodeDatabaseTextPreview,
  deriveIssueUserContext,
  escapeLikePattern,
  inboxVisibleForUserCondition,
  latestIssueActivityAt,
  lowTrustBoundaryIssueCondition,
  nonPluginOperationIssueCondition,
  originKindPrefixCondition,
  parseStatusFilter,
  participatedByAgentCondition,
  readStringFromRecord,
  shouldIncludePluginOperationIssues,
  unreadForUserCondition,
  withIssueLabels,
  type IssueActiveRunRow,
  type IssueFilters,
  type IssueLabelRow,
  type IssueLastActivityStat,
  type IssueListInputRow,
  type IssueReadStat,
  type IssueRow,
  type IssueUserCommentStats,
  type IssueWithLabels,
  type IssueWithLabelsAndRun,
} from "./issues.js";

export const ISSUE_LIST_DESCRIPTION_MAX_CHARS = 1200;
export const ISSUE_LIST_DESCRIPTION_MAX_BYTES = ISSUE_LIST_DESCRIPTION_MAX_CHARS * 4;

export const issueListSelect = {
  externalConversationState: externalConversationStateSql(),
  conversationAgentId: issues.conversationAgentId,
  conversationUserId: issues.conversationUserId,
  conversationState: issues.conversationState,
  conversationSessionGeneration: issues.conversationSessionGeneration,
  conversationBoundaryCommentId: issues.conversationBoundaryCommentId,
  id: issues.id,
  companyId: issues.companyId,
  projectId: issues.projectId,
  channelId: issues.channelId,
  projectWorkspaceId: issues.projectWorkspaceId,
  goalId: issues.goalId,
  parentId: issues.parentId,
  visibility: issues.visibility,
  privacyRootIssueId: issues.privacyRootIssueId,
  privacyParentIssueId: issues.privacyParentIssueId,
  title: issues.title,
  titleNeedsGeneration: issues.titleNeedsGeneration,
  description: sql<string | null>`
    CASE
      WHEN ${issues.description} IS NULL THEN NULL
      ELSE encode(
        substring(
          convert_to(${issues.description}, current_setting('server_encoding'))
          FROM 1 FOR ${ISSUE_LIST_DESCRIPTION_MAX_BYTES}
        ),
        'base64'
      )
    END
  `,
  descriptionTruncated: sql<boolean>`
    CASE
      WHEN ${issues.description} IS NULL THEN false
      ELSE length(${issues.description}) > ${ISSUE_LIST_DESCRIPTION_MAX_CHARS}
    END
  `,
  status: issues.status,
  scope: issues.scope,
  displayStatus: issueDisplayStatusSql(),
  statusVersion: issues.statusVersion,
  lastStatusDecisionId: issues.lastStatusDecisionId,
  workMode: issues.workMode,
  harnessKind: issues.harnessKind,
  priority: issues.priority,
  reviewPolicy: issues.reviewPolicy,
  assigneeAgentId: issues.assigneeAgentId,
  assigneeUserId: issues.assigneeUserId,
  checkoutRunId: issues.checkoutRunId,
  executionRunId: issues.executionRunId,
  executionAgentNameKey: issues.executionAgentNameKey,
  executionLockedAt: issues.executionLockedAt,
  createdByAgentId: issues.createdByAgentId,
  createdByUserId: issues.createdByUserId,
  createdByProfile: issues.createdByProfile,
  responsibleUserId: issues.responsibleUserId,
  kvLabels: issues.kvLabels,
  schemaBlocks: issues.schemaBlocks,
  resultSchemaRef: issues.resultSchemaRef,
  claimEpoch: issues.claimEpoch,
  claimHolderAgentId: issues.claimHolderAgentId,
  claimHolderUserId: issues.claimHolderUserId,
  claimHolderProfile: issues.claimHolderProfile,
  claimLeasedAt: issues.claimLeasedAt,
  claimLeaseExpiresAt: issues.claimLeaseExpiresAt,
  claimAttemptCount: issues.claimAttemptCount,
  issueNumber: issues.issueNumber,
  identifier: issues.identifier,
  originKind: issues.originKind,
  originId: issues.originId,
  originRunId: issues.originRunId,
  originIssueId: issues.originIssueId,
  originIdentityContextId: issues.originIdentityContextId,
  continuationIdentityContextId: issues.continuationIdentityContextId,
  originFingerprint: issues.originFingerprint,
  requestDepth: issues.requestDepth,
  billingCode: issues.billingCode,
  assigneeAdapterOverrides: issues.assigneeAdapterOverrides,
  executionPolicy: sql<null>`null`,
  executionState: sql<null>`null`,
  monitorNextCheckAt: issues.monitorNextCheckAt,
  monitorWakeRequestedAt: issues.monitorWakeRequestedAt,
  monitorLastTriggeredAt: issues.monitorLastTriggeredAt,
  monitorAttemptCount: issues.monitorAttemptCount,
  monitorNotes: issues.monitorNotes,
  monitorScheduledBy: issues.monitorScheduledBy,
  executionWorkspaceId: issues.executionWorkspaceId,
  executionWorkspacePreference: issues.executionWorkspacePreference,
  executionWorkspaceSettings: sql<null>`null`,
  workspaceSelection: sql<null>`null`,
  workspacePendingSelection: sql<null>`null`,
  workspaceBindingRevision: issues.workspaceBindingRevision,
  sourceTrust: issues.sourceTrust,
  unblockDescriptor: issues.unblockDescriptor,
  blockedTransitionAt: issues.blockedTransitionAt,
  blockedOwnerNotifiedAt: issues.blockedOwnerNotifiedAt,
  startedAt: issues.startedAt,
  completedAt: issues.completedAt,
  cancelledAt: issues.cancelledAt,
  hiddenAt: issues.hiddenAt,
  createdAt: issues.createdAt,
  updatedAt: issues.updatedAt,
};

function withActiveRuns(
  issueRows: IssueWithLabels[],
  runMap: Map<string, IssueActiveRunRow>,
): IssueWithLabelsAndRun[] {
  return issueRows.map((row) => ({
    ...row,
    activeRun: row.executionRunId
      ? (runMap.get(row.executionRunId) ?? null)
      : null,
  }));
}

export const nativeSearchTaskSelect = {
  id: issueListSelect.id,
  companyId: issueListSelect.companyId,
  identifier: issueListSelect.identifier,
  title: issueListSelect.title,
  titleNeedsGeneration: issueListSelect.titleNeedsGeneration,
  description: issueListSelect.description,
  status: issueListSelect.status,
  statusVersion: issueListSelect.statusVersion,
  priority: issueListSelect.priority,
  workMode: issueListSelect.workMode,
  assigneeAgentId: issueListSelect.assigneeAgentId,
  assigneeUserId: issueListSelect.assigneeUserId,
  executionRunId: issueListSelect.executionRunId,
  monitorNextCheckAt: issueListSelect.monitorNextCheckAt,
  monitorLastTriggeredAt: issueListSelect.monitorLastTriggeredAt,
  monitorAttemptCount: issueListSelect.monitorAttemptCount,
  monitorNotes: issueListSelect.monitorNotes,
  monitorScheduledBy: issueListSelect.monitorScheduledBy,
  executionPolicy: issueListSelect.executionPolicy,
  executionState: issueListSelect.executionState,
  parentId: issueListSelect.parentId,
  projectId: issueListSelect.projectId,
  goalId: issueListSelect.goalId,
  channelId: issueListSelect.channelId,
  kvLabels: issueListSelect.kvLabels,
  resultSchemaRef: issueListSelect.resultSchemaRef,
  schemaBlocks: issueListSelect.schemaBlocks,
};

export async function userCommentStatsForIssues(
  dbOrTx: any,
  companyId: string,
  userId: string,
  issueIds: string[],
  options?: { alreadyTouched?: boolean },
): Promise<IssueUserCommentStats[]> {
  return readUserCommentStatsForIssues(
    dbOrTx,
    companyId,
    userId,
    issueIds,
    ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
    (facts, unreadOptions) => unreadForUserCondition(companyId, userId, facts, unreadOptions),
    options,
  );
}

async function userReadStatsForIssues(
  dbOrTx: any,
  companyId: string,
  userId: string,
  issueIds: string[],
): Promise<IssueReadStat[]> {
  if (issueIds.length === 0) return [];
  const chunkResults = await mapWithConcurrency<string[], IssueReadStat[]>(
    chunkList(issueIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE),
    ISSUE_BATCH_CHUNK_CONCURRENCY,
    async (issueIdChunk) =>
      dbOrTx
        .select({
          issueId: issueReadStates.issueId,
          myLastReadAt: issueReadStates.lastReadAt,
        })
        .from(issueReadStates)
        .where(
          and(
            eq(issueReadStates.companyId, companyId),
            eq(issueReadStates.userId, userId),
            inArray(issueReadStates.issueId, issueIdChunk),
          ),
        ),
  );
  return chunkResults.flat();
}

export async function lastActivityStatsForIssues(
  dbOrTx: any,
  companyId: string,
  issueIds: string[],
): Promise<IssueLastActivityStat[]> {
  const uniqueIssueIds = [...new Set(issueIds)];
  if (uniqueIssueIds.length === 0) return [];
  const byIssueId = new Map<string, IssueLastActivityStat>();
  await mapWithConcurrency(
    chunkList(uniqueIssueIds, ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE),
    ISSUE_BATCH_CHUNK_CONCURRENCY,
    async (issueIdChunk) => {
      const result = await dbOrTx.execute(sql<{
        issueId: string;
        latestCommentAt: Date | string | null;
        latestLogAt: Date | string | null;
      }>`
        SELECT
          target.issue_id::text AS "issueId",
          lc.created_at AS "latestCommentAt",
          ll.created_at AS "latestLogAt"
        FROM unnest(${sql.param(issueIdChunk)}::uuid[]) AS target(issue_id)
        LEFT JOIN LATERAL (
          SELECT ${issueComments.createdAt} AS created_at
          FROM ${issueComments}
          WHERE ${issueComments.companyId} = ${companyId}
            AND ${issueComments.issueId} = target.issue_id
          ORDER BY ${issueComments.createdAt} DESC
          LIMIT 1
        ) lc ON TRUE
        LEFT JOIN LATERAL (
          SELECT ${activityLog.createdAt} AS created_at
          FROM ${activityLog}
          WHERE ${activityLog.companyId} = ${companyId}
            AND ${activityLog.entityType} = 'issue'
            AND ${activityLog.entityId} = target.issue_id::text
            AND NOT ${automaticReadRecoveryCleanupCondition()}
            AND ${activityLog.action} NOT IN ('issue.read_marked', 'issue.read_unmarked', 'issue.inbox_archived', 'issue.inbox_unarchived')
          ORDER BY ${activityLog.createdAt} DESC
          LIMIT 1
        ) ll ON TRUE
      `);
      const rows = (Array.isArray(result)
        ? result
        : Array.from(result as Iterable<unknown>)) as Array<{
        issueId: string;
        latestCommentAt: Date | string | null;
        latestLogAt: Date | string | null;
      }>;
      for (const row of rows) {
        const latestCommentAt = parseSqlTimestamp(row.latestCommentAt);
        const latestLogAt = parseSqlTimestamp(row.latestLogAt);
        if (latestCommentAt !== null || latestLogAt !== null) {
          byIssueId.set(row.issueId, {
            issueId: row.issueId,
            latestCommentAt,
            latestLogAt,
          });
        }
      }
    },
  );
  return [...byIssueId.values()];
}

export async function blockedByMapForIssues(
  dbOrTx: any,
  companyId: string,
  issueIds: string[],
): Promise<Map<string, IssueRelationIssueSummary[]>> {
  const map = new Map<string, IssueRelationIssueSummary[]>();
  const uniqueIssueIds = [...new Set(issueIds)];
  if (uniqueIssueIds.length === 0) return map;

  for (const issueId of uniqueIssueIds) {
    map.set(issueId, []);
  }

  for (const issueIdChunk of chunkList(
    uniqueIssueIds,
    ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
  )) {
    const rows = await dbOrTx
      .select({
        currentIssueId: issueRelations.relatedIssueId,
        relatedId: issues.id,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
        displayStatus: issueDisplayStatusSql(),
        priority: issues.priority,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
      })
      .from(issueRelations)
      .innerJoin(issues, eq(issueRelations.issueId, issues.id))
      .where(
        and(
          eq(issueRelations.companyId, companyId),
          eq(issueRelations.type, "blocks"),
          inArray(issueRelations.relatedIssueId, issueIdChunk),
        ),
      );

    for (const row of rows) {
      const blockedBy = map.get(row.currentIssueId);
      if (!blockedBy) continue;
      blockedBy.push({
        id: row.relatedId,
        identifier: row.identifier,
        title: row.title,
        status: row.status as IssueRelationIssueSummary["status"],
        displayStatus: row.displayStatus,
        priority: row.priority as IssueRelationIssueSummary["priority"],
        assigneeAgentId: row.assigneeAgentId,
        assigneeUserId: row.assigneeUserId,
      });
    }
  }

  for (const blockedBy of map.values()) {
    blockedBy.sort((a, b) => a.title.localeCompare(b.title));
  }

  return map;
}

const BLOCKED_INBOX_TERMINAL_STATUSES = ["done", "cancelled"] as const;
const BLOCKED_INBOX_ACTIVE_RUN_STATUSES = ["queued", "running"] as const;
const BLOCKED_INBOX_PENDING_INTERACTION_STATUSES = ["pending"] as const;
const BLOCKED_INBOX_PENDING_APPROVAL_STATUSES = [
  "pending",
  "revision_requested",
] as const;
const BLOCKED_INBOX_RECOVERY_ORIGIN_KINDS = [
  "harness_liveness_escalation",
  "stranded_issue_recovery",
] as const;
const BLOCKED_INBOX_SUCCESSFUL_RUN_HANDOFF_ACTIONS = [
  "issue.successful_run_handoff_required",
  "issue.successful_run_handoff_resolved",
  "issue.successful_run_handoff_escalated",
] as const;

export type BlockedInboxIssueRow = IssueListInputRow & {
  labels?: IssueLabelRow[];
  labelIds?: string[];
};
export type BlockedInboxInteractionRow = {
  id: string;
  issueId: string;
  kind: string;
  createdAt: Date;
};
export type BlockedInboxApprovalRow = {
  approvalId: string;
  issueId: string;
  createdAt: Date;
};

function issueRef(
  row:
    | Pick<
        IssueRow,
        | "id"
        | "identifier"
        | "title"
        | "status"
        | "priority"
        | "assigneeAgentId"
        | "assigneeUserId"
      >
    | null
    | undefined,
): IssueBlockedInboxIssueRef | null {
  if (!row) return null;
  return {
    id: row.id,
    identifier: row.identifier,
    title: row.title,
    status: row.status as IssueBlockedInboxIssueRef["status"],
    priority: row.priority as IssueBlockedInboxIssueRef["priority"],
    assigneeAgentId: row.assigneeAgentId,
    assigneeUserId: row.assigneeUserId,
  };
}

export function hasPlanDocumentCondition(
  companyId: string,
  hasPlanDocument: boolean,
): SQL {
  const existsPlanDocument = sql<boolean>`
    EXISTS (
      SELECT 1
      FROM ${issueDocuments}
      WHERE ${issueDocuments.companyId} = ${companyId}
        AND ${issueDocuments.issueId} = ${issues.id}
        AND ${issueDocuments.key} = 'plan'
    )
  `;
  return hasPlanDocument
    ? existsPlanDocument
    : sql<boolean>`NOT ${existsPlanDocument}`;
}

function isoDate(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function attentionBase(input: {
  state: IssueBlockedInboxAttention["state"];
  reason: IssueBlockedInboxAttention["reason"];
  severity: IssueBlockedInboxAttention["severity"];
  stoppedSinceAt: Date | string | null | undefined;
  owner: IssueBlockedInboxAttention["owner"];
  action: IssueBlockedInboxAttention["action"];
  sourceIssue: IssueBlockedInboxIssueRef | null;
  leafIssue?: IssueBlockedInboxIssueRef | null;
  recoveryIssue?: IssueBlockedInboxIssueRef | null;
  approvalId?: string | null;
  interactionId?: string | null;
  sampleIssueIdentifier?: string | null;
  externalDetailsRedacted?: boolean;
}): IssueBlockedInboxAttention {
  return {
    kind: "blocked",
    state: input.state,
    reason: input.reason,
    severity: input.severity,
    stoppedSinceAt: isoDate(input.stoppedSinceAt),
    owner: input.owner,
    action: input.action,
    sourceIssue: input.sourceIssue,
    leafIssue: input.leafIssue ?? null,
    recoveryIssue: input.recoveryIssue ?? null,
    approvalId: input.approvalId ?? null,
    interactionId: input.interactionId ?? null,
    sampleIssueIdentifier:
      input.sampleIssueIdentifier ??
      input.leafIssue?.identifier ??
      input.recoveryIssue?.identifier ??
      input.sourceIssue?.identifier ??
      null,
    redaction: {
      externalDetailsRedacted: input.externalDetailsRedacted ?? false,
      secretFieldsOmitted: true,
    },
  };
}

function readSuccessfulRunHandoffFromActivity(row: {
  action: string;
  agentId: string | null;
  runId: string | null;
  details: Record<string, unknown> | null;
  createdAt: Date;
}): SuccessfulRunHandoffState | null {
  const details = row.details ?? {};
  const state =
    row.action === "issue.successful_run_handoff_required"
      ? "required"
      : row.action === "issue.successful_run_handoff_resolved"
        ? "resolved"
        : row.action === "issue.successful_run_handoff_escalated"
          ? "escalated"
          : null;
  if (!state) return null;

  const detectedProgressSummary =
    readStringFromRecord(details, "detectedProgressSummary") ??
    readStringFromRecord(details, "detected_progress_summary") ??
    null;

  return {
    state,
    required: state === "required",
    hasLiveContinuation: false,
    sourceRunId:
      readStringFromRecord(details, "sourceRunId") ??
      readStringFromRecord(details, "source_run_id") ??
      readStringFromRecord(details, "resumeFromRunId") ??
      row.runId ??
      null,
    correctiveRunId:
      readStringFromRecord(details, "correctiveRunId") ??
      readStringFromRecord(details, "corrective_run_id") ??
      (state !== "required" ? row.runId : null),
    assigneeAgentId:
      readStringFromRecord(details, "assigneeAgentId") ??
      readStringFromRecord(details, "agentId") ??
      row.agentId ??
      null,
    detectedProgressSummary: detectedProgressSummary
      ? redactSensitiveText(detectedProgressSummary)
      : null,
    createdAt: row.createdAt,
  };
}

async function listSuccessfulRunHandoffMapForIssues(
  dbOrTx: any,
  companyId: string,
  issueIds: string[],
  options?: { hydrateLiveness?: boolean },
): Promise<Map<string, SuccessfulRunHandoffState>> {
  const uniqueIssueIds = [...new Set(issueIds)];
  const states = new Map<string, SuccessfulRunHandoffState>();
  if (uniqueIssueIds.length === 0) return states;

  for (const issueIdChunk of chunkList(
    uniqueIssueIds,
    ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
  )) {
    const rows = await dbOrTx
      .select({
        entityId: activityLog.entityId,
        action: activityLog.action,
        agentId: activityLog.agentId,
        runId: activityLog.runId,
        details: activityLog.details,
        createdAt: activityLog.createdAt,
      })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityType, "issue"),
          inArray(activityLog.entityId, issueIdChunk),
          inArray(activityLog.action, [
            ...BLOCKED_INBOX_SUCCESSFUL_RUN_HANDOFF_ACTIONS,
          ]),
        ),
      )
      .orderBy(
        activityLog.entityId,
        desc(activityLog.createdAt),
        desc(activityLog.id),
      );

    for (const row of rows as Array<{
      entityId: string;
      action: string;
      agentId: string | null;
      runId: string | null;
      details: Record<string, unknown> | null;
      createdAt: Date;
    }>) {
      if (states.has(row.entityId)) continue;
      const state = readSuccessfulRunHandoffFromActivity(row);
      if (state) states.set(row.entityId, state);
    }
  }

  return options?.hydrateLiveness === false
    ? states
    : hydrateSuccessfulRunHandoffLiveness(dbOrTx, companyId, states);
}

function externalWaitFromDescription(
  description: string | null,
): { owner: string; action: string } | null {
  if (!description) return null;
  const owner = description
    .match(/^\s*external owner\s*:\s*(.+)$/im)?.[1]
    ?.trim();
  const action = description
    .match(/^\s*external action\s*:\s*(.+)$/im)?.[1]
    ?.trim();
  if (!owner || !action) return null;
  return {
    owner: owner.slice(0, 120),
    action: action.slice(0, 240),
  };
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactExternalWaitDescription(
  description: string | null | undefined,
  external: { owner: string; action: string } | null,
) {
  if (!description) return null;
  let redacted = description
    .split(/\r?\n/)
    .filter((line) => !/^\s*external\s+(?:owner|action)\s*:/i.test(line))
    .join("\n");

  for (const value of [external?.owner, external?.action]) {
    if (!value) continue;
    redacted = redacted.replace(
      new RegExp(escapeRegExp(value), "gi"),
      "[redacted external wait detail]",
    );
  }

  redacted = redacted.replace(/\n{3,}/g, "\n\n").trim();
  return redacted.length > 0 ? redacted : null;
}

function blockedInboxResponseDescription(
  attention: IssueBlockedInboxAttention,
  row: BlockedInboxIssueRow,
) {
  if (!attention.redaction.externalDetailsRedacted) return row.description;
  return redactExternalWaitDescription(
    row.description,
    externalWaitFromDescription(row.description),
  );
}

function blockedInboxSearchText(
  attention: IssueBlockedInboxAttention,
  row: BlockedInboxIssueRow,
) {
  return [
    row.identifier,
    row.title,
    blockedInboxResponseDescription(attention, row),
    attention.sourceIssue?.identifier,
    attention.sourceIssue?.title,
    attention.leafIssue?.identifier,
    attention.leafIssue?.title,
    attention.recoveryIssue?.identifier,
    attention.recoveryIssue?.title,
    attention.action.label,
    attention.action.detail,
  ]
    .filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    )
    .join(" ")
    .toLowerCase();
}

function blockedInboxSeverityRank(
  severity: IssueBlockedInboxAttention["severity"],
) {
  switch (severity) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    case "low":
      return 3;
  }
}

function issuePriorityRank(priority: string) {
  switch (priority) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    case "low":
      return 3;
    default:
      return 4;
  }
}

function compareBlockedInboxRows(
  left: BlockedInboxIssueRow & {
    blockedInboxAttention: IssueBlockedInboxAttention;
    lastActivityAt?: Date | null;
  },
  right: BlockedInboxIssueRow & {
    blockedInboxAttention: IssueBlockedInboxAttention;
    lastActivityAt?: Date | null;
  },
) {
  const leftAttention = left.blockedInboxAttention;
  const rightAttention = right.blockedInboxAttention;
  const severity =
    blockedInboxSeverityRank(leftAttention.severity) -
    blockedInboxSeverityRank(rightAttention.severity);
  if (severity !== 0) return severity;

  const leftStopped = leftAttention.stoppedSinceAt
    ? new Date(leftAttention.stoppedSinceAt).getTime()
    : Number.POSITIVE_INFINITY;
  const rightStopped = rightAttention.stoppedSinceAt
    ? new Date(rightAttention.stoppedSinceAt).getTime()
    : Number.POSITIVE_INFINITY;
  if (leftStopped !== rightStopped) return leftStopped - rightStopped;

  const priority =
    issuePriorityRank(left.priority) - issuePriorityRank(right.priority);
  if (priority !== 0) return priority;

  const leftActivity = left.lastActivityAt
    ? new Date(left.lastActivityAt).getTime()
    : new Date(left.updatedAt).getTime();
  const rightActivity = right.lastActivityAt
    ? new Date(right.lastActivityAt).getTime()
    : new Date(right.updatedAt).getTime();
  if (leftActivity !== rightActivity) return rightActivity - leftActivity;

  return right.id.localeCompare(left.id);
}

/**
 * The in-review issues whose external response waits can change a finding
 * for the given rows. The caller reads only the rows' findings, and the
 * liveness classifier reads a wait only for a row, or for a blocker that it
 * reaches from a row through blocker relations. This returns every in-review
 * issue in that blocker closure, which includes all of those issues.
 */
export function blockedInboxReviewWaitIssueIds(
  rowIssueIds: readonly string[],
  graphIssues: ReadonlyArray<{ id: string; status: string }>,
  graphRelations: ReadonlyArray<{ blockerIssueId: string; blockedIssueId: string }>,
): string[] {
  const statusById = new Map(graphIssues.map((issue) => [issue.id, issue.status]));
  const blockersByBlockedId = new Map<string, string[]>();
  for (const relation of graphRelations) {
    const blockers = blockersByBlockedId.get(relation.blockedIssueId) ?? [];
    blockers.push(relation.blockerIssueId);
    blockersByBlockedId.set(relation.blockedIssueId, blockers);
  }
  const reached = new Set<string>();
  const pending = [...rowIssueIds];
  while (pending.length > 0) {
    const issueId = pending.pop()!;
    if (reached.has(issueId)) continue;
    reached.add(issueId);
    for (const blockerId of blockersByBlockedId.get(issueId) ?? []) {
      if (!reached.has(blockerId)) pending.push(blockerId);
    }
  }
  return [...reached].filter((issueId) => statusById.get(issueId) === "in_review");
}

const blockedInboxGraphIssueSelection = {
  id: issues.id,
  companyId: issues.companyId,
  identifier: issues.identifier,
  title: issues.title,
  status: issues.status,
  priority: issues.priority,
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
  executionPolicy: issues.executionPolicy,
  executionState: issues.executionState,
  monitorNextCheckAt: issues.monitorNextCheckAt,
  monitorAttemptCount: issues.monitorAttemptCount,
  originKind: issues.originKind,
  originId: issues.originId,
  updatedAt: issues.updatedAt,
} as const;

export type BlockedInboxGraphIssueRow = Pick<
  IssueRow,
  keyof typeof blockedInboxGraphIssueSelection
>;

export const BLOCKED_INBOX_BLOCKER_ATTENTION_BATCH_SIZE = Math.max(
  1,
  Math.floor(BLOCKER_ATTENTION_MAX_NODES / 4),
);

export async function resolveBlockedInboxBlockerAttention<TRow extends { id: string }>(
  remainingBlockedRows: readonly TRow[],
  readBatch: (
    rows: TRow[],
  ) => Promise<{
    attention: Map<string, IssueBlockerAttention>;
    deferredRootIds: Set<string>;
  }>,
): Promise<Map<string, IssueBlockerAttention>> {
  if (remainingBlockedRows.length === 0) return new Map();
  const blockerAttention = new Map<string, IssueBlockerAttention>();
  for (const chunk of chunkList(
    [...remainingBlockedRows],
    BLOCKED_INBOX_BLOCKER_ATTENTION_BATCH_SIZE,
  )) {
    const batch = await readBatch(chunk);
    for (const [issueId, state] of batch.attention) {
      if (!batch.deferredRootIds.has(issueId)) {
        blockerAttention.set(issueId, state);
      }
    }
    if (batch.deferredRootIds.size > 0) {
      for (const row of chunk) {
        if (!batch.deferredRootIds.has(row.id)) continue;
        const single = await readBatch([row]);
        const singleState = single.attention.get(row.id);
        if (singleState) blockerAttention.set(row.id, singleState);
      }
    }
  }
  return blockerAttention;
}

export async function listIssueBlockedInboxAttentionMap(
  dbOrTx: any,
  companyId: string,
  issueRows: BlockedInboxIssueRow[],
  readExternalReviewWaits: ExternalReviewWaitReader = createExternalReviewWaitReader(dbOrTx, companyId),
): Promise<Map<string, IssueBlockedInboxAttention>> {
  const rowIssueIds = [...new Set(issueRows.map((row) => row.id))];
  const result = new Map<string, IssueBlockedInboxAttention>();
  if (rowIssueIds.length === 0) return result;

  const [graphIssueRows, graphRelationRows, companyAgentRows] =
    await Promise.all([
      dbOrTx
        .select(blockedInboxGraphIssueSelection)
        .from(issues)
        .where(
          and(
            eq(issues.companyId, companyId),
            visibleIssueCondition(),
            ne(issues.status, "done"),
          ),
        ),
      dbOrTx
        .select({
          companyId: issueRelations.companyId,
          blockerIssueId: issueRelations.issueId,
          blockedIssueId: issueRelations.relatedIssueId,
        })
        .from(issueRelations)
        .where(
          and(
            eq(issueRelations.companyId, companyId),
            eq(issueRelations.type, "blocks"),
          ),
        ),
      dbOrTx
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
        .where(eq(agents.companyId, companyId)),
    ]);

  const graphIssues: BlockedInboxGraphIssueRow[] = graphIssueRows;
  const graphRelations = graphRelationRows as Array<{
    companyId: string;
    blockerIssueId: string;
    blockedIssueId: string;
  }>;
  const companyAgents = companyAgentRows as Array<{
    id: string;
    companyId: string;
    name: string;
    role: string;
    title: string | null;
    status: string;
    reportsTo: string | null;
  }>;
  const graphIssueIds = graphIssues.map((issue) => issue.id);
  const issuesById = new Map<string, BlockedInboxGraphIssueRow>(
    graphIssues.map((issue) => [issue.id, issue]),
  );

  const [
    activeRunRows,
    wakeRows,
    scheduledRetryRows,
    interactionRows,
    approvalRows,
    handoffMap,
  ] = await Promise.all([
    graphIssueIds.length === 0
      ? Promise.resolve([])
      : dbOrTx
          .select({
            companyId: heartbeatRuns.companyId,
            issueId: sql<string | null>`coalesce(
              ${heartbeatRuns.contextSnapshot} ->> 'issueId',
              ${heartbeatRuns.contextSnapshot} ->> 'taskId'
            )`,
            agentId: heartbeatRuns.agentId,
            status: heartbeatRuns.status,
          })
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.companyId, companyId),
              inArray(heartbeatRuns.status, [
                ...BLOCKED_INBOX_ACTIVE_RUN_STATUSES,
              ]),
              or(
                inArray(sql<string>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`, graphIssueIds),
                and(
                  sql`(${heartbeatRuns.contextSnapshot} ->> 'issueId') is null`,
                  inArray(sql<string>`${heartbeatRuns.contextSnapshot} ->> 'taskId'`, graphIssueIds),
                ),
              ),
            ),
          ),
    graphIssueIds.length === 0
      ? Promise.resolve([])
      : dbOrTx
          .select({
            companyId: agentWakeupRequests.companyId,
            issueId: sql<string | null>`coalesce(
              ${agentWakeupRequests.payload} ->> 'issueId',
              ${agentWakeupRequests.payload} ->> 'taskId',
              ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId',
              ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId'
            )`,
            agentId: agentWakeupRequests.agentId,
            status: agentWakeupRequests.status,
          })
          .from(agentWakeupRequests)
          .where(
            and(
              eq(agentWakeupRequests.companyId, companyId),
              activeWakeupRequestStatusCondition(),
              or(
                inArray(sql<string>`${agentWakeupRequests.payload} ->> 'issueId'`, graphIssueIds),
                and(
                  sql`(${agentWakeupRequests.payload} ->> 'issueId') is null`,
                  inArray(
                    sql<string>`coalesce(
                      ${agentWakeupRequests.payload} ->> 'taskId',
                      ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId',
                      ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId'
                    )`,
                    graphIssueIds,
                  ),
                ),
              ),
            ),
          ),
    graphIssueIds.length === 0
      ? Promise.resolve([])
      : dbOrTx
          .select({
            companyId: heartbeatRuns.companyId,
            issueId: sql<string | null>`coalesce(
              ${heartbeatRuns.contextSnapshot} ->> 'issueId',
              ${heartbeatRuns.contextSnapshot} ->> 'taskId'
            )`,
            agentId: heartbeatRuns.agentId,
            status: heartbeatRuns.status,
          })
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.companyId, companyId),
              eq(heartbeatRuns.status, "scheduled_retry"),
              or(
                inArray(sql<string>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`, graphIssueIds),
                and(
                  sql`(${heartbeatRuns.contextSnapshot} ->> 'issueId') is null`,
                  inArray(sql<string>`${heartbeatRuns.contextSnapshot} ->> 'taskId'`, graphIssueIds),
                ),
              ),
            ),
          ),
    graphIssueIds.length === 0
      ? Promise.resolve([])
      : dbOrTx
          .select({
            id: issueThreadInteractions.id,
            issueId: issueThreadInteractions.issueId,
            kind: issueThreadInteractions.kind,
            createdAt: issueThreadInteractions.createdAt,
          })
          .from(issueThreadInteractions)
          .where(
            and(
              eq(issueThreadInteractions.companyId, companyId),
              inArray(issueThreadInteractions.status, [
                ...BLOCKED_INBOX_PENDING_INTERACTION_STATUSES,
              ]),
              inArray(issueThreadInteractions.issueId, graphIssueIds),
              reviewCoverageInteractionCondition(),
            ),
          ),
    graphIssueIds.length === 0
      ? Promise.resolve([])
      : dbOrTx
          .select({
            approvalId: approvals.id,
            issueId: issueApprovals.issueId,
            createdAt: approvals.createdAt,
          })
          .from(issueApprovals)
          .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
          .where(
            and(
              eq(issueApprovals.companyId, companyId),
              eq(approvals.companyId, companyId),
              inArray(approvals.status, [
                ...BLOCKED_INBOX_PENDING_APPROVAL_STATUSES,
              ]),
              inArray(issueApprovals.issueId, graphIssueIds),
            ),
          ),
    listSuccessfulRunHandoffMapForIssues(dbOrTx, companyId, rowIssueIds, {
      hydrateLiveness: false,
    }),
  ]);

  const pendingInteractions = (
    interactionRows as BlockedInboxInteractionRow[]
  ).map((row) => ({
    companyId,
    issueId: row.issueId,
    status: "pending",
  }));
  const pendingApprovals = (approvalRows as BlockedInboxApprovalRow[]).map(
    (row) => ({
      companyId,
      issueId: row.issueId,
      status: "pending",
    }),
  );

  const openRecoveryIssues = graphIssues
    .filter((issue) =>
      BLOCKED_INBOX_RECOVERY_ORIGIN_KINDS.includes(
        issue.originKind as (typeof BLOCKED_INBOX_RECOVERY_ORIGIN_KINDS)[number],
      ),
    )
    .filter(
      (issue) =>
        !BLOCKED_INBOX_TERMINAL_STATUSES.includes(
          issue.status as (typeof BLOCKED_INBOX_TERMINAL_STATUSES)[number],
        ),
    )
    .flatMap((issue) => {
      const entries = [{ companyId, issueId: issue.id, status: issue.status }];
      if (issue.originKind === "harness_liveness_escalation") {
        const parsed = parseIssueGraphLivenessIncidentKey(issue.originId);
        if (parsed?.companyId === companyId) {
          entries.push({
            companyId,
            issueId: parsed.issueId,
            status: issue.status,
          });
          entries.push({
            companyId,
            issueId: parsed.leafIssueId,
            status: issue.status,
          });
        }
      } else if (
        issue.originKind === "stranded_issue_recovery" &&
        issue.originId
      ) {
        entries.push({
          companyId,
          issueId: issue.originId,
          status: issue.status,
        });
      }
      return entries;
    });

  const findings = classifyIssueGraphLiveness({
    externalResponseWaits: await readExternalReviewWaits(
      blockedInboxReviewWaitIssueIds(rowIssueIds, graphIssues, graphRelations),
    ),
    issues: graphIssues.map((issue) => ({
      id: issue.id,
      companyId: issue.companyId,
      identifier: issue.identifier,
      title: issue.title,
      status: issue.status,
      projectId: issue.projectId,
      goalId: issue.goalId,
      parentId: issue.parentId,
      assigneeAgentId: issue.assigneeAgentId,
      assigneeUserId: issue.assigneeUserId,
      createdByAgentId: issue.createdByAgentId,
      createdByUserId: issue.createdByUserId,
      conversationAgentId: issue.conversationAgentId,
      conversationUserId: issue.conversationUserId,
      conversationState: issue.conversationState,
      executionPolicy: issue.executionPolicy,
      executionState: issue.executionState,
      monitorNextCheckAt: issue.monitorNextCheckAt,
      monitorAttemptCount: issue.monitorAttemptCount,
    })),
    relations: graphRelations,
    agents: companyAgents,
    activeRuns: (
      activeRunRows as Array<{
        companyId: string;
        issueId: string | null;
        agentId: string | null;
        status: string;
      }>
    ).flatMap((row) =>
      row.issueId
        ? [
            {
              companyId: row.companyId,
              issueId: row.issueId,
              agentId: row.agentId,
              status: row.status,
            },
          ]
        : [],
    ),
    queuedWakeRequests: [
      ...(wakeRows as Array<{
        companyId: string;
        issueId: string | null;
        agentId: string | null;
        status: string;
      }>),
      ...(scheduledRetryRows as Array<{
        companyId: string;
        issueId: string | null;
        agentId: string | null;
        status: string;
      }>),
    ].flatMap((row) =>
      row.issueId
        ? [
            {
              companyId: row.companyId,
              issueId: row.issueId,
              agentId: row.agentId,
              status: row.status,
            },
          ]
        : [],
    ),
    pendingInteractions,
    pendingApprovals,
    openRecoveryIssues,
    now: new Date(),
  });
  const findingByIssueId = new Map<string, IssueLivenessFinding>();
  for (const finding of findings) {
    if (!findingByIssueId.has(finding.issueId))
      findingByIssueId.set(finding.issueId, finding);
  }

  const interactionByIssueId = new Map<string, BlockedInboxInteractionRow>();
  for (const row of interactionRows as BlockedInboxInteractionRow[]) {
    if (!interactionByIssueId.has(row.issueId))
      interactionByIssueId.set(row.issueId, row);
  }
  const approvalByIssueId = new Map<string, BlockedInboxApprovalRow>();
  for (const row of approvalRows as BlockedInboxApprovalRow[]) {
    if (!approvalByIssueId.has(row.issueId))
      approvalByIssueId.set(row.issueId, row);
  }
  const liveHandoffRunIssueIds = new Set(
    [
      ...(activeRunRows as Array<{ issueId: string | null }>),
      ...(scheduledRetryRows as Array<{ issueId: string | null }>),
    ].flatMap((row) => (row.issueId ? [row.issueId] : [])),
  );
  const liveHandoffWakeIssueIds = new Set(
    (wakeRows as Array<{ issueId: string | null }>).flatMap((row) =>
      row.issueId ? [row.issueId] : [],
    ),
  );

  const remainingBlockedRows: BlockedInboxIssueRow[] = [];

  for (const row of issueRows) {
    if (
      row.companyId !== companyId ||
      BLOCKED_INBOX_TERMINAL_STATUSES.includes(
        row.status as (typeof BLOCKED_INBOX_TERMINAL_STATUSES)[number],
      ) ||
      row.hiddenAt
    ) {
      continue;
    }
    const source = issueRef(row);
    const handoff = handoffMap.get(row.id);
    const hasLiveHandoffContinuation = Boolean(
      (handoff?.state === "required" || handoff?.state === "escalated") &&
      (liveHandoffRunIssueIds.has(row.id) ||
        liveHandoffWakeIssueIds.has(row.id)),
    );
    if (
      handoff &&
      !hasLiveHandoffContinuation &&
      (handoff.required || handoff.state === "escalated")
    ) {
      result.set(
        row.id,
        attentionBase({
          state: "missing_disposition",
          reason: "missing_successful_run_disposition",
          severity: "high",
          stoppedSinceAt: handoff.createdAt ?? row.updatedAt,
          owner: {
            type: row.assigneeAgentId
              ? "agent"
              : row.assigneeUserId
                ? "user"
                : "unknown",
            agentId: row.assigneeAgentId,
            userId: row.assigneeUserId,
            label: null,
          },
          action: {
            label: "Choose disposition",
            detail:
              "Choose exactly one final disposition: done, cancelled, review/input, blocked with owner, delegated follow-up, or queued continuation.",
          },
          sourceIssue: source,
        }),
      );
      continue;
    }

    if (
      BLOCKED_INBOX_RECOVERY_ORIGIN_KINDS.includes(
        row.originKind as (typeof BLOCKED_INBOX_RECOVERY_ORIGIN_KINDS)[number],
      )
    ) {
      let sourceIssue: IssueBlockedInboxIssueRef | null = null;
      let leafIssue: IssueBlockedInboxIssueRef | null = null;
      if (row.originKind === "harness_liveness_escalation") {
        const parsed = parseIssueGraphLivenessIncidentKey(row.originId);
        if (parsed?.companyId === companyId) {
          sourceIssue = issueRef(issuesById.get(parsed.issueId));
          leafIssue = issueRef(issuesById.get(parsed.leafIssueId));
        }
      } else if (row.originKind === "stranded_issue_recovery" && row.originId) {
        sourceIssue = issueRef(issuesById.get(row.originId));
      }
      result.set(
        row.id,
        attentionBase({
          state: "recovery_open",
          reason: "open_recovery_issue",
          severity: "high",
          stoppedSinceAt: row.createdAt,
          owner: {
            type: row.assigneeAgentId
              ? "agent"
              : row.assigneeUserId
                ? "user"
                : "unknown",
            agentId: row.assigneeAgentId,
            userId: row.assigneeUserId,
            label: null,
          },
          action: {
            label: "Resolve recovery",
            detail:
              "Restore a live path for the source work or record why this recovery issue is a false positive.",
          },
          sourceIssue: sourceIssue ?? source,
          leafIssue,
          recoveryIssue: source,
        }),
      );
      continue;
    }

    const interaction = interactionByIssueId.get(row.id);
    if (interaction) {
      const isUserQuestion =
        interaction.kind === "ask_user_questions" &&
        Boolean(row.assigneeUserId);
      result.set(
        row.id,
        attentionBase({
          state: "awaiting_decision",
          reason: isUserQuestion
            ? "pending_user_decision"
            : "pending_board_decision",
          severity: "medium",
          stoppedSinceAt: interaction.createdAt,
          owner: isUserQuestion
            ? {
                type: "user",
                agentId: null,
                userId: row.assigneeUserId,
                label: null,
              }
            : { type: "board", agentId: null, userId: null, label: "User input" },
          action: {
            label: isUserQuestion ? "Answer question" : "Answer confirmation",
            detail:
              "Respond to the pending issue-thread interaction so the assignee has a live next action.",
          },
          sourceIssue: source,
          interactionId: interaction.id,
        }),
      );
      continue;
    }

    const approval = approvalByIssueId.get(row.id);
    if (approval) {
      result.set(
        row.id,
        attentionBase({
          state: "awaiting_decision",
          reason: "pending_board_decision",
          severity: "medium",
          stoppedSinceAt: approval.createdAt,
          owner: { type: "board", agentId: null, userId: null, label: "User input" },
          action: {
            label: "Decide approval",
            detail:
              "Approve, reject, or request revision on the linked approval.",
          },
          sourceIssue: source,
          approvalId: approval.approvalId,
        }),
      );
      continue;
    }

    const finding = findingByIssueId.get(row.id);
    if (finding) {
      const leaf =
        finding.dependencyPath.length > 1
          ? issuesById.get(
              finding.dependencyPath[finding.dependencyPath.length - 1]!
                .issueId,
            )
          : issuesById.get(finding.recoveryIssueId);
      const ownerAgentId =
        finding.state === "blocked_by_unassigned_issue"
          ? null
          : (finding.recommendedOwnerAgentId ??
            row.assigneeAgentId ??
            leaf?.assigneeAgentId ??
            null);
      result.set(
        row.id,
        attentionBase({
          state: "needs_attention",
          reason: finding.state as IssueBlockedInboxAttention["reason"],
          severity:
            finding.state === "blocked_by_assigned_backlog_issue" ||
            finding.state === "in_review_without_action_path"
              ? "high"
              : finding.severity === "critical"
                ? "critical"
                : "high",
          stoppedSinceAt: leaf?.updatedAt ?? row.updatedAt,
          owner: {
            type: ownerAgentId
              ? "agent"
              : leaf?.assigneeUserId
                ? "user"
                : "unknown",
            agentId: ownerAgentId,
            userId: leaf?.assigneeUserId ?? null,
            label: null,
          },
          action: {
            label: (() => {
              switch (finding.state) {
                case "blocked_by_unassigned_issue":
                  return "Assign blocker";
                case "blocked_by_assigned_backlog_issue":
                  return "Resume parked blocker";
                case "blocked_by_uninvokable_assignee":
                  return "Assign active owner";
                case "blocked_by_cancelled_issue":
                  return "Replace blocker";
                case "invalid_review_participant":
                  return "Repair review participant";
                case "in_review_without_action_path":
                  return "Choose review path";
              }
            })(),
            detail: finding.recommendedAction,
          },
          sourceIssue: source,
          leafIssue: issueRef(leaf),
          recoveryIssue: issueRef(issuesById.get(finding.recoveryIssueId)),
          sampleIssueIdentifier: leaf?.identifier ?? finding.identifier,
        }),
      );
      continue;
    }

    const hasMonitor = Boolean(
      row.monitorNextCheckAt && row.monitorNextCheckAt.getTime() > Date.now(),
    );
    const external =
      row.status === "blocked" && !hasMonitor
        ? externalWaitFromDescription(row.description)
        : null;
    if (external) {
      result.set(
        row.id,
        attentionBase({
          state: "external_wait",
          reason: "external_owner_action",
          severity: "medium",
          stoppedSinceAt: row.updatedAt,
          owner: { type: "external", agentId: null, userId: null, label: null },
          action: {
            label: "External owner action",
            detail: null,
          },
          sourceIssue: source,
          externalDetailsRedacted: true,
        }),
      );
      continue;
    }

    if (row.status === "blocked") {
      remainingBlockedRows.push(row);
    }
  }

  if (remainingBlockedRows.length > 0) {
    const blockerAttention = await resolveBlockedInboxBlockerAttention(
      remainingBlockedRows,
      (batchRows) => readIssueBlockerAttentionBatch(dbOrTx, companyId, batchRows),
    );
    for (const row of remainingBlockedRows) {
      const blockerState = blockerAttention.get(row.id);
      if (
        blockerState?.state === "needs_attention" ||
        blockerState?.state === "stalled"
      ) {
        result.set(
          row.id,
          attentionBase({
            state: "needs_attention",
            reason: "blocked_chain_stalled",
            severity: "high",
            stoppedSinceAt: row.updatedAt,
            owner: { type: "unknown", agentId: null, userId: null, label: null },
            action: {
              label: "Inspect blocker chain",
              detail:
                "Inspect the stalled blocker or review leaf and make the next owner/action explicit.",
            },
            sourceIssue: issueRef(row),
            sampleIssueIdentifier:
              blockerState.sampleStalledBlockerIdentifier ??
              blockerState.sampleBlockerIdentifier,
          }),
        );
      }
    }
  }

  return result;
}

export function parseIssueAssigneeAgentFilter(
  assigneeAgentId: IssueFilters["assigneeAgentId"],
): string | null | undefined {
  const normalizedRaw =
    typeof assigneeAgentId === "string"
      ? assigneeAgentId.trim()
      : assigneeAgentId;
  const normalized = normalizedRaw === "" ? undefined : normalizedRaw;
  if (typeof normalized !== "string") return normalized;
  return normalized.toLowerCase() === "null" ? null : normalized;
}

export function assertValidAssigneeAgentFilter(
  assigneeAgentFilter: string | null | undefined,
) {
  if (
    typeof assigneeAgentFilter === "string" &&
    !isUuidLike(assigneeAgentFilter)
  ) {
    throw unprocessable("assigneeAgentId must be a UUID or 'null'");
  }
}

export function creationVisibilityCondition(companyId: string, filters?: IssueFilters) {
  if (filters?.includeAgentCreatedTasks !== false) return undefined;
  if (parseScopeFilter(filters?.scope).length > 0) return undefined;
  const boardScopeCondition = eq(issues.scope, "board");
  return filters.creationVisibilityUserId
    ? or(boardScopeCondition, touchedByUserCondition(companyId, filters.creationVisibilityUserId))!
    : boardScopeCondition;
}

export function issueListVisibilityConditions(companyId: string, filters?: IssueFilters): SQL[] {
  const { scopes, condition: scopeCondition } = surfaceScopeCondition({ ...filters, companyId });
  const conditions = [eq(issues.companyId, companyId), visibleIssueCondition()];
  if (scopeCondition) conditions.push(scopeCondition);
  // Explicit child navigation includes waiting chat tasks, just like
  // readable-child counts. Ambient lists still omit idle conversations.
  if (!filters?.q?.trim() && !filters?.issueIds && filters?.channelIds === undefined
    && !scopes.includes("channel") && !scopes.includes("chat") && !filters?.parentId
    && !filters?.parentIds && !filters?.descendantOf && !filters?.touchedByUserId
    && !filters?.unreadForUserId && !filters?.inboxArchivedByUserId && filters?.inboxArchive?.mode !== "archived") {
    conditions.push(nonIdleSlackIssueCondition());
  }
  if (filters?.afterId) conditions.push(gt(issues.id, filters.afterId));
  if (filters?.readCondition) conditions.push(filters.readCondition);
  const creationCondition = creationVisibilityCondition(companyId, filters);
  if (creationCondition) conditions.push(creationCondition);
  const lowTrustCondition = lowTrustBoundaryIssueCondition(companyId, filters?.lowTrustBoundary);
  if (lowTrustCondition) conditions.push(lowTrustCondition);
  if (!shouldIncludePluginOperationIssues(filters)) conditions.push(nonPluginOperationIssueCondition());
  return conditions;
}

async function blockedInboxIssueConditions(
  dbOrTx: any,
  companyId: string,
  filters?: IssueFilters,
) {
  const conditions = [
    eq(issues.companyId, companyId),
    visibleIssueCondition(),
    notInArray(issues.status, [...BLOCKED_INBOX_TERMINAL_STATUSES]),
  ];
  const { condition: scopeCondition } = surfaceScopeCondition(filters);
  if (scopeCondition) conditions.push(scopeCondition);
  if (filters?.readCondition) conditions.push(filters.readCondition);
  const creationCondition = creationVisibilityCondition(companyId, filters);
  if (creationCondition) conditions.push(creationCondition);
  const touchedByUserId = filters?.touchedByUserId?.trim() || undefined;
  const inboxArchivedByUserId =
    filters?.inboxArchivedByUserId?.trim() || undefined;
  const unreadForUserId = filters?.unreadForUserId?.trim() || undefined;
  const contextUserId =
    unreadForUserId ?? touchedByUserId ?? inboxArchivedByUserId ?? filters?.readStateForUserId;

  if (filters?.createdFromIssueId) {
    conditions.push(createdFromIssueCondition(companyId, filters.createdFromIssueId));
  }
  if (filters?.descendantOf) {
    conditions.push(sql<boolean>`
      ${issues.id} IN (
        WITH RECURSIVE descendants(id) AS (
          SELECT ${issues.id}
          FROM ${issues}
          WHERE ${issues.companyId} = ${companyId}
            AND ${issues.parentId} = ${filters.descendantOf}
          UNION
          SELECT ${issues.id}
          FROM ${issues}
          JOIN descendants ON ${issues.parentId} = descendants.id
          WHERE ${issues.companyId} = ${companyId}
        )
        SELECT id FROM descendants
      )
    `);
  }
  const lowTrustCondition = lowTrustBoundaryIssueCondition(
    companyId,
    filters?.lowTrustBoundary,
  );
  if (lowTrustCondition) conditions.push(lowTrustCondition);
  const displayStatuses = parseStatusFilter(filters?.displayStatus);
  if (displayStatuses.length) conditions.push(inArray(issueDisplayStatusSql(), displayStatuses));
  const statuses = parseStatusFilter(filters?.status);
  if (statuses.length > 0) {
    conditions.push(
      statuses.length === 1
        ? eq(issues.status, statuses[0]!)
        : inArray(issues.status, statuses),
    );
  }
  const assigneeAgentFilter = parseIssueAssigneeAgentFilter(
    filters?.assigneeAgentId,
  );
  assertValidAssigneeAgentFilter(assigneeAgentFilter);
  if (assigneeAgentFilter === null) {
    conditions.push(isNull(issues.assigneeAgentId));
  } else if (assigneeAgentFilter) {
    conditions.push(eq(issues.assigneeAgentId, assigneeAgentFilter));
  }
  if (filters?.participantAgentId)
    conditions.push(
      participatedByAgentCondition(companyId, filters.participantAgentId),
    );
  if (filters?.assigneeUserId)
    conditions.push(eq(issues.assigneeUserId, filters.assigneeUserId));
  if (touchedByUserId)
    conditions.push(touchedByUserCondition(companyId, touchedByUserId));
  if (inboxArchivedByUserId)
    conditions.push(
      inboxVisibleForUserCondition(companyId, inboxArchivedByUserId),
    );
  if (unreadForUserId)
    conditions.push(unreadForUserCondition(companyId, unreadForUserId));
  if (filters?.projectId)
    conditions.push(eq(issues.projectId, filters.projectId));
  if (filters?.workspaceId) {
    conditions.push(
      or(
        eq(issues.executionWorkspaceId, filters.workspaceId),
        eq(issues.projectWorkspaceId, filters.workspaceId),
      )!,
    );
  }
  if (filters?.executionWorkspaceId)
    conditions.push(
      eq(issues.executionWorkspaceId, filters.executionWorkspaceId),
    );
  if (filters?.parentId) conditions.push(eq(issues.parentId, filters.parentId));
  if (filters?.originKind)
    conditions.push(eq(issues.originKind, filters.originKind));
  if (filters?.originKindPrefix)
    conditions.push(originKindPrefixCondition(filters.originKindPrefix));
  if (filters?.originId) conditions.push(eq(issues.originId, filters.originId));
  if (filters?.hasPlanDocument !== undefined) {
    conditions.push(
      hasPlanDocumentCondition(companyId, filters.hasPlanDocument),
    );
  }
  if (!shouldIncludePluginOperationIssues(filters))
    conditions.push(nonPluginOperationIssueCondition());
  if (filters?.labelId) {
    const [targetLabel] = await dbOrTx
      .select()
      .from(labels)
      .where(
        and(eq(labels.companyId, companyId), eq(labels.id, filters.labelId)),
      );
    if (!targetLabel) {
      return { conditions: [sql<boolean>`false`], contextUserId };
    }
    const key = effectiveLabelCatalogKey(targetLabel);
    if (targetLabel.labelValue != null && targetLabel.labelValue !== "") {
      conditions.push(
        sql<boolean>`${issues.kvLabels}->>${key} = ${targetLabel.labelValue}`,
      );
    } else {
      conditions.push(
        sql<boolean>`(jsonb_exists(${issues.kvLabels}, ${key}) OR EXISTS (
          SELECT 1
          FROM ${issueLabels} il
          WHERE il.issue_id = ${issues.id}
            AND il.company_id = ${companyId}
            AND il.label_id = ${filters.labelId}
        ))`,
      );
    }
  }
  if (filters?.updatedSince) {
    const since = new Date(filters.updatedSince);
    if (Number.isFinite(since.getTime())) {
      conditions.push(gt(issues.updatedAt, since));
    }
  }
  if (filters?.updatedBefore) {
    const before = new Date(filters.updatedBefore);
    if (Number.isFinite(before.getTime())) {
      conditions.push(lt(issues.updatedAt, before));
    }
  }
  if (
    filters?.excludeRoutineExecutions &&
    !filters?.originKind &&
    !filters?.originId
  ) {
    conditions.push(ne(issues.originKind, "routine_execution"));
  }

  return { conditions, contextUserId };
}

async function blockedInboxCommentSearchIssueIds(
  dbOrTx: any,
  companyId: string,
  issueIds: readonly string[],
  rawSearchInput: string,
): Promise<Set<string>> {
  const matchedIssueIds = new Set<string>();
  if (!rawSearchInput || issueIds.length === 0) return matchedIssueIds;
  const containsPattern = `%${escapeLikePattern(rawSearchInput)}%`;
  for (const issueIdChunk of chunkList(
    [...issueIds],
    ISSUE_LIST_RELATED_QUERY_CHUNK_SIZE,
  )) {
    const commentRows = await dbOrTx
      .select({ issueId: issueComments.issueId })
      .from(issueComments)
      .where(
        and(
          eq(issueComments.companyId, companyId),
          inArray(issueComments.issueId, issueIdChunk),
          isNull(issueComments.deletedAt),
          sql<boolean>`${issueComments.body} ILIKE ${containsPattern} ESCAPE '\\'`,
        ),
      );
    for (const row of commentRows as Array<{ issueId: string }>) {
      matchedIssueIds.add(row.issueId);
    }
  }
  return matchedIssueIds;
}

export async function listBlockedInboxIssues(
  dbOrTx: any,
  companyId: string,
  filters?: IssueFilters,
): Promise<
  Array<
    IssueWithLabelsAndRun & {
      blockedBy?: IssueRelationIssueSummary[];
      blockerAttention?: IssueBlockerAttention;
      reviewAttention?: IssueReviewAttention;
      blockedInboxAttention: IssueBlockedInboxAttention;
      liveDescendantCount?: number;
      lastActivityAt: Date;
      myLastTouchAt?: Date | null;
      lastExternalCommentAt?: Date | null;
      isUnreadForMe?: boolean;
    }
  >
> {
  const { conditions, contextUserId } = await blockedInboxIssueConditions(
    dbOrTx,
    companyId,
    filters,
  );

  const rows = (
    await dbOrTx
      .select(issueListSelect)
      .from(issues)
      .where(and(...conditions))
      .orderBy(desc(issues.updatedAt), desc(issues.id))
  ).map((row: any) => ({
    ...row,
    description: decodeDatabaseTextPreview(
      row.description,
      ISSUE_LIST_DESCRIPTION_MAX_CHARS,
    ),
  }));
  if (rows.length === 0) return [];

  // Both attention maps read external review waits for overlapping issues.
  const readExternalReviewWaits = createExternalReviewWaitReader(dbOrTx, companyId);
  const blockedInboxAttentionByIssueId = await listIssueBlockedInboxAttentionMap(
    dbOrTx,
    companyId,
    rows,
    readExternalReviewWaits,
  );
  const blockedRows = rows.filter((row: BlockedInboxIssueRow) =>
    blockedInboxAttentionByIssueId.has(row.id),
  );
  if (blockedRows.length === 0) return [];

  const rawSearchInput = filters?.q?.trim() ?? "";
  const rawSearch = rawSearchInput.toLowerCase();
  let matchedRows = blockedRows;
  if (rawSearchInput) {
    const textMatchedIds = new Set<string>();
    const commentSearchCandidateIds: string[] = [];
    for (const row of blockedRows) {
      const blockedInboxAttention = blockedInboxAttentionByIssueId.get(row.id)!;
      if (blockedInboxSearchText(blockedInboxAttention, row).includes(rawSearch)) {
        textMatchedIds.add(row.id);
      } else {
        commentSearchCandidateIds.push(row.id);
      }
    }
    const commentSearchMatchIssueIds = await blockedInboxCommentSearchIssueIds(
      dbOrTx,
      companyId,
      commentSearchCandidateIds,
      rawSearchInput,
    );
    matchedRows = blockedRows.filter(
      (row: BlockedInboxIssueRow) =>
        textMatchedIds.has(row.id) || commentSearchMatchIssueIds.has(row.id),
    );
    if (matchedRows.length === 0) return [];
  }

  const withLabels = await withIssueLabels(dbOrTx, matchedRows);
  const withRuns = withActiveRuns(
    withLabels,
    await activeRunMapForIssues(dbOrTx, withLabels),
  );
  const issueIds = withRuns.map((row) => row.id);
  const includeLiveDescendantSummary =
    filters?.includeLiveDescendantSummary === true;
  const [
    statsRows,
    readRows,
    lastActivityRows,
    blockedByMap,
    blockerAttentionByIssueId,
    reviewAttentionByIssueId,
    liveDescendantCountByIssueId,
  ] = await Promise.all([
    contextUserId
      ? userCommentStatsForIssues(dbOrTx, companyId, contextUserId, issueIds)
      : Promise.resolve([]),
    contextUserId
      ? userReadStatsForIssues(dbOrTx, companyId, contextUserId, issueIds)
      : Promise.resolve([]),
    lastActivityStatsForIssues(dbOrTx, companyId, issueIds),
    blockedByMapForIssues(dbOrTx, companyId, issueIds),
    resolveBlockedInboxBlockerAttention(withRuns, (batchRows) =>
      readIssueBlockerAttentionBatch(dbOrTx, companyId, batchRows),
    ),
    listIssueReviewAttentionMap(dbOrTx, companyId, withRuns, readExternalReviewWaits),
    includeLiveDescendantSummary
      ? liveDescendantCountMapForIssues(dbOrTx, companyId, issueIds)
      : Promise.resolve(new Map<string, LiveDescendantCounts>()),
  ]);

  const statsByIssueId = new Map(statsRows.map((row) => [row.issueId, row]));
  const readByIssueId = new Map(
    readRows.map((row) => [row.issueId, row.myLastReadAt]),
  );
  const lastActivityByIssueId = new Map(
    lastActivityRows.map((row) => [row.issueId, row]),
  );

  const enriched = withRuns
    .flatMap((row) => {
      const blockedInboxAttention = blockedInboxAttentionByIssueId.get(row.id);
      if (!blockedInboxAttention) return [];

      const activity = lastActivityByIssueId.get(row.id);
      const lastActivityAt =
        latestIssueActivityAt(
          row.updatedAt,
          activity?.latestCommentAt ?? null,
          activity?.latestLogAt ?? null,
        ) ?? row.updatedAt;
      return [
        {
          ...row,
          description: blockedInboxResponseDescription(
            blockedInboxAttention,
            row,
          ),
          blockedBy: blockedByMap.get(row.id) ?? [],
          lastActivityAt,
          ...(blockerAttentionByIssueId.has(row.id)
            ? { blockerAttention: blockerAttentionByIssueId.get(row.id) }
            : {}),
          reviewAttention:
            reviewAttentionByIssueId.get(row.id) ?? reviewAttentionNone(),
          blockedInboxAttention,
          ...(includeLiveDescendantSummary
            ? {
                liveDescendantCount:
                  liveDescendantCountByIssueId.get(row.id)?.live ?? 0,
                runningDescendantCount:
                  liveDescendantCountByIssueId.get(row.id)?.running ?? 0,
              }
            : {}),
          ...(contextUserId
            ? deriveIssueUserContext(row, contextUserId, {
                isUnreadForMe: statsByIssueId.get(row.id)?.isUnreadForMe ?? false,
                myLastCommentAt:
                  statsByIssueId.get(row.id)?.myLastCommentAt ?? null,
                myLastReadAt: readByIssueId.get(row.id) ?? null,
                lastExternalCommentAt:
                  statsByIssueId.get(row.id)?.lastExternalCommentAt ?? null,
              })
            : {}),
        },
      ];
    })
    .sort(compareBlockedInboxRows);

  const offset =
    typeof filters?.offset === "number" && Number.isFinite(filters.offset)
      ? Math.max(0, Math.floor(filters.offset))
      : 0;
  const limit =
    typeof filters?.limit === "number" && Number.isFinite(filters.limit)
      ? Math.max(1, Math.floor(filters.limit))
      : undefined;
  return limit === undefined
    ? enriched.slice(offset)
    : enriched.slice(offset, offset + limit);
}

export async function countBlockedInboxIssues(
  dbOrTx: any,
  companyId: string,
  filters?: IssueFilters,
): Promise<number> {
  const { conditions } = await blockedInboxIssueConditions(
    dbOrTx,
    companyId,
    filters,
  );
  const rows = (await dbOrTx
    .select()
    .from(issues)
    .where(and(...conditions))) as IssueRow[];
  if (rows.length === 0) return 0;

  const blockedInboxAttentionByIssueId =
    await listIssueBlockedInboxAttentionMap(dbOrTx, companyId, rows);
  const blockedRows = rows.filter((row) =>
    blockedInboxAttentionByIssueId.has(row.id),
  );
  if (blockedRows.length === 0) return 0;

  const rawSearchInput = filters?.q?.trim() ?? "";
  if (!rawSearchInput) return blockedRows.length;

  const rawSearch = rawSearchInput.toLowerCase();
  let matchedCount = 0;
  const commentSearchCandidateIds: string[] = [];
  for (const row of blockedRows) {
    const attention = blockedInboxAttentionByIssueId.get(row.id)!;
    if (blockedInboxSearchText(attention, row).includes(rawSearch)) {
      matchedCount += 1;
    } else {
      commentSearchCandidateIds.push(row.id);
    }
  }
  if (commentSearchCandidateIds.length === 0) return matchedCount;

  const commentSearchMatchIssueIds = await blockedInboxCommentSearchIssueIds(
    dbOrTx,
    companyId,
    commentSearchCandidateIds,
    rawSearchInput,
  );
  return matchedCount + commentSearchMatchIssueIds.size;
}

/** Share task-before-comment lock order with receipt completion and task deletion. */

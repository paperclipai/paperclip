import type { Db } from "@paperclipai/db";
import type { IssueDisplayStatus, IssueInboxArchiveFilter } from "@paperclipai/shared";
import { issueDisplayStatusSql } from "./issue-display-status.js";
import { touchedByUserCondition } from "./issue-participation.js";
import { inboxArchiveReactivatedCondition } from "./issue-participation-candidates.js";
import { selectIssueListCandidatePage } from "./issue-list-candidates.js";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { isDatabaseTransaction } from "./membership-read-cache.js";
import { nonIdleSlackIssueCondition } from "./slack-conversation-state.js";
import { parseTaskSearch, taskSearchCtes, taskSearchScore } from "./task-search.js";
import { assertValidCreatedFromIssueId, createdFromIssueCondition } from "./issue-creation-origin.js";
import type { ExecutionProjection } from "@paperclipai/shared";
import { createExternalReviewWaitReader } from "./native-runtime/external-review-wait.js";
import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { chatConversations, chatEndpoints, issueInboxArchives, issueLabels, issueComments, issues, labels } from "@paperclipai/db";
import type { IssueBlockerAttention, IssueReviewAttention, IssueBlockedInboxAttention, IssueRelationIssueSummary, IssueScope, IssueWatchdogSummary, LabelFilterExpr, LowTrustBoundary } from "@paperclipai/shared";
import { effectiveLabelCatalogKey, isUuidLike } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { issueKvLabelFilterCondition, nonChatAndPassiveChannelCondition, surfaceScopeCondition, visibleIssueCondition } from "./issue-visibility.js";
import { listIssueReviewAttentionMap } from "./issue-review-attention.js";
import { blockerAttentionRootSelect, activeRunMapForIssues, liveDescendantCountMapForIssues, listIssueBlockerAttentionMap, type LiveDescendantCounts } from "./issue-blocker-attention.js";
import { ISSUE_LIST_DESCRIPTION_MAX_CHARS, issueListSelect, nativeSearchTaskSelect, userCommentStatsForIssues, lastActivityStatsForIssues, blockedByMapForIssues, hasPlanDocumentCondition, listIssueBlockedInboxAttentionMap, parseIssueAssigneeAgentFilter, assertValidAssigneeAgentFilter, creationVisibilityCondition, issueListVisibilityConditions, listBlockedInboxIssues, countBlockedInboxIssues } from "./issue-blocked-inbox.js";

export type IssueActiveRunRow = {
  execution?: ExecutionProjection;
  id: string;
  status: string;
  agentId: string;
  invocationSource: string;
  triggerDetail: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
};

export type LoadedIssueLabelData = {
  labelsByIssueId: Map<string, IssueLabelRow[]>;
  catalogByCompanyId: Map<string, IssueLabelRow[]>;
  watchdogByIssueId?: Map<string, IssueWatchdogSummary>;
};

export type IssueLabelRow = typeof labels.$inferSelect;

export type IssueWithLabelsAndRun = IssueWithLabels & {
  activeRun: IssueActiveRunRow | null;
};

export type IssueWithLabels = IssueRow & {
  labels: IssueLabelRow[];
  labelIds: string[];
  watchdog?: IssueWatchdogSummary | null;
};

export type IssueRow = typeof issues.$inferSelect & { displayStatus?: IssueDisplayStatus; externalConversationState?: "active" | "waiting" | null };

export interface IssueListOptions {
  /** Wraps each internal read so callers can report per-phase timing. */
  timePhase?: <T>(phase: IssueListPhase, read: () => Promise<T>) => Promise<T>;
  /** Internal to `listBlockerAttentionRoots`: return `IssueBlockerAttentionRoot` rows. */
  rows?: "blocker_attention_roots";
  /**
   * Skip the correlated `displayStatus` subqueries when the caller drops `displayStatus`
   * from its output (such as `toCompactIssue`). Callers that read `displayStatus` must
   * leave this unset, because rows return `issues.status` as a placeholder.
   */
  omitDisplayStatus?: boolean;
  /**
   * Invoked once the base page rows are fetched and ordered, before Wave 3
   * enrichment queries start. Lets company-scoped route callers overlap
   * independent downstream reads (e.g. interruptions/handoff/recovery) with
   * list enrichment.
   */
  onPageRows?: (rows: IssueListInputRow[]) => void;
  /**
   * Invoked as soon as the ordered page `{ id, parentId }` references are
   * known (either immediately after Phase 1 candidate selection or once base
   * page rows arrive), allowing callers that only need parent IDs (such as
   * Mine inbox parent captions) to overlap with Wave 2 + Wave 3.
   */
  onPageRowRefs?: (rows: ReadonlyArray<Pick<IssueRow, "id" | "parentId">>) => void;
}

export type IssueListInputRow = Omit<IssueRow, "claimTokenHash"> & {
  claimTokenHash?: unknown;
};

export type IssueListPhase =
  | "candidates" | "query" | "labels" | "active_runs" | "user_stats" | "read_stats" | "last_activity"
  | "archives" | "active_archives" | "blocked_by" | "live_descendants" | "attention"
  | "blocker_attention" | "review_attention" | "blocked_inbox_attention";

export interface IssueFilters {
  attention?: "blocked";
  status?: string | readonly string[];
  displayStatus?: string | readonly string[];
  scope?: IssueScope | string | readonly IssueScope[];
  /**
   * Filter by assignee agent ID.
   * - `string` (UUID): match issues assigned to that agent.
   * - `null`: match unassigned issues (IS NULL).
   * - The literal string `"null"` is also accepted as a sentinel for `null`
   *   so that query-string callers can pass `?assigneeAgentId=null` directly.
   *   The route layer normalises it before calling the service, but the service
   *   also normalises it for direct callers.
   */
  assigneeAgentId?: string | null;
  participantAgentId?: string;
  issueIds?: string[];
  listProjection?: "index" | "rows";
  parentIds?: string[];
  oneChildPerParent?: boolean;
  assigneeUserId?: string;
  touchedByUserId?: string;
  /**
   * `participation` ranks touched issues from the indexed participation
   * UNION (see `mineParticipationIssueIds`) and loads full rows only for the
   * selected page, instead of scanning every status-matching issue with the
   * five-way `touchedByUserCondition`. Same rows and order. Requires
   * `touchedByUserId`; ignored with search or `oneChildPerParent`.
   */
  touchedCandidates?: "participation" | "scan";
  inboxArchivedByUserId?: string;
  inboxArchive?: { userId: string; mode: IssueInboxArchiveFilter };
  unreadForUserId?: string;
  /** Read projection only; never filters the result set by participation. */
  readStateForUserId?: string;
  projectId?: string;
  workspaceId?: string;
  executionWorkspaceId?: string;
  parentId?: string;
  descendantOf?: string;
  createdFromIssueId?: string;
  labelId?: string;
  channelIds?: string[];
  kvLabelFilters?: readonly LabelFilterExpr[];
  originKind?: string;
  originKindPrefix?: string;
  originId?: string;
  includeAgentCreatedTasks?: boolean;
  /** Authenticated inbox discovery can retain existing participation. */
  creationVisibilityUserId?: string;
  includeRoutineExecutions?: boolean;
  excludeRoutineExecutions?: boolean;
  includePluginOperations?: boolean;
  includeBlockedBy?: boolean;
  includeBlockedInboxAttention?: boolean;
  includeLiveDescendantSummary?: boolean;
  hasPlanDocument?: boolean;
  lowTrustBoundary?: LowTrustBoundary & { companyId: string };
  readCondition?: SQL<boolean>;
  q?: string;
  limit?: number;
  offset?: number;
  sortField?: "updated" | "created" | "id";
  afterId?: string;
  sortDir?: "asc" | "desc";
  /** ISO 8601 timestamp — only return issues with updatedAt strictly after this value. */
  updatedSince?: string;
  /** ISO 8601 timestamp — only return issues with updatedAt strictly before this value. */
  updatedBefore?: string;
}

type Ctx = {
  assembleIssueListRows: (...args: any[]) => any;
  db: Db;
  decodeDatabaseTextPreview: (...args: any[]) => any;
  externalConversationStateMapForIssueIds: (...args: any[]) => Promise<any>;
  inboxArchiveRowsForIssues: (...args: any[]) => Promise<any>;
  inboxVisibleForUserCondition: (...args: any[]) => any;
  issueCanonicalLastActivityAtExpr: (...args: any[]) => any;
  issueListOrderBy: (...args: any[]) => any;
  labelAndCatalogForIssues: (...args: any[]) => Promise<any>;
  loadIssueLabelData: (...args: any[]) => Promise<any>;
  mineParticipationIssueIds: (...args: any[]) => any;
  nonPluginOperationIssueCondition: (...args: any[]) => any;
  options: any;
  originKindPrefixCondition: (...args: any[]) => any;
  parseStatusFilter: (...args: any[]) => any;
  participatedByAgentCondition: (...args: any[]) => any;
  shouldIncludePluginOperationIssues: (...args: any[]) => any;
  unreadForUserCondition: (...args: any[]) => any;
  untimedIssueListPhase: (...args: any[]) => any;
} & Record<string, any>;

export function createIssueListServiceMethods(ctx: Ctx) {
  const { assembleIssueListRows, db, decodeDatabaseTextPreview, externalConversationStateMapForIssueIds, inboxArchiveRowsForIssues, inboxVisibleForUserCondition, issueCanonicalLastActivityAtExpr, issueListOrderBy, labelAndCatalogForIssues, loadIssueLabelData, mineParticipationIssueIds, nonPluginOperationIssueCondition, options, originKindPrefixCondition, parseStatusFilter, participatedByAgentCondition, shouldIncludePluginOperationIssues, unreadForUserCondition, untimedIssueListPhase } = ctx;
  const service: any = new Proxy({}, { get: (_target, prop) => {
    const target: any = ctx.getService();
    const value = target[prop];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return {
    listNativeSearchBatch: async (companyId: string, filters: {
      readCondition: SQL<boolean>;
      includeChannelScope: boolean;
      statuses: string[];
      afterId: string | null;
      query: string;
      limit: number;
    }) => {
      const scope = filters.includeChannelScope ? ["board", "agent", "channel"] as const : undefined;
      const conditions = issueListVisibilityConditions(companyId, {
        scope,
        afterId: filters.afterId ?? undefined,
        readCondition: filters.readCondition,
      });
      // PostgreSQL's C collation can fold ASCII. Keep non-ASCII rows as
      // candidates so the caller can apply the existing JavaScript case fold.
      const asciiQuery = /^[\x01-\x7f]+$/.test(filters.query);
      const text = sql`(coalesce(${issues.identifier}, 'null') || ' ' || ${issues.title} || ' ' ||
        coalesce(left(${issues.description}, ${ISSUE_LIST_DESCRIPTION_MAX_CHARS}), ''))`;
      const rows = await db.select(nativeSearchTaskSelect).from(issues).where(and(
        ...conditions,
        // Native status inputs are exact values. List query strings support commas and trimming.
        filters.statuses.length ? inArray(issues.status, filters.statuses) : undefined,
        asciiQuery ? sql`(octet_length(convert_to(${text}, 'UTF8')) <> char_length(${text})
          OR strpos(lower(${text} COLLATE "C"), ${filters.query}) > 0)` : undefined,
      )).orderBy(asc(issues.id)).limit(filters.limit);
      return rows.map(row => ({
        ...row,
        description: decodeDatabaseTextPreview(row.description, ISSUE_LIST_DESCRIPTION_MAX_CHARS),
      }));
    },

    unreadInboxIssueIds: async (companyId: string, userId: string, readCondition: SQL<boolean>) => {
      const participated = mineParticipationIssueIds(db, companyId, userId);
      const eligible = db.$with("eligible").as(
        db.select({ id: issues.id, updatedAt: issues.updatedAt })
          .from(participated)
          .innerJoin(issues, eq(issues.id, sql`"mine_participants"."id"`))
          .where(and(
            eq(issues.companyId, companyId),
            visibleIssueCondition(),
            nonChatAndPassiveChannelCondition(companyId, userId),
            nonPluginOperationIssueCondition(),
            ne(issues.status, "cancelled"),
            inboxVisibleForUserCondition(companyId, userId),
            readCondition,
          )),
      );
      const latestComments = db.$with("latest_comments").as(
        db.select({
          issueId: issueComments.issueId,
          latestCommentAt: sql<Date | null>`max(${issueComments.createdAt})`.as("latest_comment_at"),
        })
          .from(issueComments)
          .where(and(
            eq(issueComments.companyId, companyId),
            sql`${issueComments.issueId} in (select id from "eligible")`,
          ))
          .groupBy(issueComments.issueId),
      );
      const topMine = db.$with("top_mine").as(
        db.select({ id: eligible.id })
          .from(eligible)
          .leftJoin(latestComments, eq(latestComments.issueId, eligible.id))
          .orderBy(
            desc(issueCanonicalLastActivityAtExpr(companyId, {
              issueId: sql`${eligible.id}`,
              updatedAt: sql`${eligible.updatedAt}`,
              latestCommentAt: sql`${latestComments.latestCommentAt}`,
            })),
            desc(eligible.updatedAt),
            desc(eligible.id),
          )
          .limit(100),
      );
      return db.with(eligible, latestComments, topMine)
        .select({ id: issues.id })
        .from(topMine)
        .innerJoin(issues, and(eq(issues.id, topMine.id), eq(issues.companyId, companyId)))
        .where(unreadForUserCondition(companyId, userId, undefined, { alreadyTouched: true }))
        .then((unread) => unread.map((row) => row.id));
    },

    list: async (companyId: string, filters?: IssueFilters, options?: IssueListOptions): Promise<IssueWithLabelsAndRun[]> => {
      const timePhase = options?.timePhase ?? untimedIssueListPhase;
      if (filters?.sortField === "id" && filters.attention) {
        throw unprocessable("ID ordering is not supported for blocked attention lists");
      }
      if (filters?.sortField === "created" && filters.attention) {
        throw unprocessable("Creation-time ordering is not supported for blocked attention lists");
      }
      if (filters?.afterId !== undefined && (
        !isUuidLike(filters.afterId) || filters.sortField !== "id" ||
        filters.sortDir !== "asc" || (filters.offset ?? 0) !== 0
      )) {
        throw unprocessable("afterId requires a UUID, ascending ID order and no offset");
      }
      if (filters?.attention === "blocked") {
        return listBlockedInboxIssues(db, companyId, {
          ...filters,
          includeBlockedBy: true,
          includeBlockedInboxAttention: true,
        });
      }

      const conditions = issueListVisibilityConditions(companyId, filters);
      if (filters?.issueIds) {
        if (filters.issueIds.length === 0) return [];
        conditions.push(inArray(issues.id, filters.issueIds));
      }
      if (filters?.parentIds) {
        if (filters.parentIds.length === 0) return [];
        conditions.push(inArray(issues.parentId, filters.parentIds));
      }
      if (filters?.channelIds !== undefined) {
        if (filters.channelIds.length === 0) return [];
        conditions.push(
          filters.channelIds.length === 1
            ? eq(issues.channelId, filters.channelIds[0]!)
            : inArray(issues.channelId, filters.channelIds),
        );
      }
      if (filters?.kvLabelFilters?.length) {
        for (const expr of filters.kvLabelFilters) {
          conditions.push(issueKvLabelFilterCondition(expr));
        }
      }
      const inboxArchive = filters?.inboxArchive;
      const archivedCondition = inboxArchive
        ? sql<boolean>`NOT (${inboxVisibleForUserCondition(companyId, inboxArchive.userId)})`
        : undefined;
      if (inboxArchive?.mode === "archived" && archivedCondition) conditions.push(archivedCondition);
      const assigneeAgentFilter = parseIssueAssigneeAgentFilter(
        filters?.assigneeAgentId,
      );
      assertValidAssigneeAgentFilter(assigneeAgentFilter);
      const limit =
        typeof filters?.limit === "number" && Number.isFinite(filters.limit)
          ? Math.max(1, Math.floor(filters.limit))
          : undefined;
      const offset =
        typeof filters?.offset === "number" && Number.isFinite(filters.offset)
          ? Math.max(0, Math.floor(filters.offset))
          : 0;
      const touchedByUserId = filters?.touchedByUserId?.trim() || undefined;
      const inboxArchivedByUserId =
        filters?.inboxArchivedByUserId?.trim() || undefined;
      const unreadForUserId = filters?.unreadForUserId?.trim() || undefined;
      const contextUserId =
        unreadForUserId ?? touchedByUserId ?? inboxArchivedByUserId ?? filters?.readStateForUserId;
      const includeBlockedBy = filters?.includeBlockedBy === true;
      const includeBlockedInboxAttention =
        filters?.includeBlockedInboxAttention === true;
      const includeLiveDescendantSummary =
        filters?.includeLiveDescendantSummary === true;
      const rawSearch = filters?.q?.trim() ?? "";
      const hasSearch = rawSearch.length > 0;
      const taskSearch = parseTaskSearch(rawSearch);
      const participationUserId = touchedByUserId ?? unreadForUserId;
      const participationCandidates = filters?.touchedCandidates !== "scan"
        && participationUserId !== undefined
        && !hasSearch
        && !filters?.oneChildPerParent
        && (!filters?.issueIds || filters?.touchedCandidates === "participation")
        && options?.rows !== "blocker_attention_roots";
      const agentParticipationCandidates = Boolean(filters?.participantAgentId)
        && !participationCandidates && !hasSearch && !filters?.oneChildPerParent
        && !filters?.issueIds && options?.rows !== "blocker_attention_roots";
      const createdFromCandidates = Boolean(filters?.createdFromIssueId)
        && !participationCandidates && !agentParticipationCandidates && !hasSearch
        && !filters?.oneChildPerParent && options?.rows !== "blocker_attention_roots";
      if (filters?.createdFromIssueId) {
        if (createdFromCandidates) {
          assertValidCreatedFromIssueId(filters.createdFromIssueId);
        } else {
          conditions.push(createdFromIssueCondition(companyId, filters.createdFromIssueId));
        }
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
      const displayStatuses = parseStatusFilter(filters?.displayStatus);
      if (displayStatuses.length) conditions.push(inArray(issueDisplayStatusSql(), displayStatuses));
      const statuses = parseStatusFilter(filters?.status);
      if (statuses.length === 1) {
        conditions.push(eq(issues.status, statuses[0]));
      } else if (statuses.length > 1) {
        conditions.push(inArray(issues.status, statuses));
      }
      if (assigneeAgentFilter === null) {
        conditions.push(isNull(issues.assigneeAgentId));
      } else if (assigneeAgentFilter) {
        conditions.push(eq(issues.assigneeAgentId, assigneeAgentFilter));
      }
      if (filters?.participantAgentId && !agentParticipationCandidates) {
        conditions.push(
          participatedByAgentCondition(companyId, filters.participantAgentId),
        );
      }
      if (filters?.assigneeUserId) {
        conditions.push(eq(issues.assigneeUserId, filters.assigneeUserId));
      }
      if (touchedByUserId && !(participationCandidates && participationUserId === touchedByUserId)) {
        conditions.push(touchedByUserCondition(companyId, touchedByUserId));
      }
      if (inboxArchivedByUserId && !participationCandidates) {
        conditions.push(
          inboxVisibleForUserCondition(companyId, inboxArchivedByUserId),
        );
      }
      if (unreadForUserId) {
        conditions.push(
          unreadForUserCondition(companyId, unreadForUserId, undefined, {
            alreadyTouched: participationCandidates && participationUserId === unreadForUserId,
          }),
        );
      }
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
      if (filters?.executionWorkspaceId) {
        conditions.push(
          eq(issues.executionWorkspaceId, filters.executionWorkspaceId),
        );
      }
      if (filters?.parentId)
        conditions.push(eq(issues.parentId, filters.parentId));
      if (filters?.originKind)
        conditions.push(eq(issues.originKind, filters.originKind));
      if (filters?.originKindPrefix)
        conditions.push(originKindPrefixCondition(filters.originKindPrefix));
      if (filters?.originId)
        conditions.push(eq(issues.originId, filters.originId));
      if (filters?.hasPlanDocument !== undefined) {
        conditions.push(
          hasPlanDocumentCondition(companyId, filters.hasPlanDocument),
        );
      }
      if (filters?.labelId) {
        const [targetLabel] = await db
          .select()
          .from(labels)
          .where(
            and(
              eq(labels.companyId, companyId),
              eq(labels.id, filters.labelId),
            ),
          );
        if (!targetLabel) return [];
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
      const priorityOrder = sql`CASE ${issues.priority} WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`;
      const searchOrder = sql<number>`-task_search.score`;
      const isCompactProjection = filters?.listProjection !== undefined;
      const selectedFields = {
        ...issueListSelect,
        description: isCompactProjection ? sql<string | null>`NULL` : issueListSelect.description,
        descriptionTruncated: isCompactProjection ? sql<boolean>`false` : issueListSelect.descriptionTruncated,
        kvLabels: issueListSelect.kvLabels,
        schemaBlocks: isCompactProjection ? sql<IssueRow["schemaBlocks"]>`'[]'::jsonb` : issueListSelect.schemaBlocks,
        resultSchemaRef: isCompactProjection ? sql<IssueRow["resultSchemaRef"]>`null` : issueListSelect.resultSchemaRef,
        assigneeAdapterOverrides: isCompactProjection ? sql<IssueRow["assigneeAdapterOverrides"]>`null` : issueListSelect.assigneeAdapterOverrides,
        originFingerprint: isCompactProjection ? sql<IssueRow["originFingerprint"]>`''` : issueListSelect.originFingerprint,
        monitorNotes: isCompactProjection ? sql<IssueRow["monitorNotes"]>`null` : issueListSelect.monitorNotes,
        unblockDescriptor: isCompactProjection ? sql<IssueRow["unblockDescriptor"]>`null` : issueListSelect.unblockDescriptor,
        displayStatus: options?.omitDisplayStatus
          ? sql<IssueDisplayStatus>`${issues.status}`
          : issueListSelect.displayStatus,
      };
      const orderBy = [
        ...(filters?.oneChildPerParent ? [asc(issues.parentId)] : []),
        ...issueListOrderBy(companyId, {
          hasSearch,
          priorityOrder,
          searchOrder,
          sortField: filters?.sortField,
          sortDir: filters?.sortDir,
        }),
      ];
      const paginate = <Q extends { limit(limit: number): Q; offset(offset: number): Q }>(query: Q) =>
        offset > 0
          ? limit === undefined ? query.offset(offset) : query.limit(limit).offset(offset)
          : limit === undefined ? query : query.limit(limit);
      if (options?.rows === "blocker_attention_roots") {
        // The tasks and the order of the full rows below. Only
        // `listBlockerAttentionRoots` asks for this page, and it states the type.
        return paginate(
          db.select(blockerAttentionRootSelect).from(issues).where(and(...conditions)).orderBy(...orderBy).$dynamic(),
        ) as never;
      }
      // Phase 1 of two-phase candidate paths: rank page ids first (with exact
      // canonical last-activity timestamps when computed), so the select-list
      // subqueries below run only for the returned page instead of every row.
      const candidateSelection = await selectIssueListCandidatePage(db, {
        companyId,
        filters,
        participationCandidates,
        agentParticipationCandidates,
        createdFromCandidates,
        participantAgentId: filters?.participantAgentId,
        createdFromIssueId: filters?.createdFromIssueId,
        touchedByUserId: participationUserId,
        inboxArchivedByUserId,
        hasSearch,
        taskSearch,
        baseConditions: conditions,
        priorityOrder,
        limit,
        offset,
        measure: (fn) => timePhase("candidates", fn),
      });
      const pageIds = candidateSelection?.ids ?? null;
      const precomputedLastActivity = candidateSelection?.lastActivityByIssueId ?? null;
      if (pageIds?.length === 0) return [];
      const normalizedFilterIssueIds = filters?.issueIds?.length
        ? [...new Set(filters.issueIds.map((id) => id.trim().toLowerCase()).filter(Boolean))]
        : null;
      const overlapTargetIds =
        pageIds !== null
          ? pageIds
          : normalizedFilterIssueIds &&
              normalizedFilterIssueIds.length > 0 &&
              offset === 0 &&
              (limit === undefined || normalizedFilterIssueIds.length <= limit)
            ? normalizedFilterIssueIds
            : null;
      const overlapPageQueryWithWave3 =
        overlapTargetIds !== null &&
        isCompactProjection &&
        !includeBlockedInboxAttention;
      const useFastExternalConversationCheck =
        isCompactProjection && !includeBlockedInboxAttention;
      const hasExternalConversationSql = sql<boolean>`CASE WHEN "issues"."assignee_agent_id" IS NULL THEN false ELSE EXISTS (
        SELECT 1
        FROM ${chatConversations} c
        INNER JOIN ${chatEndpoints} e
          ON e.id = c.endpoint_id
          AND e.company_id = c.company_id
        WHERE c.company_id = "issues"."company_id"
          AND c.issue_id = "issues"."id"
          AND (e.provider IN ('slack', 'microsoft-teams') OR (e.provider = 'speko' AND e.id::text = "issues"."origin_id"))
          AND e.assigned_agent_id = "issues"."assignee_agent_id"
          AND e.status IN ('active', 'verifying')
          AND c.state IN ('active', 'waiting')
      ) END`;
      const pageSelectedFields = useFastExternalConversationCheck
        ? {
            ...selectedFields,
            externalConversationState: sql<"active" | "waiting" | null>`null`,
            hasExternalConversation: hasExternalConversationSql,
          }
        : selectedFields;
      const issueSource = (filters?.oneChildPerParent
        ? db.selectDistinctOn([issues.parentId], pageSelectedFields)
        : db.select(pageSelectedFields)).from(issues);
      const searchedSource = hasSearch && !pageIds
        ? issueSource.innerJoin(sql`(
            ${taskSearchCtes(companyId, taskSearch, true, and(...conditions), undefined, {
              includeDisplayStatus: false,
              scopeFilter: and(...conditions),
            })}
            SELECT m.id, ${taskSearchScore(taskSearch)} AS score FROM matched m
          ) task_search`, sql`task_search.id = ${issues.id}`)
        : issueSource;
      const pageQuery = pageIds
        ? searchedSource.where(and(
          eq(issues.companyId, companyId),
          sql`${issues.id} = ANY(${sql.param(pageIds)}::uuid[])`,
          visibleIssueCondition(),
          filters?.readCondition,
        ))
        : paginate(searchedSource.where(and(...conditions)).orderBy(...orderBy).$dynamic());

      const precomputedArchiveRows =
        contextUserId &&
        candidateSelection?.archiveRowsByIssueId != null &&
        contextUserId === inboxArchivedByUserId
          ? candidateSelection.archiveRowsByIssueId
          : null;

      const startIdOnlyWave3 = (targetIds: string[]) =>
        Promise.all([
          contextUserId
            ? timePhase("user_stats", () =>
                userCommentStatsForIssues(db, companyId, contextUserId, targetIds, {
                  alreadyTouched: participationCandidates && contextUserId === participationUserId,
                }),
              )
            : Promise.resolve([]),
          contextUserId
            ? timePhase("read_stats", async () => undefined)
            : Promise.resolve(undefined),
          timePhase("last_activity", async () =>
            precomputedLastActivity
              ? targetIds.map((issueId) => ({
                  issueId,
                  latestCommentAt: precomputedLastActivity.get(issueId)?.latestCommentAt ?? null,
                  latestLogAt: precomputedLastActivity.get(issueId)?.latestLogAt ?? null,
                }))
              : lastActivityStatsForIssues(db, companyId, targetIds),
          ),
          contextUserId
            ? timePhase("archives", async () => {
                if (precomputedArchiveRows) {
                  return [...precomputedArchiveRows.values()];
                }
                const archiveTargetIds =
                  candidateSelection?.archivedIssueIds != null &&
                  contextUserId === inboxArchivedByUserId
                    ? candidateSelection.archivedIssueIds
                    : targetIds;
                if (archiveTargetIds.length === 0) return [];
                return inboxArchiveRowsForIssues(db, companyId, contextUserId, archiveTargetIds);
              })
            : Promise.resolve([]),
          inboxArchive?.mode === "include"
            ? timePhase("active_archives", async () => {
              const archived = await db
                .select({ id: issues.id })
                .from(issueInboxArchives)
                .innerJoin(
                  issues,
                  and(
                    eq(issues.companyId, issueInboxArchives.companyId),
                    eq(issues.id, issueInboxArchives.issueId),
                  ),
                )
                .where(
                  and(
                    eq(issueInboxArchives.companyId, companyId),
                    eq(issueInboxArchives.userId, inboxArchive.userId),
                    sql`${issueInboxArchives.issueId} = ANY(${sql.param(targetIds)}::uuid[])`,
                    eq(issues.companyId, companyId),
                    sql`${issues.id} = ANY(${sql.param(targetIds)}::uuid[])`,
                    sql<boolean>`NOT ${inboxArchiveReactivatedCondition(companyId, inboxArchive.userId, {
                      issueId: sql`${issues.id}`,
                      status: sql`${issues.status}`,
                      completedAt: sql`${issues.completedAt}`,
                      archivedAt: sql`${issueInboxArchives.archivedAt}`,
                    })}`,
                  ),
                );
              return new Set(archived.map(row => row.id));
            })
            : Promise.resolve(null),
          includeBlockedBy
            ? timePhase("blocked_by", () => blockedByMapForIssues(db, companyId, targetIds))
            : Promise.resolve(new Map<string, IssueRelationIssueSummary[]>()),
          includeLiveDescendantSummary
            ? timePhase("live_descendants", () => liveDescendantCountMapForIssues(db, companyId, targetIds))
            : Promise.resolve(new Map<string, LiveDescendantCounts>()),
        ] as const);

      if (overlapPageQueryWithWave3 && pageIds && candidateSelection?.parentIdByIssueId) {
        options?.onPageRowRefs?.(
          pageIds.map((id) => ({
            id,
            parentId: candidateSelection.parentIdByIssueId!.get(id) ?? null,
          })),
        );
      }

      const overlappedLabelsPromise = overlapPageQueryWithWave3
        ? timePhase("labels", () => labelAndCatalogForIssues(db, companyId, overlapTargetIds!))
        : null;
      const overlappedWave3Promise = overlapPageQueryWithWave3
        ? startIdOnlyWave3(overlapTargetIds!)
        : null;
      overlappedLabelsPromise?.catch(() => {});
      overlappedWave3Promise?.catch(() => {});

      // The page query is a pure read, so a transient connection failure (for
      // example a TCP connect timeout to every database address) can replay it.
      // A transaction handle cannot recover its connection, so it does not.
      const readPage = async () => pageQuery;
      const pageRows = await timePhase("query", () =>
        isDatabaseTransaction(db) ? readPage() : retryIdempotentDatabaseOperation(readPage));
      if (pageIds) {
        const position = new Map(pageIds.map((id, index) => [id, index]));
        pageRows.sort((a: any, b: any) => position.get(a.id)! - position.get(b.id)!);
      }
      if (pageRows.length === 0) {
        await Promise.allSettled([
          overlappedLabelsPromise ?? Promise.resolve(),
          overlappedWave3Promise ?? Promise.resolve(),
        ]);
        return [] as IssueWithLabelsAndRun[];
      }
      const extConvCandidateIds: string[] = [];
      for (let i = 0; i < pageRows.length; i++) {
        const row = pageRows[i] as (typeof pageRows)[number] & { hasExternalConversation?: boolean };
        row.description = decodeDatabaseTextPreview(
          row.description,
          ISSUE_LIST_DESCRIPTION_MAX_CHARS,
        );
        if (useFastExternalConversationCheck) {
          if (row.hasExternalConversation === true) {
            extConvCandidateIds.push(row.id);
          }
          delete row.hasExternalConversation;
        }
      }
      const applyExternalConversationStates =
        extConvCandidateIds.length > 0
          ? async () => {
              const statesByIssueId = await externalConversationStateMapForIssueIds(
                db,
                companyId,
                extConvCandidateIds,
              );
              if (statesByIssueId.size === 0) return;
              for (let i = 0; i < pageRows.length; i++) {
                const state = statesByIssueId.get(pageRows[i]!.id);
                if (state !== undefined) {
                  pageRows[i]!.externalConversationState = state;
                }
              }
            }
          : null;
      // Non-index projections run `listIssueReviewAttentionMap`, which reads
      // `row.externalConversationState === "waiting"`.
      const resolveExtConvBeforeAttention =
        applyExternalConversationStates !== null && filters?.listProjection !== "index";
      if (resolveExtConvBeforeAttention) {
        await applyExternalConversationStates!();
      }
      options?.onPageRows?.(pageRows);
      if (!(overlapPageQueryWithWave3 && pageIds && candidateSelection?.parentIdByIssueId)) {
        options?.onPageRowRefs?.(pageRows);
      }

      const issueIds = pageRows.map((row: any) => row.id);
      const readExternalReviewWaits = createExternalReviewWaitReader(db, companyId);
      const [
        labelData,
        runMap,
        [
          statsRows,
          _readStatsPlaceholder,
          lastActivityRows,
          archiveRows,
          activeArchiveIds,
          blockedByMap,
          liveDescendantCountByIssueId,
        ],
        [
          blockerAttentionByIssueId,
          reviewAttentionByIssueId,
          blockedInboxAttentionByIssueId,
        ],
      ] = await Promise.all([
        overlappedLabelsPromise
          ? overlappedLabelsPromise.then(([labelsByIssueId, catalogByCompanyId]: [any, any]): LoadedIssueLabelData => ({
              labelsByIssueId,
              catalogByCompanyId,
              watchdogByIssueId: undefined,
            }))
          : timePhase("labels", () => loadIssueLabelData(db, pageRows, { omitWatchdog: isCompactProjection })),
        filters?.listProjection === "index"
          ? Promise.resolve(new Map<string, IssueActiveRunRow>())
          : timePhase("active_runs", () => activeRunMapForIssues(db, pageRows)),
        overlappedWave3Promise ?? startIdOnlyWave3(issueIds),
        filters?.listProjection === "index" && !includeBlockedInboxAttention
          ? Promise.resolve([
              new Map<string, IssueBlockerAttention>(),
              new Map<string, IssueReviewAttention>(),
              new Map<string, IssueBlockedInboxAttention>(),
            ] as const)
          : timePhase("attention", () => Promise.all([
              filters?.listProjection === "index"
                ? Promise.resolve(new Map<string, IssueBlockerAttention>())
                : timePhase("blocker_attention", () => listIssueBlockerAttentionMap(db, companyId, pageRows)),
              filters?.listProjection === "index"
                ? Promise.resolve(new Map<string, IssueReviewAttention>())
                : timePhase("review_attention", () => listIssueReviewAttentionMap(db, companyId, pageRows, readExternalReviewWaits)),
              includeBlockedInboxAttention
                ? timePhase("blocked_inbox_attention", () => listIssueBlockedInboxAttentionMap(db, companyId, pageRows, readExternalReviewWaits))
                : Promise.resolve(new Map<string, IssueBlockedInboxAttention>()),
            ] as const)),
        applyExternalConversationStates && !resolveExtConvBeforeAttention
          ? applyExternalConversationStates()
          : Promise.resolve(),
      ]);
      const statsByIssueId = new Map(
        statsRows.map((row: any) => [row.issueId, row]),
      );
      const lastActivityByIssueId = new Map(
        lastActivityRows.map((row: any) => [row.issueId, row]),
      );
      const archiveByIssueId = new Map(
        archiveRows.map((row: any) => [row.issueId, row]),
      );

      return assembleIssueListRows({
        pageRows,
        labelsByIssueId: labelData.labelsByIssueId,
        catalogByCompanyId: labelData.catalogByCompanyId,
        watchdogByIssueId: labelData.watchdogByIssueId,
        runMap,
        statsByIssueId,
        lastActivityByIssueId,
        archiveByIssueId,
        activeArchiveIds,
        inboxArchive,
        includeBlockedBy,
        blockedByMap,
        blockerAttentionByIssueId,
        reviewAttentionByIssueId,
        includeBlockedInboxAttention,
        blockedInboxAttentionByIssueId,
        includeLiveDescendantSummary,
        liveDescendantCountByIssueId,
        contextUserId,
        descriptionsDecoded: true,
      });
    },

    count: async (companyId: string, filters?: IssueFilters) => {
      if (filters?.attention === "blocked") {
        return countBlockedInboxIssues(db, companyId, filters);
      }

      const conditions = [eq(issues.companyId, companyId), visibleIssueCondition()];
      if (filters?.channelIds !== undefined) {
        if (filters.channelIds.length === 0) return 0;
        conditions.push(
          filters.channelIds.length === 1
            ? eq(issues.channelId, filters.channelIds[0]!)
            : inArray(issues.channelId, filters.channelIds),
        );
      }
      if (filters?.kvLabelFilters?.length) {
        for (const expr of filters.kvLabelFilters) {
          conditions.push(issueKvLabelFilterCondition(expr));
        }
      }
      if (filters?.readCondition) conditions.push(filters.readCondition);
      const creationCondition = creationVisibilityCondition(companyId, filters);
      if (creationCondition) conditions.push(creationCondition);
      const { scopes, condition: scopeCondition } = surfaceScopeCondition({ ...filters, companyId });
      if (scopeCondition) conditions.push(scopeCondition);
      if (!filters?.q?.trim() && !filters?.issueIds && filters?.channelIds === undefined && !scopes.includes("channel") && !scopes.includes("chat") && !filters?.parentId && !filters?.parentIds && !filters?.touchedByUserId && !filters?.unreadForUserId && !filters?.inboxArchivedByUserId) {
        conditions.push(nonIdleSlackIssueCondition());
      }
      const displayStatuses = parseStatusFilter(filters?.displayStatus);
      if (displayStatuses.length) conditions.push(inArray(issueDisplayStatusSql(), displayStatuses));
      const statuses = parseStatusFilter(filters?.status);
      if (statuses.length === 1)
        conditions.push(eq(issues.status, statuses[0]!));
      else if (statuses.length > 1)
        conditions.push(inArray(issues.status, statuses));
      const assigneeAgentFilter = parseIssueAssigneeAgentFilter(
        filters?.assigneeAgentId,
      );
      assertValidAssigneeAgentFilter(assigneeAgentFilter);
      if (assigneeAgentFilter === null) {
        conditions.push(isNull(issues.assigneeAgentId));
      } else if (assigneeAgentFilter) {
        conditions.push(eq(issues.assigneeAgentId, assigneeAgentFilter));
      }
      if (filters?.assigneeUserId)
        conditions.push(eq(issues.assigneeUserId, filters.assigneeUserId));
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
      if (filters?.parentId)
        conditions.push(eq(issues.parentId, filters.parentId));
      if (filters?.originKind)
        conditions.push(eq(issues.originKind, filters.originKind));
      if (filters?.originKindPrefix)
        conditions.push(originKindPrefixCondition(filters.originKindPrefix));
      if (filters?.originId)
        conditions.push(eq(issues.originId, filters.originId));
      if (filters?.hasPlanDocument !== undefined) {
        conditions.push(
          hasPlanDocumentCondition(companyId, filters.hasPlanDocument),
        );
      }
      if (!shouldIncludePluginOperationIssues(filters))
        conditions.push(nonPluginOperationIssueCondition());
      const [row] = await db
        .select({ count: sql<number>`count(*)` })
        .from(issues)
        .where(and(...conditions));
      return Number(row?.count ?? 0);
    },
  };
}

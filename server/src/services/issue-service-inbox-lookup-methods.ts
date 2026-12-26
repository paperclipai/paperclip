import type { Db } from "@paperclipai/db";
import type { IssueDisplayStatus } from "@paperclipai/shared";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { externalConversationStateSql } from "./slack-conversation-state.js";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { issueInboxArchives, issueReadStates, issues, labels } from "@paperclipai/db";
import type { IssueWatchdogSummary } from "@paperclipai/shared";
import { isUuidLike, normalizeIssueIdentifier as normalizeIssueReferenceIdentifier } from "@paperclipai/shared";
import { notFound } from "../errors.js";
import { insertRowsInChunks } from "./batch-insert.js";
import { visibleIssueCondition } from "./issue-visibility.js";
import { lastActivityStatsForIssues } from "./issue-blocked-inbox.js";
import type { IssueRelationSummaryMap } from "./issue-service-update-methods.js";

export type IssueWithLabels = IssueRow & {
  labels: IssueLabelRow[];
  labelIds: string[];
  watchdog?: IssueWatchdogSummary | null;
};

export type IssueLabelRow = typeof labels.$inferSelect;

export type IssueRow = typeof issues.$inferSelect & { displayStatus?: IssueDisplayStatus; externalConversationState?: "active" | "waiting" | null };

export type IssueBaseRow = Omit<IssueRow, "displayStatus" | "externalConversationState">;

export type IssueReadAccessContextRow = Pick<
  IssueRow,
  | "id"
  | "companyId"
  | "identifier"
  | "projectId"
  | "parentId"
  | "assigneeAgentId"
  | "assigneeUserId"
  | "status"
  | "updatedAt"
  | "lastStatusDecisionId"
  | "statusVersion"
  | "originKind"
  | "originId"
  | "responsibleUserId"
  | "executionPolicy"
  | "executionWorkspaceId"
  | "conversationAgentId"
  | "conversationUserId"
>;

export type IssueScheduledRetryRow = {
  runId: string;
  status: "scheduled_retry" | "queued" | "running" | "cancelled";
  agentId: string;
  agentName: string | null;
  retryOfRunId: string | null;
  scheduledRetryAt: Date | null;
  scheduledRetryAttempt: number;
  scheduledRetryReason: string | null;
  retryExhaustedReason?: string | null;
  error?: string | null;
  errorCode?: string | null;
};

export type IssueListInputRow = Omit<IssueRow, "claimTokenHash"> & {
  claimTokenHash?: unknown;
};

type Ctx = {
  activeInboxArchiveFields: (...args: any[]) => any;
  archiveInbox: (...args: any[]) => Promise<any>;
  db: Db;
  getBaseIssueByIdentifier: (identifier: string) => Promise<IssueBaseRow | null>;
  getBaseIssueByUuid: (id: string) => Promise<IssueBaseRow | null>;
  getCurrentScheduledRetryForIssue: (issueId: string, companyId: string) => Promise<IssueScheduledRetryRow | null>;
  getIssueByIdentifier: (identifier: string) => Promise<IssueWithLabels | null>;
  getIssueByUuid: (id: string) => Promise<IssueWithLabels | null>;
  getIssueReadAccessContextByIdentifier: (identifier: string) => Promise<IssueReadAccessContextRow | null>;
  getIssueReadAccessContextByUuid: (id: string) => Promise<IssueReadAccessContextRow | null>;
  getIssueRelationSummaryMap: (companyId: string, issueIds: string[], dbOrTx?: any) => Promise<Map<string, IssueRelationSummaryMap>>;
  getIssueRunPresenceContextByRef: (...args: any[]) => Promise<any>;
  getIssuesByRefsInCompany: (...args: any[]) => Promise<any>;
  inboxArchiveRowsForIssues: (...args: any[]) => Promise<any>;
  latestIssueActivityAt: (...args: any[]) => any;
  nonPluginOperationIssueCondition: (...args: any[]) => any;
  parseStatusFilter: (...args: any[]) => any;
  unreadForUserCondition: (...args: any[]) => any;
  withIssueLabels: (...args: any[]) => Promise<any>;
} & Record<string, any>;

export function createIssueInboxLookupServiceMethods(ctx: Ctx) {
  const { activeInboxArchiveFields, archiveInbox, db, getBaseIssueByIdentifier, getBaseIssueByUuid, getCurrentScheduledRetryForIssue, getIssueByIdentifier, getIssueByUuid, getIssueReadAccessContextByIdentifier, getIssueReadAccessContextByUuid, getIssueRelationSummaryMap, getIssueRunPresenceContextByRef, getIssuesByRefsInCompany, inboxArchiveRowsForIssues, latestIssueActivityAt, nonPluginOperationIssueCondition, parseStatusFilter, unreadForUserCondition, withIssueLabels } = ctx;
  const service: any = new Proxy({}, { get: (_target, prop) => {
    const target: any = ctx.getService();
    const value = target[prop];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return {
    countUnreadTouchedByUser: async (
      companyId: string,
      userId: string,
      status?: string | readonly string[],
    ) => {
      const conditions = [
        eq(issues.companyId, companyId),
        visibleIssueCondition(),
        nonPluginOperationIssueCondition(),
        unreadForUserCondition(companyId, userId),
      ];
      const statuses = parseStatusFilter(status);
      if (statuses.length === 1) {
        conditions.push(eq(issues.status, statuses[0]));
      } else if (statuses.length > 1) {
        conditions.push(inArray(issues.status, statuses));
      }
      const [row] = await db
        .select({ count: sql<number>`count(*)` })
        .from(issues)
        .where(and(...conditions));
      return Number(row?.count ?? 0);
    },

    markRead: async (
      companyId: string,
      issueId: string,
      userId: string,
      readAt: Date | SQL = new Date(),
    ) => {
      const now = new Date();
      const [row] = await db
        .insert(issueReadStates)
        .values({
          companyId,
          issueId,
          userId,
          lastReadAt: readAt,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [
            issueReadStates.companyId,
            issueReadStates.issueId,
            issueReadStates.userId,
          ],
          set: {
            lastReadAt: sql`greatest(${issueReadStates.lastReadAt}, excluded.last_read_at)`,
            updatedAt: now,
          },
        })
        .returning();
      return row;
    },

    markUnread: async (companyId: string, issueId: string, userId: string) => {
      const deleted = await db
        .delete(issueReadStates)
        .where(
          and(
            eq(issueReadStates.companyId, companyId),
            eq(issueReadStates.issueId, issueId),
            eq(issueReadStates.userId, userId),
          ),
        )
        .returning();
      return deleted.length > 0;
    },

    archiveInbox,

    /**
     * Seed inbox archives for a batch of freshly imported issues so a company
     * import does not flood the importing user's inbox. Imported issues are
     * historical work, not new inbox items, but the inbox "mine" query surfaces
     * every touched-and-not-archived issue; a 1000-task import would otherwise
     * bury the inbox. Seeding a per-user inbox archive keeps them hidden via
     * `inboxVisibleForUserCondition`, while genuine new activity on an imported
     * issue still resurfaces it. This runs only on import (mirroring how
     * `pauseAutomations` threads an import-only suppression) and never touches
     * normal issue creation. Rows carry the same "user"-attributed shape a
     * manual inbox archive writes, batched to stay under Postgres bind limits.
     */
    archiveImportedInbox: async (
      companyId: string,
      issueIds: string[],
      userId: string,
      archivedAt: Date = new Date(),
    ): Promise<void> => {
      if (issueIds.length === 0) return;
      const now = new Date();
      const rows = issueIds.map((issueId) => ({
        companyId,
        issueId,
        userId,
        archivedByActorType: "user" as const,
        archivedByAgentId: null,
        archivedByRunId: null,
        archivedAt,
        createdAt: now,
        updatedAt: now,
      }));
      await insertRowsInChunks(db, issueInboxArchives, rows);
    },

    unarchiveInbox: async (
      companyId: string,
      issueId: string,
      userId: string,
    ) => {
      const [row] = await db
        .delete(issueInboxArchives)
        .where(
          and(
            eq(issueInboxArchives.companyId, companyId),
            eq(issueInboxArchives.issueId, issueId),
            eq(issueInboxArchives.userId, userId),
          ),
        )
        .returning();
      return row ?? null;
    },

    getActiveInboxArchiveFields: async (
      issue: Pick<IssueRow, "id" | "companyId" | "updatedAt">,
      userId: string,
    ) => {
      const [archive] = await inboxArchiveRowsForIssues(db, issue.companyId, userId, [issue.id]);
      if (!archive) return activeInboxArchiveFields(archive, issue.updatedAt);
      const [activity] = await lastActivityStatsForIssues(db, issue.companyId, [issue.id]);
      const lastActivityAt =
        latestIssueActivityAt(
          issue.updatedAt,
          activity?.latestCommentAt ?? null,
          activity?.latestLogAt ?? null,
        ) ?? issue.updatedAt;
      return activeInboxArchiveFields(archive, lastActivityAt);
    },

    /**
     * Walk the full parent chain from `parentIssueId` (inclusive) looking for
     * a still-open ancestor created by `agentId`. Used to refuse agent
     * delegation cycles: an agent assigning a new child to the agent that
     * created an open ancestor is handing the same work back to its own
     * delegator (A→B→A hot-potato). One recursive query covers the entire
     * chain regardless of depth; `UNION` (not `UNION ALL`) deduplicates
     * revisited rows, so a parent graph corrupted into a loop terminates
     * instead of recursing forever.
     */
    findOpenAncestorCreatedByAgent: async (
      parentIssueId: string,
      agentId: string,
    ): Promise<{
      id: string;
      identifier: string | null;
      parentId: string | null;
      createdByAgentId: string | null;
      status: string;
    } | null> => {
      const rows = await db.execute(sql`
        WITH RECURSIVE ancestors(id, parent_id) AS (
          SELECT id, parent_id FROM issues WHERE id = ${parentIssueId}
          UNION
          SELECT parent.id, parent.parent_id
          FROM issues parent
          JOIN ancestors ON parent.id = ancestors.parent_id
        )
        SELECT i.id, i.identifier, i.parent_id, i.created_by_agent_id, i.status
        FROM issues i
        JOIN ancestors a ON a.id = i.id
        WHERE i.created_by_agent_id = ${agentId}
          AND i.status NOT IN ('done', 'cancelled')
        LIMIT 1
      `);
      const first = (Array.isArray(rows) ? rows[0] : null) as Record<
        string,
        unknown
      > | null;
      if (!first) return null;
      return {
        id: String(first.id),
        identifier:
          typeof first.identifier === "string" ? first.identifier : null,
        parentId: typeof first.parent_id === "string" ? first.parent_id : null,
        createdByAgentId:
          typeof first.created_by_agent_id === "string"
            ? first.created_by_agent_id
            : null,
        status: String(first.status),
      };
    },

    getById: async (raw: string) => {
      const id = raw.trim();
      const identifier = normalizeIssueReferenceIdentifier(id);
      if (identifier) {
        return getIssueByIdentifier(identifier);
      }
      if (!isUuidLike(id)) {
        return null;
      }
      return getIssueByUuid(id);
    },

    getBaseById: async (raw: string) => {
      const id = raw.trim();
      const identifier = normalizeIssueReferenceIdentifier(id);
      if (identifier) {
        return getBaseIssueByIdentifier(identifier);
      }
      if (!isUuidLike(id)) {
        return null;
      }
      return getBaseIssueByUuid(id);
    },

    getExternalConversationStateById: async (id: string) =>
      retryIdempotentDatabaseOperation(() => db
        .select({
          externalConversationState: externalConversationStateSql(),
        })
        .from(issues)
        .where(eq(issues.id, id))
        .then((rows) => rows[0]?.externalConversationState ?? null)),

    getReadAccessContextById: async (raw: string) => {
      const id = raw.trim();
      const identifier = normalizeIssueReferenceIdentifier(id);
      if (identifier) {
        return getIssueReadAccessContextByIdentifier(identifier);
      }
      if (!isUuidLike(id)) {
        return null;
      }
      return getIssueReadAccessContextByUuid(id);
    },

    getRunPresenceContextByRef: async (raw: string) => getIssueRunPresenceContextByRef(raw),

    getByRefsInCompany: async (companyId: string, refs: readonly string[]) =>
      getIssuesByRefsInCompany(companyId, refs),

    enrichIssueWithLabels: async <T extends IssueListInputRow>(row: T) => {
      const [enriched] = await withIssueLabels(db, [row]);
      return enriched as T & Pick<IssueWithLabels, "kvLabels" | "labels" | "labelIds" | "watchdog">;
    },

    getByIdForUpdate: async (id: string, dbOrTx: any) => {
      return dbOrTx
        .select()
        .from(issues)
        .where(eq(issues.id, id))
        .for("update")
        .then((rows: Array<typeof issues.$inferSelect>) => rows[0] ?? null);
    },

    getByIdentifier: async (identifier: string) => {
      return getIssueByIdentifier(identifier);
    },

    getCurrentScheduledRetry: async (issueId: string, known?: { companyId: string }) => {
      const issue = known ? { id: issueId, companyId: known.companyId } : await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) throw notFound("Issue not found");
      return getCurrentScheduledRetryForIssue(issue.id, issue.companyId);
    },

    getRelationSummaries: async (issueId: string, known?: { companyId: string }) => {
      const issue = known ? { id: issueId, companyId: known.companyId } : await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      if (!issue) throw notFound("Issue not found");
      const relations = await getIssueRelationSummaryMap(
        issue.companyId,
        [issueId],
        db,
      );
      return relations.get(issueId) ?? { blockedBy: [], blocks: [] };
    },
  };
}

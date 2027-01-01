import { and, desc, eq, inArray, isNull, not, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, approvals, chatShareRecipients, directChatMessages, directChats, heartbeatRuns, inboxDismissals } from "@paperclipai/db";
import type { SidebarBadges } from "@paperclipai/shared";
import { authorizationService, type AuthorizationActor } from "./authorization.js";
import { getHeartbeatRunReadDecisions } from "./heartbeat-run-privacy.js";

const ACTIONABLE_APPROVAL_STATUSES = ["pending", "revision_requested"];

function normalizeTimestamp(value: Date | string | null | undefined): number {
  if (!value) return 0;
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) ? timestamp : 0;
}

export function isSidebarBadgeItemDismissed(
  dismissedAtByKey: ReadonlyMap<string, number>,
  itemKey: string,
  activityAt: Date | string | null | undefined,
): boolean {
  const dismissedAt = dismissedAtByKey.get(itemKey);
  if (dismissedAt == null) return false;
  return dismissedAt >= normalizeTimestamp(activityAt);
}

export function countUndismissedSidebarJoinRequests(
  rows: ReadonlyArray<{ id: string; updatedAt: Date | string | null; createdAt: Date | string }>,
  dismissedAtByKey: ReadonlyMap<string, number>,
): number {
  return rows.filter(
    (row) => !isSidebarBadgeItemDismissed(dismissedAtByKey, `join:${row.id}`, row.updatedAt ?? row.createdAt),
  ).length;
}

const UNREAD_CHAT_SHARE_LIMIT = 100;

export type SidebarUnreadChatShare = { shareId: string; createdAt: Date | string };

/**
 * Unread shares sent to this user, newest first. This reads recipient rows
 * only: unlike the received-shares list it does not check that the user can
 * still open each source task, so the badge can briefly count a share the list
 * hides after the user loses access to its task. That keeps the badge to one
 * indexed statement.
 *
 * `hiddenShareIds` are the shares the user has archived or snoozed, read from
 * the dismissals the route already holds. They are left out in the statement,
 * before the limit, so hidden shares never push a live one out of the count.
 * The ids are compared as UUIDs, bound as one array parameter, so the
 * recipient index serves the statement and its size does not grow.
 */
export function loadUnreadSidebarChatShares(
  db: Db,
  companyId: string,
  userId: string,
  hiddenShareIds: readonly string[] = [],
): Promise<SidebarUnreadChatShare[]> {
  return db
    .select({ shareId: chatShareRecipients.shareId, createdAt: chatShareRecipients.createdAt })
    .from(chatShareRecipients)
    .where(
      and(
        eq(chatShareRecipients.companyId, companyId),
        eq(chatShareRecipients.subjectType, "user"),
        eq(chatShareRecipients.subjectId, userId),
        isNull(chatShareRecipients.readAt),
        // One array parameter, however many shares the user has archived.
        hiddenShareIds.length
          ? sql`${chatShareRecipients.shareId} <> all(${sql.param([...hiddenShareIds])}::uuid[])`
          : undefined,
      ),
    )
    .orderBy(desc(chatShareRecipients.createdAt))
    .limit(UNREAD_CHAT_SHARE_LIMIT);
}

const SHARE_KEY_RE = /^share:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * The shares a set of dismissals hides. A share's time never changes after it
 * arrives, so any dismissal the route holds for it (an archive, or a snooze
 * that has not ended; ended snoozes are not in the set) hides it.
 */
export function hiddenSidebarChatShareIds(dismissedAtByKey: ReadonlyMap<string, number>): string[] {
  const ids: string[] = [];
  for (const key of dismissedAtByKey.keys()) {
    const match = SHARE_KEY_RE.exec(key);
    if (match) ids.push(match[1]!);
  }
  return ids;
}

export function countUndismissedSidebarChatShares(
  rows: ReadonlyArray<SidebarUnreadChatShare>,
  dismissedAtByKey: ReadonlyMap<string, number>,
): number {
  return rows.filter(
    (row) => !isSidebarBadgeItemDismissed(dismissedAtByKey, `share:${row.shareId}`, row.createdAt),
  ).length;
}

export type SidebarUnreadDirectChat = { userId: string; latestAt: Date | string };

const UNREAD_DIRECT_CHAT_LIMIT = 100;

/**
 * The people whose conversation with this user holds a text message the user
 * has not read, with the time of the newest one, newest first. Shares in a
 * conversation are not counted here: each has its own Inbox row.
 *
 * A conversation archived since its newest unread message, or snoozed until a
 * time still ahead, is left out in the statement, before the limit, so hidden
 * rows never push a live one out of the count.
 */
export function loadUnreadSidebarDirectChats(
  db: Db,
  companyId: string,
  userId: string,
): Promise<SidebarUnreadDirectChat[]> {
  const otherUserId = sql<string>`case when ${directChats.userLowId} = ${userId} then ${directChats.userHighId} else ${directChats.userLowId} end`;
  const latestAt = sql<Date | string>`max(${directChatMessages.createdAt})`;
  return db
    .select({ userId: otherUserId, latestAt })
    .from(directChats)
    .innerJoin(directChatMessages, eq(directChatMessages.chatId, directChats.id))
    .leftJoin(
      inboxDismissals,
      and(
        eq(inboxDismissals.companyId, companyId),
        eq(inboxDismissals.userId, userId),
        sql`${inboxDismissals.itemKey} = 'dm:' || ${otherUserId}`,
      ),
    )
    .where(
      and(
        eq(directChats.companyId, companyId),
        or(eq(directChats.userLowId, userId), eq(directChats.userHighId, userId)),
        sql`${directChatMessages.authorUserId} <> ${userId}`,
        sql`${directChatMessages.body} is not null`,
        sql`${directChatMessages.createdAt} > coalesce(case when ${directChats.userLowId} = ${userId} then ${directChats.userLowLastReadAt} else ${directChats.userHighLastReadAt} end, '-infinity'::timestamptz)`,
      ),
    )
    .groupBy(directChats.id, inboxDismissals.kind, inboxDismissals.dismissedAt, inboxDismissals.snoozedUntil)
    // The same rule the route applies to the other kinds: an archive hides the
    // row until a newer message, a snooze hides it only until it ends.
    .having(sql`${inboxDismissals.dismissedAt} is null or case when ${inboxDismissals.kind} = 'snooze'
      then ${inboxDismissals.snoozedUntil} is null or ${inboxDismissals.snoozedUntil} <= now()
      else ${latestAt} > ${inboxDismissals.dismissedAt} end`)
    .orderBy(desc(latestAt))
    .limit(UNREAD_DIRECT_CHAT_LIMIT);
}

export function countUndismissedSidebarDirectChats(
  rows: ReadonlyArray<SidebarUnreadDirectChat>,
  dismissedAtByKey: ReadonlyMap<string, number>,
): number {
  return rows.filter((row) => !isSidebarBadgeItemDismissed(dismissedAtByKey, `dm:${row.userId}`, row.latestAt)).length;
}

async function loadFailureCandidates(
  db: Db,
  companyId: string,
  currentUserId: string | null | undefined,
) {
  if (currentUserId !== undefined && !currentUserId) return [];

  // Literal LIMIT 200 lets PostgreSQL's generic_plan (when DATABASE_PREPARED_STATEMENTS=true)
  // prove the 200-row cap and choose an early-stopping backward index scan on
  // heartbeat_runs (company_id, created_at DESC) instead of estimating 10% of the table.
  const recentRuns = db
    .select({
      id: heartbeatRuns.id,
      agentId: heartbeatRuns.agentId,
      scopeKind: heartbeatRuns.scopeKind,
      issueId: heartbeatRuns.issueId,
      status: heartbeatRuns.status,
      responsibleUserId: heartbeatRuns.responsibleUserId,
      createdAt: heartbeatRuns.createdAt,
    })
    .from(heartbeatRuns)
    .innerJoin(agents, eq(heartbeatRuns.agentId, agents.id))
    .where(
      and(
        eq(heartbeatRuns.companyId, companyId),
        eq(agents.companyId, companyId),
        not(eq(agents.status, "terminated")),
      ),
    )
    .orderBy(desc(heartbeatRuns.createdAt))
    .limit(sql.raw("200") as unknown as number)
    .as("recent_runs");

  const latestRuns = db
    .selectDistinctOn([recentRuns.agentId], {
      id: recentRuns.id,
      scopeKind: recentRuns.scopeKind,
      issueId: recentRuns.issueId,
      status: recentRuns.status,
      responsibleUserId: recentRuns.responsibleUserId,
      createdAt: recentRuns.createdAt,
    })
    .from(recentRuns)
    .orderBy(recentRuns.agentId, desc(recentRuns.createdAt), desc(recentRuns.id))
    .as("latest_runs");

  const mineCondition = currentUserId === undefined
    ? undefined
    : currentUserId === "local-board"
      ? or(
          eq(latestRuns.responsibleUserId, "local-board"),
          isNull(latestRuns.responsibleUserId),
          eq(latestRuns.responsibleUserId, ""),
        )
      : eq(latestRuns.responsibleUserId, currentUserId);

  return db
    .select({
      id: latestRuns.id,
      scopeKind: latestRuns.scopeKind,
      issueId: latestRuns.issueId,
      createdAt: latestRuns.createdAt,
    })
    .from(latestRuns)
    .where(
      and(
        inArray(latestRuns.status, ["failed", "timed_out"]),
        mineCondition,
      ),
    );
}

export function sidebarBadgeService(db: Db) {
  const authorization = authorizationService(db);
  return {
    get: async (
      companyId: string,
      extra?: {
        currentUserId?: string | null;
        dismissals?: ReadonlyMap<string, number>;
        joinRequests?: Array<{ id: string; updatedAt: Date | string | null; createdAt: Date | string }>;
        unreadTouchedIssues?: number;
        /** Unread received shares; leave undefined when Chat sharing is off. */
        unreadChatShares?: ReadonlyArray<SidebarUnreadChatShare>;
        unreadDirectChats?: ReadonlyArray<SidebarUnreadDirectChat>;
        approvalReadCondition?: SQL<boolean>;
        actor?: AuthorizationActor;
        verifiedCompanyScopeReadId?: string;
        promises?: {
          dismissals?: Promise<ReadonlyMap<string, number>>;
          joinRequests?: Promise<Array<{ id: string; updatedAt: Date | string | null; createdAt: Date | string }>>;
          unreadTouchedIssues?: Promise<number>;
          approvalReadCondition?: Promise<SQL<boolean>>;
        };
      },
    ): Promise<SidebarBadges> => {
      const dismissalsPromise = extra?.promises?.dismissals ?? Promise.resolve(extra?.dismissals ?? new Map<string, number>());
      const approvalReadConditionPromise = extra?.promises?.approvalReadCondition ?? Promise.resolve(extra?.approvalReadCondition);
      const joinRequestsInputPromise = extra?.promises?.joinRequests ?? Promise.resolve(extra?.joinRequests ?? []);
      const unreadTouchedIssuesPromise = extra?.promises?.unreadTouchedIssues ?? Promise.resolve(extra?.unreadTouchedIssues ?? 0);

      const approvalRowsPromise = approvalReadConditionPromise.then((approvalReadCondition) =>
        db
          .select({ id: approvals.id, updatedAt: approvals.updatedAt })
          .from(approvals)
          .where(
            and(
              eq(approvals.companyId, companyId),
              inArray(approvals.status, ACTIONABLE_APPROVAL_STATUSES),
              approvalReadCondition,
            ),
          ),
      );

      const candidatesPromise = loadFailureCandidates(db, companyId, extra?.currentUserId);

      const [approvalRows, candidates, dismissals, joinRequestRows, unreadTouchedIssues] = await Promise.all([
        approvalRowsPromise,
        candidatesPromise,
        dismissalsPromise,
        joinRequestsInputPromise,
        unreadTouchedIssuesPromise,
      ]);

      const actionableApprovals = approvalRows.filter(
        (row) => !isSidebarBadgeItemDismissed(dismissals, `approval:${row.id}`, row.updatedAt),
      ).length;

      const failures = candidates.filter(
        (row) => !isSidebarBadgeItemDismissed(dismissals, `run:${row.id}`, row.createdAt),
      );
      const failedRuns =
        failures.length === 0
          ? 0
          : extra?.actor
            ? (
              await getHeartbeatRunReadDecisions(
                db,
                authorization,
                extra.actor,
                failures.map((row) => ({ ...row, companyId })),
                extra.verifiedCompanyScopeReadId
                  ? { verifiedCompanyScopeReadId: extra.verifiedCompanyScopeReadId }
                  : undefined,
              )
            ).filter(Boolean).length
            : failures.length;

      const joinRequests = countUndismissedSidebarJoinRequests(joinRequestRows, dismissals);

      const chatShares = extra?.unreadChatShares
        ? countUndismissedSidebarChatShares(extra.unreadChatShares, dismissals)
        : undefined;

      const directChatCount = extra?.unreadDirectChats
        ? countUndismissedSidebarDirectChats(extra.unreadDirectChats, dismissals)
        : undefined;

      return {
        inbox: actionableApprovals + failedRuns + joinRequests + unreadTouchedIssues + (chatShares ?? 0) + (directChatCount ?? 0),
        approvals: actionableApprovals,
        failedRuns,
        joinRequests,
        ...(chatShares === undefined ? {} : { chatShares }),
        ...(directChatCount === undefined ? {} : { directChats: directChatCount }),
      };
    },
  };
}

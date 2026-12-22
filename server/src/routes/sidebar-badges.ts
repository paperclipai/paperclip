import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { inboxDismissals, joinRequests } from "@paperclipai/db";
import {
  countUndismissedSidebarJoinRequests,
  sidebarBadgeService,
} from "../services/sidebar-badges.js";
import { accessService } from "../services/access.js";
import { collapseDuplicatePendingHumanJoinRequests } from "../lib/join-request-dedupe.js";
import { assertCompanyAccess } from "./authz.js";
import { issueService } from "../services/issues.js";
import { approvalReadSqlCondition, issueReadSqlCondition } from "../services/authorization.js";

function buildDismissedAtByKey(
  dismissals: Array<{ itemKey: string; kind: string; dismissedAt: Date | string; snoozedUntil: Date | string | null }>,
): Map<string, number> {
  const now = Date.now();
  const entries: Array<[string, number]> = [];
  for (const dismissal of dismissals) {
    if (dismissal.kind === "snooze") {
      const snoozedUntil = dismissal.snoozedUntil ? new Date(dismissal.snoozedUntil).getTime() : 0;
      if (Number.isFinite(snoozedUntil) && snoozedUntil > now) entries.push([dismissal.itemKey, Number.MAX_SAFE_INTEGER]);
      continue;
    }
    entries.push([dismissal.itemKey, new Date(dismissal.dismissedAt).getTime()]);
  }
  return new Map(entries);
}

const EMPTY_SIDEBAR_BADGES_RESPONSE = {
  inbox: 0,
  approvals: 0,
  failedRuns: 0,
  joinRequests: 0,
  unreadIssueIds: [] as string[],
};

export function sidebarBadgeRoutes(db: Db) {
  const router = Router();
  const svc = sidebarBadgeService(db);
  const access = accessService(db);
  const issues = issueService(db);

  function canActorApproveJoins(req: Request, companyId: string): Promise<boolean> {
    if (req.actor.type === "board") {
      if (req.actor.source === "local_implicit" || Boolean(req.actor.isInstanceAdmin)) {
        return Promise.resolve(true);
      }
      return access.canUser(companyId, req.actor.userId, "joins:approve");
    }
    if (req.actor.type === "agent" && req.actor.agentId) {
      return access.hasPermission(companyId, "agent", req.actor.agentId, "joins:approve");
    }
    return Promise.resolve(false);
  }

  async function loadVisibleJoinRequests(companyId: string) {
    const rows = await db
      .select({
        id: joinRequests.id,
        requestType: joinRequests.requestType,
        status: joinRequests.status,
        requestingUserId: joinRequests.requestingUserId,
        requestEmailSnapshot: joinRequests.requestEmailSnapshot,
        updatedAt: joinRequests.updatedAt,
        createdAt: joinRequests.createdAt,
      })
      .from(joinRequests)
      .where(and(eq(joinRequests.companyId, companyId), eq(joinRequests.status, "pending_approval")));
    return collapseDuplicatePendingHumanJoinRequests(rows).map(({ id, updatedAt, createdAt }) => ({
      id,
      updatedAt,
      createdAt,
    }));
  }

  async function loadDismissedAtByKey(companyId: string, userId: string, itemKeys?: string[]) {
    const predicates = [
      eq(inboxDismissals.companyId, companyId),
      eq(inboxDismissals.userId, userId),
    ];
    if (itemKeys && itemKeys.length > 0) {
      predicates.push(inArray(inboxDismissals.itemKey, itemKeys));
    }
    const rows = await db
      .select({
        itemKey: inboxDismissals.itemKey,
        kind: inboxDismissals.kind,
        dismissedAt: inboxDismissals.dismissedAt,
        snoozedUntil: inboxDismissals.snoozedUntil,
      })
      .from(inboxDismissals)
      .where(and(...predicates));
    return buildDismissedAtByKey(rows);
  }

  async function loadVisibleJoinRequestsWithDismissals(companyId: string, userId: string | null) {
    if (!userId) {
      const visibleJoinRequests = await loadVisibleJoinRequests(companyId);
      return { visibleJoinRequests, dismissedAtByKey: new Map<string, number>() };
    }
    const rows = await db
      .select({
        id: joinRequests.id,
        requestType: joinRequests.requestType,
        status: joinRequests.status,
        requestingUserId: joinRequests.requestingUserId,
        requestEmailSnapshot: joinRequests.requestEmailSnapshot,
        updatedAt: joinRequests.updatedAt,
        createdAt: joinRequests.createdAt,
        dismissalItemKey: inboxDismissals.itemKey,
        dismissalKind: inboxDismissals.kind,
        dismissedAt: inboxDismissals.dismissedAt,
        snoozedUntil: inboxDismissals.snoozedUntil,
      })
      .from(joinRequests)
      .leftJoin(
        inboxDismissals,
        and(
          eq(inboxDismissals.companyId, joinRequests.companyId),
          eq(inboxDismissals.userId, userId),
          eq(inboxDismissals.itemKey, sql`'join:' || ${joinRequests.id}::text`),
        ),
      )
      .where(and(eq(joinRequests.companyId, companyId), eq(joinRequests.status, "pending_approval")));

    const deduped = collapseDuplicatePendingHumanJoinRequests(rows);
    const visibleJoinRequests = deduped.map(({ id, updatedAt, createdAt }) => ({
      id,
      updatedAt,
      createdAt,
    }));
    const dismissals = deduped.flatMap((row) =>
      row.dismissalItemKey && row.dismissalKind && row.dismissedAt
        ? [{
            itemKey: row.dismissalItemKey,
            kind: row.dismissalKind,
            dismissedAt: row.dismissedAt,
            snoozedUntil: row.snoozedUntil,
          }]
        : [],
    );
    return {
      visibleJoinRequests,
      dismissedAtByKey: buildDismissedAtByKey(dismissals),
    };
  }

  router.get("/companies/:companyId/sidebar-badges", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);

    const rawScope = req.query.scope;
    const scope = rawScope === undefined ? "all" : rawScope;
    if (scope !== "all" && scope !== "joins") {
      res.status(400).json({ error: "Invalid sidebar-badges scope" });
      return;
    }

    if (scope === "joins") {
      if (req.actor.type !== "board" && !(req.actor.type === "agent" && req.actor.agentId)) {
        res.json(EMPTY_SIDEBAR_BADGES_RESPONSE);
        return;
      }

      const boardUserId = req.actor.type === "board" ? req.actor.userId ?? null : null;
      const [canApproveJoins, joinData] = await Promise.all([
        canActorApproveJoins(req, companyId),
        loadVisibleJoinRequestsWithDismissals(companyId, boardUserId),
      ]);
      if (!canApproveJoins || joinData.visibleJoinRequests.length === 0) {
        res.json(EMPTY_SIDEBAR_BADGES_RESPONSE);
        return;
      }

      const joinRequestsCount = countUndismissedSidebarJoinRequests(
        joinData.visibleJoinRequests,
        joinData.dismissedAtByKey,
      );
      res.json({
        inbox: joinRequestsCount,
        approvals: 0,
        failedRuns: 0,
        joinRequests: joinRequestsCount,
        unreadIssueIds: [],
      });
      return;
    }

    // Overlap independent route preloads in two waves of <= 3 concurrent DB queries
    // so full badge refreshes do not saturate small Cloud connection pools.
    const [visibleJoinRequests, dismissedAtByKey, readConditions] = await Promise.all([
      canActorApproveJoins(req, companyId).then((canApproveJoins) =>
        canApproveJoins ? loadVisibleJoinRequests(companyId) : [],
      ),
      req.actor.type === "board" && req.actor.userId
        ? loadDismissedAtByKey(companyId, req.actor.userId)
        : Promise.resolve(new Map<string, number>()),
      (async () => {
        const issueReadCondition = await issueReadSqlCondition(db, req.actor);
        const approvalReadCondition = await approvalReadSqlCondition(db, req.actor);
        return { issueReadCondition, approvalReadCondition };
      })(),
    ]);

    const currentUserId = req.actor.type === "board" ? req.actor.userId ?? null : null;
    const unreadIssueIdsPromise = currentUserId
      ? issues.unreadInboxIssueIds(companyId, currentUserId, readConditions.issueReadCondition)
      : Promise.resolve<string[]>([]);

    const [badges, unreadIssueIds] = await Promise.all([
      svc.get(companyId, {
        currentUserId: req.actor.type === "board"
          ? req.actor.userId ?? null
          : req.actor.onBehalfOfUserId ?? null,
        actor: req.actor,
        verifiedCompanyScopeReadId: companyId,
        dismissals: dismissedAtByKey,
        joinRequests: visibleJoinRequests,
        approvalReadCondition: readConditions.approvalReadCondition,
        promises: {
          unreadTouchedIssues: unreadIssueIdsPromise.then((ids) => ids.length),
        },
      }),
      unreadIssueIdsPromise,
    ]);

    res.json({ ...badges, unreadIssueIds });
  });

  return router;
}

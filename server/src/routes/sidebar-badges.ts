import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { inboxDismissals, joinRequests } from "@paperclipai/db";
import { sidebarBadgeService } from "../services/sidebar-badges.js";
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

export function sidebarBadgeRoutes(db: Db) {
  const router = Router();
  const svc = sidebarBadgeService(db);
  const access = accessService(db);
  const issues = issueService(db);

  router.get("/companies/:companyId/sidebar-badges", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);

    const canApproveJoinsPromise =
      req.actor.type === "board"
        ? req.actor.source === "local_implicit" || Boolean(req.actor.isInstanceAdmin)
          ? Promise.resolve(true)
          : access.canUser(companyId, req.actor.userId, "joins:approve")
        : req.actor.type === "agent" && req.actor.agentId
          ? access.hasPermission(companyId, "agent", req.actor.agentId, "joins:approve")
          : Promise.resolve(false);

    const visibleJoinRequestsPromise = canApproveJoinsPromise.then(async (canApproveJoins) => {
      if (!canApproveJoins) return [];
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
    });

    const dismissedAtByKeyPromise =
      req.actor.type === "board" && req.actor.userId
        ? db
          .select({
            itemKey: inboxDismissals.itemKey,
            kind: inboxDismissals.kind,
            dismissedAt: inboxDismissals.dismissedAt,
            snoozedUntil: inboxDismissals.snoozedUntil,
          })
          .from(inboxDismissals)
          .where(and(eq(inboxDismissals.companyId, companyId), eq(inboxDismissals.userId, req.actor.userId)))
          .then(buildDismissedAtByKey)
        : Promise.resolve(new Map<string, number>());

    const currentUserId = req.actor.type === "board" ? req.actor.userId ?? null : null;
    const issueReadConditionPromise = issueReadSqlCondition(db, req.actor);
    const unreadIssueIdsPromise = currentUserId
      ? issueReadConditionPromise.then((readCondition) =>
        issues.unreadInboxIssueIds(companyId, currentUserId, readCondition),
      )
      : Promise.resolve<string[]>([]);
    const approvalReadConditionPromise = issueReadConditionPromise.then(() =>
      approvalReadSqlCondition(db, req.actor),
    );

    const [badges, unreadIssueIds] = await Promise.all([
      svc.get(companyId, {
        currentUserId: req.actor.type === "board"
          ? req.actor.userId ?? null
          : req.actor.onBehalfOfUserId ?? null,
        actor: req.actor,
        verifiedCompanyScopeReadId: companyId,
        promises: {
          dismissals: dismissedAtByKeyPromise,
          joinRequests: visibleJoinRequestsPromise,
          unreadTouchedIssues: unreadIssueIdsPromise.then((ids) => ids.length),
          approvalReadCondition: approvalReadConditionPromise,
        },
      }),
      unreadIssueIdsPromise,
    ]);

    res.json({ ...badges, unreadIssueIds });
  });

  return router;
}

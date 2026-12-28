import { createHash } from "node:crypto";
import { types as utilTypes } from "node:util";
import { Router, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  agents,
  approvals,
  authUsers,
  channelAccessMembers,
  channels,
  chatShareRecipients,
  chatShares,
  companies,
  directChatMessages,
  directChats,
  companyMemberships,
  heartbeatRunEvents,
  heartbeatRuns,
  inboxDismissals,
  instanceUserRoles,
  issueAccessGrants,
  issueApprovals,
  issueComments,
  issueReadStates,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issues,
  joinRequests,
  principalPermissionGrants,
  projectAccessMembers,
  projects,
  userInboxAgentPolicies,
} from "@paperclipai/db";
import {
  countUndismissedSidebarJoinRequests,
  hiddenSidebarChatShareIds,
  loadUnreadSidebarChatShares,
  loadUnreadSidebarDirectChats,
  sidebarBadgeService,
} from "../services/sidebar-badges.js";
import { accessService } from "../services/access.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { collapseDuplicatePendingHumanJoinRequests } from "../lib/join-request-dedupe.js";
import { assertCompanyAccess } from "./authz.js";
import { issueService } from "../services/issues.js";
import { approvalReadSqlCondition, issueReadSqlCondition } from "../services/authorization.js";
import { buildAttentionSummaryCacheKey } from "../services/attention-summary-cache.js";
import {
  cacheInvalidationBus,
  installDrizzleTableSettlementHooks,
} from "../services/cache-invalidation-bus.js";
import {
  subscribeAllCompanyLiveEvents,
  subscribeCompanyResyncSignals,
  subscribeGlobalLiveEvents,
} from "../services/live-events.js";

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

type SidebarBadgePayload = {
  inbox: number;
  approvals: number;
  failedRuns: number;
  joinRequests: number;
  /** Present only while Chat sharing is on, so the payload is unchanged when it is off. */
  chatShares?: number;
  directChats?: number;
  unreadIssueIds: string[];
};

type SidebarBadgeComputedResponse = {
  body: SidebarBadgePayload;
  etag: string;
};

type SidebarBadgeInflightEntry = {
  globalEpoch: number;
  companyEpoch: number;
  promise: Promise<SidebarBadgeComputedResponse>;
};

const MAX_TRACKED_COMPANY_EPOCHS = 1024;
const SIDEBAR_BADGE_WATCHED_TABLES = new Set<unknown>([
  agents,
  approvals,
  authUsers,
  channelAccessMembers,
  channels,
  chatShareRecipients,
  chatShares,
  companies,
  directChatMessages,
  directChats,
  companyMemberships,
  heartbeatRunEvents,
  heartbeatRuns,
  inboxDismissals,
  instanceUserRoles,
  issueAccessGrants,
  issueApprovals,
  issueComments,
  issueReadStates,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issues,
  joinRequests,
  principalPermissionGrants,
  projectAccessMembers,
  projects,
  userInboxAgentPolicies,
]);

const sidebarBadgeInflightByDb = new WeakMap<object, Map<string, SidebarBadgeInflightEntry>>();
const hookedSidebarBadgeDbs = new WeakSet<object>();
const hookedSidebarBadgeExecuteDbs = new WeakSet<object>();
const sidebarBadgeCompanyEpochs = new Map<string, number>();
let sidebarBadgeGlobalEpoch = 0;

function advanceSidebarBadgeEpoch(companyId?: string | null): void {
  if (companyId && companyId !== "*") {
    if (!sidebarBadgeCompanyEpochs.has(companyId) && sidebarBadgeCompanyEpochs.size >= MAX_TRACKED_COMPANY_EPOCHS) {
      sidebarBadgeCompanyEpochs.clear();
      sidebarBadgeGlobalEpoch += 1;
      return;
    }
    sidebarBadgeCompanyEpochs.set(companyId, (sidebarBadgeCompanyEpochs.get(companyId) ?? 0) + 1);
    return;
  }
  sidebarBadgeGlobalEpoch += 1;
}

function currentSidebarBadgeCompanyEpoch(companyId: string): number {
  return sidebarBadgeCompanyEpochs.get(companyId) ?? 0;
}

function sqlArgumentLooksMutating(arg: unknown): boolean {
  if (!arg) return false;
  if (typeof arg === "string") return /\b(insert|update|delete|truncate)\b/i.test(arg);
  if (typeof arg === "object" && Array.isArray((arg as { queryChunks?: unknown[] }).queryChunks)) {
    for (const chunk of (arg as { queryChunks: unknown[] }).queryChunks) {
      if (typeof chunk === "string" && /\b(insert|update|delete|truncate)\b/i.test(chunk)) return true;
      if (chunk && typeof chunk === "object" && Array.isArray((chunk as { value?: unknown[] }).value)) {
        const joined = (chunk as { value: unknown[] }).value.join("");
        if (/\b(insert|update|delete|truncate)\b/i.test(joined)) return true;
      }
    }
  }
  return false;
}

function ensureSidebarBadgeMutationHooks(db: unknown): void {
  if (!db || typeof db !== "object") return;
  installDrizzleTableSettlementHooks(db, {
    watchedTables: SIDEBAR_BADGE_WATCHED_TABLES,
    hookedDbs: hookedSidebarBadgeDbs,
    onSettled: (hint) => {
      advanceSidebarBadgeEpoch(hint.companyId);
    },
  });
  if (!hookedSidebarBadgeExecuteDbs.has(db)) {
    hookedSidebarBadgeExecuteDbs.add(db);
    const target = db as { execute?: (...args: unknown[]) => unknown };
    if (typeof target.execute === "function") {
      const origExecute = target.execute.bind(target);
      target.execute = (...args: unknown[]) => {
        const mutating = sqlArgumentLooksMutating(args[0]);
        const result = origExecute(...args);
        if (!mutating) return result;
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          return (result as Promise<unknown>).then((resolved) => {
            advanceSidebarBadgeEpoch();
            return resolved;
          });
        }
        advanceSidebarBadgeEpoch();
        return result;
      };
    }
  }
}

for (const scope of [
  "company_memberships",
  "instance_user_roles",
  "principal_permission_grants",
  "auth_users",
] as const) {
  cacheInvalidationBus.subscribe(
    scope,
    (event) => {
      advanceSidebarBadgeEpoch(event.companyId);
    },
    { includeLocal: true },
  );
}

subscribeAllCompanyLiveEvents((event) => {
  advanceSidebarBadgeEpoch(event.companyId);
});
subscribeGlobalLiveEvents(() => {
  advanceSidebarBadgeEpoch();
});
subscribeCompanyResyncSignals("*", (signal) => {
  advanceSidebarBadgeEpoch(signal.companyId);
});

function getSidebarBadgeInflightMap(db: unknown): Map<string, SidebarBadgeInflightEntry> | null {
  if (!db || typeof db !== "object" || utilTypes.isProxy(db)) return null;
  if (typeof (db as { rollback?: unknown }).rollback === "function") return null;
  ensureSidebarBadgeMutationHooks(db);
  let map = sidebarBadgeInflightByDb.get(db);
  if (!map) {
    map = new Map();
    sidebarBadgeInflightByDb.set(db, map);
  }
  return map;
}

function computeStrongJsonEtag(body: SidebarBadgePayload): string {
  const digest = createHash("sha256").update(JSON.stringify(body)).digest("base64url");
  return `"${digest}"`;
}

function requestMatchesStrongEtag(ifNoneMatchHeader: string | undefined, etag: string): boolean {
  if (!ifNoneMatchHeader) return false;
  return ifNoneMatchHeader
    .split(",")
    .map((candidate) => candidate.trim())
    .some((candidate) => candidate === "*" || candidate === etag);
}

function sendSidebarBadgeResponse(
  req: Request,
  res: Response,
  response: SidebarBadgeComputedResponse,
  cacheStatus: "miss" | "coalesced" | "bypass",
): void {
  res.setHeader("Cache-Control", "private, must-revalidate");
  res.setHeader("ETag", response.etag);
  res.setHeader("X-Paperclip-Request-Cache", cacheStatus);
  if (requestMatchesStrongEtag(req.header("if-none-match"), response.etag)) {
    res.status(304).end();
    return;
  }
  res.json(response.body);
}

export function sidebarBadgeRoutes(db: Db) {
  const router = Router();
  const svc = sidebarBadgeService(db);
  const access = accessService(db);
  const issueSvc = issueService(db);
  const instanceSettings = instanceSettingsService(db);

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

    const computePayload = async (): Promise<SidebarBadgeComputedResponse> => {
      if (scope === "joins") {
        if (req.actor.type !== "board" && !(req.actor.type === "agent" && req.actor.agentId)) {
          return {
            body: EMPTY_SIDEBAR_BADGES_RESPONSE,
            etag: computeStrongJsonEtag(EMPTY_SIDEBAR_BADGES_RESPONSE),
          };
        }

        const boardUserId = req.actor.type === "board" ? req.actor.userId ?? null : null;
        const [canApproveJoins, joinData] = await Promise.all([
          canActorApproveJoins(req, companyId),
          loadVisibleJoinRequestsWithDismissals(companyId, boardUserId),
        ]);
        if (!canApproveJoins || joinData.visibleJoinRequests.length === 0) {
          return {
            body: EMPTY_SIDEBAR_BADGES_RESPONSE,
            etag: computeStrongJsonEtag(EMPTY_SIDEBAR_BADGES_RESPONSE),
          };
        }

        const joinRequestsCount = countUndismissedSidebarJoinRequests(
          joinData.visibleJoinRequests,
          joinData.dismissedAtByKey,
        );
        const body: SidebarBadgePayload = {
          inbox: joinRequestsCount,
          approvals: 0,
          failedRuns: 0,
          joinRequests: joinRequestsCount,
          unreadIssueIds: [],
        };
        return { body, etag: computeStrongJsonEtag(body) };
      }

      // Shares are received by people. The setting comes from the instance
      // settings read-through cache, so this adds no statement once it is warm,
      // and nothing about shares is read while Chat sharing is off.
      const shareUserId = req.actor.type === "board" ? req.actor.userId ?? null : null;
      const chatSharingEnabled = shareUserId
        ? (await instanceSettings.getExperimental()).enableChatSharing === true
        : false;
      const dismissedAtByKeyPromise = req.actor.type === "board" && req.actor.userId
        ? loadDismissedAtByKey(companyId, req.actor.userId)
        : Promise.resolve(new Map<string, number>());
      // Sent after the dismissals statement returns, not beside it, so the
      // route keeps at most three statements in flight.
      const unreadChatSharesPromise = chatSharingEnabled && shareUserId
        ? dismissedAtByKeyPromise.then((dismissed) =>
          loadUnreadSidebarChatShares(db, companyId, shareUserId, hiddenSidebarChatShareIds(dismissed)))
        : Promise.resolve(undefined);
      // After the shares statement, for the same reason.
      const unreadDirectChatsPromise = chatSharingEnabled && shareUserId
        ? unreadChatSharesPromise.then(() => loadUnreadSidebarDirectChats(db, companyId, shareUserId))
        : Promise.resolve(undefined);

      const [visibleJoinRequests, dismissedAtByKey, unreadChatShares, unreadDirectChats, readConditions] = await Promise.all([
        canActorApproveJoins(req, companyId).then((canApproveJoins) =>
          canApproveJoins ? loadVisibleJoinRequests(companyId) : [],
        ),
        dismissedAtByKeyPromise,
        unreadChatSharesPromise,
        unreadDirectChatsPromise,
        (async () => {
          const issueReadCondition = await issueReadSqlCondition(db, req.actor);
          const approvalReadCondition = await approvalReadSqlCondition(db, req.actor);
          return { issueReadCondition, approvalReadCondition };
        })(),
      ]);

      const currentUserId = req.actor.type === "board" ? req.actor.userId ?? null : null;
      const unreadIssueIdsPromise = currentUserId
        ? issueSvc.unreadInboxIssueIds(companyId, currentUserId, readConditions.issueReadCondition)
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
          unreadChatShares,
          unreadDirectChats,
          approvalReadCondition: readConditions.approvalReadCondition,
          promises: {
            unreadTouchedIssues: unreadIssueIdsPromise.then((ids) => ids.length),
          },
        }),
        unreadIssueIdsPromise,
      ]);

      const body: SidebarBadgePayload = { ...badges, unreadIssueIds };
      return { body, etag: computeStrongJsonEtag(body) };
    };

    const inflightMap = getSidebarBadgeInflightMap(db);
    const actorKey = inflightMap
      ? buildAttentionSummaryCacheKey(companyId, {
          userId: req.actor.type === "board"
            ? req.actor.userId ?? null
            : req.actor.onBehalfOfUserId ?? null,
          actor: req.actor as Parameters<typeof buildAttentionSummaryCacheKey>[1]["actor"],
        })
      : null;
    const inflightKey = actorKey ? `${companyId}:${scope}:${actorKey}` : null;
    if (!inflightMap || !inflightKey) {
      const response = await computePayload();
      sendSidebarBadgeResponse(req, res, response, "bypass");
      return;
    }

    const currentGlobalEpoch = sidebarBadgeGlobalEpoch;
    const currentCompanyEpoch = currentSidebarBadgeCompanyEpoch(companyId);
    const existingInflight = inflightMap.get(inflightKey);
    if (
      existingInflight &&
      existingInflight.globalEpoch === currentGlobalEpoch &&
      existingInflight.companyEpoch === currentCompanyEpoch
    ) {
      const response = await existingInflight.promise;
      sendSidebarBadgeResponse(req, res, response, "coalesced");
      return;
    }

    let inflightEntry!: SidebarBadgeInflightEntry;
    const promise = computePayload().finally(() => {
      if (inflightMap.get(inflightKey) === inflightEntry) {
        inflightMap.delete(inflightKey);
      }
    });
    inflightEntry = {
      globalEpoch: currentGlobalEpoch,
      companyEpoch: currentCompanyEpoch,
      promise,
    };
    inflightMap.set(inflightKey, inflightEntry);

    const response = await promise;
    sendSidebarBadgeResponse(req, res, response, "miss");
  });

  return router;
}

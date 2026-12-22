import { createHash } from "node:crypto";
import { types as utilTypes } from "node:util";
import { Router, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  activityLog,
  agents,
  approvals,
  companyMemberships,
  heartbeatRuns,
  inboxDismissals,
  instanceUserRoles,
  issueAccessGrants,
  issueComments,
  issueInboxArchives,
  issueReadStates,
  issueThreadInteractions,
  issues,
  joinRequests,
  principalPermissionGrants,
  projectAccessMembers,
  projects,
} from "@paperclipai/db";
import {
  countUndismissedSidebarJoinRequests,
  sidebarBadgeService,
} from "../services/sidebar-badges.js";
import { accessService } from "../services/access.js";
import { collapseDuplicatePendingHumanJoinRequests } from "../lib/join-request-dedupe.js";
import { assertCompanyAccess } from "./authz.js";
import { issueService } from "../services/issues.js";
import { approvalReadSqlCondition, issueReadSqlCondition } from "../services/authorization.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import {
  cacheInvalidationBus,
  installDrizzleTableSettlementHooks,
} from "../services/cache-invalidation-bus.js";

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

type SidebarBadgeScope = "all" | "joins";

type SidebarBadgePayload = {
  inbox: number;
  approvals: number;
  failedRuns: number;
  joinRequests: number;
  unreadIssueIds: string[];
};

type SidebarBadgeComputedResponse = {
  body: SidebarBadgePayload;
  etag: string;
};

type SidebarBadgeCacheEntry = SidebarBadgeComputedResponse & {
  companyId: string;
  version: number;
  peerEpoch: number;
  expiresAtMs: number;
};

type SidebarBadgeInflightEntry = {
  companyId: string;
  promise: Promise<SidebarBadgeComputedResponse>;
  invalidated: boolean;
};

type SidebarBadgeCacheState = {
  entries: Map<string, SidebarBadgeCacheEntry>;
  inflight: Map<string, SidebarBadgeInflightEntry>;
  companyVersions: Map<string, number>;
  companyLiveUnsubs: Map<string, () => void>;
};

const SIDEBAR_BADGES_CACHE_TTL_MS = 1_500;
const SIDEBAR_BADGES_CACHE_MAX_ENTRIES = 256;

const BADGE_RELEVANT_LIVE_EVENTS = new Set<string>([
  "activity.logged",
  "heartbeat.run.queued",
  "heartbeat.run.status",
  "agent.status",
]);

const SIDEBAR_BADGES_WATCHED_TABLES = new Set<unknown>([
  activityLog,
  agents,
  approvals,
  companyMemberships,
  heartbeatRuns,
  inboxDismissals,
  instanceUserRoles,
  issueAccessGrants,
  issueComments,
  issueInboxArchives,
  issueReadStates,
  issueThreadInteractions,
  issues,
  joinRequests,
  principalPermissionGrants,
  projectAccessMembers,
  projects,
]);

const BOARD_ACTOR_SOURCES = new Set<string>([
  "local_implicit",
  "session",
  "board_key",
  "mcp_oauth",
  "cloud_tenant",
  "cloud_control",
]);

const AGENT_ACTOR_SOURCES = new Set<string>([
  "agent_key",
  "agent_jwt",
]);

const BOARD_ACTOR_KEYS = new Set<string>([
  "type",
  "userId",
  "userName",
  "userEmail",
  "companyIds",
  "sessionId",
  "memberships",
  "isInstanceAdmin",
  "ignoreInstanceAdmin",
  "canManageExperimentalSettings",
  "supportSession",
  "keyId",
  "keyCompanyId",
  "keyLockedProfile",
  "keyScopes",
  "runId",
  "source",
]);

const AGENT_ACTOR_KEYS = new Set<string>([
  "type",
  "agentId",
  "companyId",
  "keyId",
  "keyScope",
  "runId",
  "onBehalfOfUserId",
  "authorizingUserId",
  "identityContextId",
  "onBehalfOfMemberships",
  "supportSession",
  "source",
]);

const sidebarBadgeCaches = new WeakMap<object, SidebarBadgeCacheState>();
const hookedSidebarBadgeDbs = new WeakSet<object>();
let globalSidebarBadgePeerEpoch = 0;

for (const scope of [
  "company_memberships",
  "instance_user_roles",
  "principal_permission_grants",
] as const) {
  cacheInvalidationBus.subscribe(
    scope,
    (_event, meta) => {
      if (meta.source === "remote") {
        globalSidebarBadgePeerEpoch += 1;
      }
    },
    { includeLocal: false },
  );
}

function isCacheableDrizzleDbHandle(db: unknown): db is Db {
  if (!db || typeof db !== "object" || utilTypes.isProxy(db)) return false;
  try {
    if (!Object.isExtensible(db)) return false;
    if (typeof (db as { rollback?: unknown }).rollback === "function") return false;
    if (!Object.prototype.hasOwnProperty.call(db, "$client")) return false;
    const candidate = db as Record<string, unknown>;
    for (const method of ["insert", "update", "delete", "transaction"] as const) {
      const fn = candidate[method];
      if (typeof fn !== "function" || "mock" in fn) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

function canonicalMemberships(
  memberships:
    | ReadonlyArray<{ companyId: string; membershipRole?: string | null; status?: string }>
    | undefined,
): Array<{ companyId: string; membershipRole: string | null; status: string | null }> {
  if (!memberships || memberships.length === 0) return [];
  return memberships
    .map((membership) => ({
      companyId: membership.companyId,
      membershipRole: membership.membershipRole ?? null,
      status: membership.status ?? null,
    }))
    .sort((a, b) =>
      `${a.companyId}:${a.status ?? ""}:${a.membershipRole ?? ""}`.localeCompare(
        `${b.companyId}:${b.status ?? ""}:${b.membershipRole ?? ""}`,
      ),
    );
}

function hasOnlyRecognizedDefinedKeys(
  actor: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
): boolean {
  for (const [key, value] of Object.entries(actor)) {
    if (value !== undefined && !allowedKeys.has(key)) return false;
  }
  return true;
}

function buildSidebarBadgeCacheKey(
  req: Request,
  companyId: string,
  scope: SidebarBadgeScope,
): string | null {
  const actor = req.actor as Record<string, unknown> | undefined;
  if (!actor || typeof actor !== "object") return null;

  if (actor.type === "board") {
    if (!hasOnlyRecognizedDefinedKeys(actor, BOARD_ACTOR_KEYS)) return null;
    if (typeof actor.source !== "string" || !BOARD_ACTOR_SOURCES.has(actor.source)) return null;
    if (typeof actor.userId !== "string" || actor.userId.length === 0) return null;
    const companyIds = Array.isArray(req.actor.companyIds)
      ? [...new Set(req.actor.companyIds)].sort()
      : [];
    return canonicalJson({
      companyId,
      scope,
      actor: {
        type: "board",
        source: actor.source,
        userId: actor.userId,
        sessionId: typeof actor.sessionId === "string" ? actor.sessionId : null,
        isInstanceAdmin: Boolean(actor.isInstanceAdmin),
        ignoreInstanceAdmin: Boolean(actor.ignoreInstanceAdmin),
        supportSession: Boolean(actor.supportSession),
        keyId: typeof actor.keyId === "string" ? actor.keyId : null,
        keyCompanyId: typeof actor.keyCompanyId === "string" ? actor.keyCompanyId : null,
        keyLockedProfile: typeof actor.keyLockedProfile === "string" ? actor.keyLockedProfile : null,
        keyScopes: actor.keyScopes ?? null,
        companyIds,
        memberships: canonicalMemberships(req.actor.memberships),
        runId: typeof actor.runId === "string" ? actor.runId : null,
      },
    });
  }

  if (actor.type === "agent") {
    if (!hasOnlyRecognizedDefinedKeys(actor, AGENT_ACTOR_KEYS)) return null;
    if (typeof actor.source !== "string" || !AGENT_ACTOR_SOURCES.has(actor.source)) return null;
    if (typeof actor.agentId !== "string" || actor.agentId.length === 0) return null;
    if (actor.companyId !== companyId) return null;
    return canonicalJson({
      companyId,
      scope,
      actor: {
        type: "agent",
        source: actor.source,
        agentId: actor.agentId,
        companyId: actor.companyId,
        runId: typeof actor.runId === "string" ? actor.runId : null,
        onBehalfOfUserId: typeof actor.onBehalfOfUserId === "string" ? actor.onBehalfOfUserId : null,
        authorizingUserId: typeof actor.authorizingUserId === "string" ? actor.authorizingUserId : null,
        identityContextId: typeof actor.identityContextId === "string" ? actor.identityContextId : null,
        keyId: typeof actor.keyId === "string" ? actor.keyId : null,
        keyScope: actor.keyScope ?? null,
        onBehalfOfMemberships: canonicalMemberships(req.actor.onBehalfOfMemberships),
        supportSession: Boolean(actor.supportSession),
      },
    });
  }

  return null;
}

function getCompanyVersion(state: SidebarBadgeCacheState, companyId: string): number {
  return state.companyVersions.get(companyId) ?? 0;
}

function retireCompanyCacheState(state: SidebarBadgeCacheState, companyId: string): void {
  state.companyVersions.set(companyId, getCompanyVersion(state, companyId) + 1);
  for (const [key, entry] of state.entries) {
    if (entry.companyId === companyId) state.entries.delete(key);
  }
  for (const [key, entry] of state.inflight) {
    if (entry.companyId !== companyId) continue;
    entry.invalidated = true;
    state.inflight.delete(key);
  }
}

function retireAllCacheState(state: SidebarBadgeCacheState): void {
  for (const companyId of new Set([
    ...state.companyVersions.keys(),
    ...[...state.entries.values()].map((entry) => entry.companyId),
    ...[...state.inflight.values()].map((entry) => entry.companyId),
  ])) {
    state.companyVersions.set(companyId, getCompanyVersion(state, companyId) + 1);
  }
  state.entries.clear();
  for (const entry of state.inflight.values()) {
    entry.invalidated = true;
  }
  state.inflight.clear();
}

function getSidebarBadgeCacheState(db: unknown): SidebarBadgeCacheState | null {
  if (!isCacheableDrizzleDbHandle(db)) return null;
  let state = sidebarBadgeCaches.get(db);
  if (!state) {
    state = {
      entries: new Map(),
      inflight: new Map(),
      companyVersions: new Map(),
      companyLiveUnsubs: new Map(),
    };
    sidebarBadgeCaches.set(db, state);
    const stateRef = state;
    installDrizzleTableSettlementHooks(db, {
      watchedTables: SIDEBAR_BADGES_WATCHED_TABLES,
      hookedDbs: hookedSidebarBadgeDbs,
      onSettled: (hint) => {
        if (hint.companyId) {
          retireCompanyCacheState(stateRef, hint.companyId);
        } else {
          retireAllCacheState(stateRef);
        }
      },
    });
  }
  return state;
}

function ensureCompanyLiveSubscription(state: SidebarBadgeCacheState, companyId: string): void {
  if (state.companyLiveUnsubs.has(companyId)) return;
  while (state.companyLiveUnsubs.size >= SIDEBAR_BADGES_CACHE_MAX_ENTRIES) {
    const oldestCompanyId = state.companyLiveUnsubs.keys().next().value as string | undefined;
    if (oldestCompanyId === undefined) break;
    const unsub = state.companyLiveUnsubs.get(oldestCompanyId);
    state.companyLiveUnsubs.delete(oldestCompanyId);
    unsub?.();
  }
  const unsubscribe = subscribeCompanyLiveEvents(companyId, (event) => {
    if (!BADGE_RELEVANT_LIVE_EVENTS.has(event.type)) return;
    retireCompanyCacheState(state, companyId);
  });
  state.companyLiveUnsubs.set(companyId, unsubscribe);
}

function setBoundedSidebarBadgeCacheEntry(
  state: SidebarBadgeCacheState,
  key: string,
  entry: SidebarBadgeCacheEntry,
): void {
  if (state.entries.has(key)) {
    state.entries.delete(key);
  } else {
    const now = Date.now();
    for (const [candidateKey, candidate] of state.entries) {
      if (candidate.expiresAtMs <= now || candidate.peerEpoch !== globalSidebarBadgePeerEpoch) {
        state.entries.delete(candidateKey);
      }
    }
    while (state.entries.size >= SIDEBAR_BADGES_CACHE_MAX_ENTRIES) {
      const oldestKey = state.entries.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      state.entries.delete(oldestKey);
    }
  }
  state.entries.set(key, entry);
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
  cacheStatus: "hit" | "miss" | "coalesced" | "bypass",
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

export function __clearSidebarBadgesCacheForTests(db?: unknown): void {
  if (db && typeof db === "object") {
    const state = sidebarBadgeCaches.get(db);
    if (state) retireAllCacheState(state);
    return;
  }
  globalSidebarBadgePeerEpoch += 1;
}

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

      const body: SidebarBadgePayload = { ...badges, unreadIssueIds };
      return { body, etag: computeStrongJsonEtag(body) };
    };

    const cacheState = getSidebarBadgeCacheState(db);
    const cacheKey = cacheState ? buildSidebarBadgeCacheKey(req, companyId, scope) : null;
    if (!cacheState || !cacheKey) {
      const response = await computePayload();
      sendSidebarBadgeResponse(req, res, response, "bypass");
      return;
    }

    ensureCompanyLiveSubscription(cacheState, companyId);

    const now = Date.now();
    const companyVersion = getCompanyVersion(cacheState, companyId);
    const cached = cacheState.entries.get(cacheKey);
    if (
      cached &&
      cached.expiresAtMs > now &&
      cached.version === companyVersion &&
      cached.peerEpoch === globalSidebarBadgePeerEpoch
    ) {
      cacheState.entries.delete(cacheKey);
      cacheState.entries.set(cacheKey, cached);
      sendSidebarBadgeResponse(req, res, cached, "hit");
      return;
    }
    if (cached) {
      cacheState.entries.delete(cacheKey);
    }

    const existingInflight = cacheState.inflight.get(cacheKey);
    if (existingInflight) {
      const response = await existingInflight.promise;
      sendSidebarBadgeResponse(req, res, response, "coalesced");
      return;
    }

    const startPeerEpoch = globalSidebarBadgePeerEpoch;
    const inflightEntry: SidebarBadgeInflightEntry = {
      companyId,
      promise: Promise.resolve({ body: EMPTY_SIDEBAR_BADGES_RESPONSE, etag: "" }),
      invalidated: false,
    };
    const promise = computePayload().then((computed) => {
      if (
        !inflightEntry.invalidated &&
        getCompanyVersion(cacheState, companyId) === companyVersion &&
        globalSidebarBadgePeerEpoch === startPeerEpoch
      ) {
        setBoundedSidebarBadgeCacheEntry(cacheState, cacheKey, {
          ...computed,
          companyId,
          version: companyVersion,
          peerEpoch: startPeerEpoch,
          expiresAtMs: Date.now() + SIDEBAR_BADGES_CACHE_TTL_MS,
        });
      }
      return computed;
    }).finally(() => {
      if (cacheState.inflight.get(cacheKey) === inflightEntry) {
        cacheState.inflight.delete(cacheKey);
      }
    });
    inflightEntry.promise = promise;
    cacheState.inflight.set(cacheKey, inflightEntry);

    const response = await promise;
    sendSidebarBadgeResponse(req, res, response, "miss");
  });

  return router;
}

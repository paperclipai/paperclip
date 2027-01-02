import { createLiveEventDelivery, sharedDeliveryRead, type LiveDeliveryReads } from "./live-event-delivery.js";
import { isCloudSupportSession } from "../services/cloud-support-session.js";
import { runsThatUsedGoogleWorkspace } from "../services/tool-access/connections/google-content-retention.js";
import { localAgentProcessBoundary } from "../middleware/local-agent-process-boundary.js";
import { localOperatorCredential } from "../middleware/local-operator-credential.js";
import { agentApiKeyAuthenticationQuery } from "../middleware/auth.js";
import {
  reloadStartupOriginConfigFile,
  trustedWebSocketUpgradeOrigin,
  type TrustProxyPolicy,
} from "../middleware/board-mutation-guard.js";
import { LOCAL_OPERATOR_SOCKET_PARAM } from "@paperclipai/shared/local-operator-credential";
import { skillAccessService } from "../services/skill-access.js";
import { createHash } from "node:crypto";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import { createRequire } from "node:module";
import type { Duplex } from "node:stream";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agentApiKeys,
  agents,
  boardApiKeys,
  companyMemberships,
  heartbeatRuns,
  instanceUserRoles,
  issues,
  projects,
} from "@paperclipai/db";
import { readCachedActiveMembership } from "../services/membership-read-cache.js";
import { preparedStatement } from "../services/prepared-statements.js";
import { issueActivityChangesTaskIdentity, type DeploymentMode, type LiveEvent } from "@paperclipai/shared";
import type { BetterAuthSessionResult } from "../auth/better-auth.js";
import { logger } from "../middleware/logger.js";
import { createActivityToastIdentity } from "./activity-toast-identity.js";
import { recentSubtaskParents } from "./recent-subtask-parents.js";
import { taskToastEligible } from "./task-toast-eligibility.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import { boardAuthService } from "../services/board-auth.js";
import { trackIdleWork } from "../services/task-admission.js";
import { createLiveRunEventRedactor } from "../services/live-run-event-redaction.js";

interface WsSocket {
  readyState: number;
  ping(): void;
  bufferedAmount?: number;
  send(data: string, callback?: (error?: Error) => void): void;
  on(event: "message", listener: (data: Buffer, isBinary: boolean) => void): void;
  terminate(): void;
  close(code?: number, reason?: string): void;
  on(event: "pong", listener: () => void): void;
  on(event: "close", listener: () => void): void;
  on(event: "error", listener: (err: Error) => void): void;
}

interface WsServer {
  clients: Set<WsSocket>;
  close(): void;
  on(event: "connection", listener: (socket: WsSocket, req: IncomingMessage) => void): void;
  on(event: "close", listener: () => void): void;
  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    callback: (ws: WsSocket) => void,
  ): void;
  emit(event: "connection", ws: WsSocket, req: IncomingMessage): boolean;
}

const require = createRequire(import.meta.url);
const { WebSocket, WebSocketServer } = require("ws") as {
  WebSocket: { OPEN: number };
  WebSocketServer: new (opts: { noServer: boolean; maxPayload: number }) => WsServer;
};

import { authorizationService, readInstanceAdmin, type AuthorizationActor } from "../services/authorization.js";
import { getHeartbeatRunReadDecisions } from "../services/heartbeat-run-privacy.js";

const LIVE_EVENT_RUN_BINDING_CACHE_MAX = 2_048;

type CachedRunBinding = {
  companyId: string;
  scopeKind: "company" | "issue" | null;
  issueId: string | null;
};

const liveEventRunBindingCaches = new WeakMap<Db, Map<string, CachedRunBinding>>();

function supportsPreparedStatements(db: Db): boolean {
  return typeof (db as { transaction?: unknown }).transaction === "function" && "_" in db;
}

const liveEventsActiveApiKeyStatement = preparedStatement((db: Db) =>
  db
    .select({ id: agentApiKeys.id })
    .from(agentApiKeys)
    .innerJoin(
      agents,
      and(eq(agents.id, agentApiKeys.agentId), eq(agents.companyId, agentApiKeys.companyId)),
    )
    .where(
      and(
        eq(agentApiKeys.id, sql.placeholder("apiKeyId")),
        isNull(agentApiKeys.revokedAt),
        sql`(${agentApiKeys.expiresAt} is null or ${agentApiKeys.expiresAt} > now())`,
        sql`coalesce(btrim(${agentApiKeys.responsibleUserId}), '') <> ''`,
        sql`${agents.status} not in ('terminated', 'pending_approval')`,
        sql`not (coalesce(${agents.lifecycleHolds}, '[]'::jsonb) @> '["setup"]'::jsonb)`,
      ),
    )
    .limit(1)
    .prepare("live_events_ws_active_api_key"),
);

function isAgentRecordAuthenticable(
  agentRecord:
    | {
        companyId: string;
        status: string;
        lifecycleHolds?: string[] | null;
      }
    | null
    | undefined,
  companyId: string,
): boolean {
  if (!agentRecord || agentRecord.companyId !== companyId) return false;
  if (agentRecord.status === "terminated" || agentRecord.status === "pending_approval") return false;
  if (Array.isArray(agentRecord.lifecycleHolds) && agentRecord.lifecycleHolds.includes("setup")) return false;
  return true;
}

const liveEventsActiveBoardApiKeyStatement = preparedStatement((db: Db) =>
  db
    .select({ id: boardApiKeys.id, expiresAt: boardApiKeys.expiresAt })
    .from(boardApiKeys)
    .where(and(eq(boardApiKeys.id, sql.placeholder("boardApiKeyId")), isNull(boardApiKeys.revokedAt)))
    .limit(1)
    .prepare("live_events_ws_active_board_api_key"),
);

const liveEventsActiveMembershipStatement = preparedStatement((db: Db) =>
  db
    .select()
    .from(companyMemberships)
    .where(
      and(
        eq(companyMemberships.companyId, sql.placeholder("companyId")),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, sql.placeholder("principalId")),
        eq(companyMemberships.status, "active"),
      ),
    )
    .limit(1)
    .prepare("live_events_ws_active_membership"),
);

const liveEventsRunBindingStatement = preparedStatement((db: Db) =>
  db
    .select({
      companyId: heartbeatRuns.companyId,
      scopeKind: heartbeatRuns.scopeKind,
      issueId: heartbeatRuns.issueId,
    })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, sql.placeholder("runId")), eq(heartbeatRuns.companyId, sql.placeholder("companyId"))))
    .limit(1)
    .prepare("live_events_ws_run_binding"),
);

const liveEventsRunBindingWithParentStatement = preparedStatement((db: Db) =>
  db
    .select({
      companyId: heartbeatRuns.companyId,
      scopeKind: heartbeatRuns.scopeKind,
      issueId: heartbeatRuns.issueId,
      parentId: issues.parentId,
    })
    .from(heartbeatRuns)
    .leftJoin(issues, and(eq(issues.id, heartbeatRuns.issueId), eq(issues.companyId, heartbeatRuns.companyId)))
    .where(and(eq(heartbeatRuns.id, sql.placeholder("runId")), eq(heartbeatRuns.companyId, sql.placeholder("companyId"))))
    .limit(1)
    .prepare("live_events_ws_run_binding_with_parent"),
);

function getLiveEventRunBindingCache(db: Db): Map<string, CachedRunBinding> {
  let cache = liveEventRunBindingCaches.get(db);
  if (!cache) {
    cache = new Map();
    liveEventRunBindingCaches.set(db, cache);
  }
  return cache;
}

interface UpgradeContext {
  actor: AuthorizationActor;
  apiKeyId?: string;
  boardApiKeyId?: string;
  companyId: string;
  actorType: "board" | "agent";
  actorId: string;
}

/** Cloud-proxied browser identity resolved from trusted x-paperclip-cloud-* headers. */
export interface CloudUpgradeActor {
  userId: string;
  /** Companies this actor may subscribe to (primary stack company + real memberships). */
  companyIds: string[];
  /** Cloud marked this as a Paperclip staff support session. */
  supportSession?: boolean;
}

interface IncomingMessageWithContext extends IncomingMessage {
  paperclipWebSocketHandled?: boolean;
  paperclipUpgradeContext?: UpgradeContext;
}

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function isWritableUpgradeSocket(socket: Duplex) {
  const maybeWritableState = socket as Duplex & { writable?: boolean; writableEnded?: boolean; writableDestroyed?: boolean };
  return !socket.destroyed && maybeWritableState.writable !== false && !maybeWritableState.writableEnded && !maybeWritableState.writableDestroyed;
}

function closeUpgradeSocket(socket: Duplex) {
  if (!socket.destroyed) {
    socket.destroy();
  }
}

function rejectUpgrade(socket: Duplex, statusLine: string, message: string) {
  const safe = message.replace(/[\r\n]+/g, " ").trim();
  if (!isWritableUpgradeSocket(socket)) {
    closeUpgradeSocket(socket);
    return;
  }

  try {
    socket.once("finish", () => closeUpgradeSocket(socket));
    socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${safe}`);
  } catch (err) {
    logger.warn({ err }, "failed to reject live websocket upgrade");
    closeUpgradeSocket(socket);
  }
}

function parseCompanyId(pathname: string) {
  const match = pathname.match(/^\/api\/companies\/([^/]+)\/events\/ws$/);
  if (!match) return null;

  try {
    return decodeURIComponent(match[1] ?? "");
  } catch {
    return null;
  }
}

function parseBearerToken(rawAuth: string | string[] | undefined) {
  const auth = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
  if (!auth) return null;
  if (!auth.toLowerCase().startsWith("bearer ")) return null;
  const token = auth.slice("bearer ".length).trim();
  return token.length > 0 ? token : null;
}

function headersFromIncomingMessage(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, raw] of Object.entries(req.headers)) {
    if (!raw) continue;
    if (Array.isArray(raw)) {
      for (const value of raw) headers.append(key, value);
      continue;
    }
    headers.set(key, raw);
  }
  return headers;
}

export async function authorizeUpgrade(
  db: Db,
  req: IncomingMessage,
  companyId: string,
  opts: {
    deploymentMode: DeploymentMode;
    allowedHostnames?: readonly string[];
    trustProxy?: TrustProxyPolicy;
    resolveSessionFromHeaders?: (headers: Headers) => Promise<BetterAuthSessionResult | null>;
    resolveCloudActor?: (req: IncomingMessage) => Promise<CloudUpgradeActor | null>;
  },
): Promise<UpgradeContext | null> {
  const token = parseBearerToken(req.headers.authorization);

  // Browser board context has no bearer token in local_trusted and authenticated modes.
  if (!token) {
    if (opts.deploymentMode === "local_trusted") {
      const operator = localOperatorCredential();
      const socketToken = new URL(req.url ?? "/", "http://localhost").searchParams.get(LOCAL_OPERATOR_SOCKET_PARAM);
      if (operator.required && !operator.hasBrowserToken(socketToken)) return null;
      if (!(await localAgentProcessBoundary().grantsImplicitBoard(req.socket))) return null;
      return {
        companyId,
        actorType: "board",
        actorId: "board",
        actor: { type: "board", userId: "local-board", source: "local_implicit" },
      };
    }

    // Cloud-managed deployments authenticate proxied browsers with trusted
    // x-paperclip-cloud-* headers, never a local Better Auth session — the
    // session fallback below can only 403 them, which left the live-events
    // socket permanently unreachable behind the Cloud front door. A resolved
    // cloud actor is authoritative: authorize against its membership scope.
    // Absent/invalid cloud headers fall through to the session path, so
    // self-hosted behavior is unchanged.
    if (opts.resolveCloudActor) {
      const cloudActor = await opts.resolveCloudActor(req);
      if (cloudActor) {
        if (!cloudActor.companyIds.includes(companyId)) return null;
        return {
          companyId,
          actorType: "board",
          actorId: cloudActor.userId,
          actor: { type: "board", userId: cloudActor.userId, source: "cloud_tenant", companyIds: cloudActor.companyIds,
            ...(cloudActor.supportSession ? { supportSession: true } : {}) },
        };
      }
    }

    if (opts.deploymentMode !== "authenticated" || !opts.resolveSessionFromHeaders) {
      return null;
    }

    const originCheckOpts = {
      allowedHostnames: opts.allowedHostnames,
      trustProxy: opts.trustProxy,
    };
    if (
      req.headers.origin !== undefined
      && !trustedWebSocketUpgradeOrigin(req, originCheckOpts)
    ) {
      return null;
    }

    const session = await opts.resolveSessionFromHeaders(headersFromIncomingMessage(req));
    const userId = session?.user?.id;
    if (!userId) return null;

    if (!trustedWebSocketUpgradeOrigin(req, originCheckOpts)) {
      return null;
    }

    const [roleRow, memberships] = await Promise.all([
      db
        .select({ id: instanceUserRoles.id })
        .from(instanceUserRoles)
        .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
        .then((rows) => rows[0] ?? null),
      db
        .select({ companyId: companyMemberships.companyId })
        .from(companyMemberships)
        .where(
          and(
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, userId),
            eq(companyMemberships.status, "active"),
          ),
        ),
    ]);

    const hasCompanyMembership = memberships.some((row) => row.companyId === companyId);
    if (!roleRow && !hasCompanyMembership) return null;

    return {
      companyId,
      actorType: "board",
      actorId: userId,
      actor: { type: "board", userId, source: "session", companyIds: memberships.map(m => m.companyId) },
    };
  }

  const boardAuth = boardAuthService(db);
  const authenticatedBoardKey = await boardAuth.authenticateBoardApiKey(token);
  if (authenticatedBoardKey) {
    const { key: boardKey, access } = authenticatedBoardKey;
    if (boardKey.lockedProfile || boardKey.scopes) return null;
    if (boardKey.companyId && boardKey.companyId !== companyId) return null;
    const hasKeyRestriction = Boolean(boardKey.companyId);
    const companyIds = boardKey.companyId
      ? access.companyIds.filter((id) => id === boardKey.companyId)
      : access.companyIds;
    const memberships = boardKey.companyId
      ? access.memberships.filter((m) => m.companyId === boardKey.companyId)
      : access.memberships;
    const isInstanceAdmin = hasKeyRestriction ? false : access.isInstanceAdmin;
    if (!isInstanceAdmin && !companyIds.includes(companyId)) return null;

    try {
      await boardAuth.touchBoardApiKey(boardKey.id);
    } catch (err) {
      logger.warn({ err, companyId }, "failed to touch board api key lastUsedAt on websocket upgrade");
    }

    return {
      companyId,
      actorType: "board",
      actorId: boardKey.userId,
      boardApiKeyId: boardKey.id,
      actor: {
        type: "board",
        userId: boardKey.userId,
        companyIds,
        memberships,
        ignoreInstanceAdmin: hasKeyRestriction ? true : undefined,
        keyId: boardKey.id,
        source: "board_key",
      },
    };
  }

  const tokenHash = hashToken(token);
  const key = await agentApiKeyAuthenticationQuery(db, tokenHash)
    .then((rows) => rows[0] ?? null);

  const responsibleUserId = typeof key?.responsibleUserId === "string" ? key.responsibleUserId.trim() : "";
  if (
    !key
    || key.companyId !== companyId
    || key.scopeConfig
    || !responsibleUserId
    || (key.expiresAt && key.expiresAt.getTime() <= Date.now())
    || !isAgentRecordAuthenticable(key.agentRecord, companyId)
  ) {
    return null;
  }

  await db
    .update(agentApiKeys)
    .set({ lastUsedAt: new Date() })
    .where(eq(agentApiKeys.id, key.id));

  return {
    companyId,
    actorType: "agent",
    actorId: key.agentId,
    apiKeyId: key.id,
    actor: { type: "agent", agentId: key.agentId, companyId, source: "agent_key", onBehalfOfUserId: responsibleUserId },
  };
}

export function setupLiveEventsWebSocketServer(
  server: HttpServer,
  db: Db,
  opts: {
    deploymentMode: DeploymentMode;
    allowedHostnames?: readonly string[];
    trustProxy?: TrustProxyPolicy;
    subscribeInvalidation?: (companyId: string, resync: () => void) => () => void;
    resolveSessionFromHeaders?: (headers: Headers) => Promise<BetterAuthSessionResult | null>;
    /**
     * Resolves a Cloud-proxied browser's identity from the trusted
     * x-paperclip-cloud-* headers on the upgrade request. Wired by managed
     * deployments; self-hosted instances leave it unset.
     */
    resolveCloudActor?: (req: IncomingMessage) => Promise<CloudUpgradeActor | null>;
  },
) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  reloadStartupOriginConfigFile();
  const redactRunEvent = createLiveRunEventRedactor(db);
  const readActivityIdentity = createActivityToastIdentity(db);
  const cleanupByClient = new Map<WsSocket, () => void>();
  const aliveByClient = new Map<WsSocket, boolean>();

  const pingInterval = setInterval(() => {
    for (const socket of wss.clients) {
      if (!aliveByClient.get(socket)) {
        socket.terminate();
        continue;
      }
      aliveByClient.set(socket, false);
      socket.ping();
    }
  }, 30000);

  wss.on("connection", (socket: WsSocket, req: IncomingMessage) => {
    const context = (req as IncomingMessageWithContext).paperclipUpgradeContext;
    if (!context) {
      socket.close(1008, "missing context");
      return;
    }

    const access = authorizationService(db);
    async function visibleEvent(event: LiveEvent, reads: LiveDeliveryReads): Promise<LiveEvent | null> {
      if (event.payload.entityType === "case") return null;
      if (context!.boardApiKeyId) {
        const boardApiKeyId = context!.boardApiKeyId;
        const boardKeyActive = await sharedDeliveryRead(reads, "board-key", async () => {
          const active = supportsPreparedStatements(db)
            ? await liveEventsActiveBoardApiKeyStatement(db).execute({ boardApiKeyId })
            : await db.select({ id: boardApiKeys.id, expiresAt: boardApiKeys.expiresAt }).from(boardApiKeys)
              .where(and(eq(boardApiKeys.id, boardApiKeyId), isNull(boardApiKeys.revokedAt))).limit(1);
          const row = active[0];
          return Boolean(row) && !(row.expiresAt && row.expiresAt.getTime() <= Date.now());
        });
        if (!boardKeyActive) return null;
      }
      if (event.type === "activity.logged" && String(event.payload.action ?? "").startsWith("recent_tasks.")) {
        // Recents receipts are personal: only the owner's connections receive
        // them, with no details, so the owner's other clients refetch the list.
        const details = event.payload.details && typeof event.payload.details === "object" && !Array.isArray(event.payload.details)
          ? event.payload.details as Record<string, unknown> : {};
        const viewerId = context!.actor.type === "board" ? context!.actor.userId : null;
        if (!viewerId || details.userId !== viewerId) return null;
        return { ...event, payload: {
          action: event.payload.action, entityType: event.payload.entityType, entityId: event.payload.entityId,
          ...(typeof details.clientMutationId === "string" ? { clientMutationId: details.clientMutationId } : {}),
        } };
      }
      if (context!.actor.source === "local_implicit") {
        if (event.type === "activity.logged" && event.payload.entityType === "issue") {
          const identity = await readActivityIdentity(event);
          const details = event.payload.details && typeof event.payload.details === "object" && !Array.isArray(event.payload.details)
            ? event.payload.details as Record<string, unknown> : {};
          return { ...event, payload: { ...event.payload,
            ...(event.payload.action === "issue.comment_added" ? { details: { ...details,
              changes: undefined,
              issueTitle: "issueTitle" in identity ? identity.issueTitle : undefined,
              bodySnippet: "notificationDetails" in identity ? identity.notificationDetails?.bodySnippet : undefined } } : {}),
            taskIdentityChanged: issueActivityChangesTaskIdentity(event.payload.action, event.payload.details),
            ...identity,
            ...await recentSubtaskParents(db, context!.actor, event.companyId, event.payload, reads) } };
        }
        if (event.type === "heartbeat.run.status" || event.type === "heartbeat.run.queued") {
          return { ...event, payload: { ...event.payload,
            ...await recentSubtaskParents(db, context!.actor, event.companyId, event.payload, reads) } };
        }
        return event;
      }
      const usePrepared = supportsPreparedStatements(db);
      const isStreamingRunEvent = event.type === "heartbeat.run.event"
        || event.type === "heartbeat.run.log"
        || event.type === "heartbeat.run.tool_progress";
      const principalActive = await sharedDeliveryRead(reads, "principal", async () => {
        if (context!.apiKeyId) {
          if (usePrepared) {
            const active = await liveEventsActiveApiKeyStatement(db).execute({ apiKeyId: context!.apiKeyId });
            return active.length > 0;
          }
          const [activeKey] = await db
            .select({
              id: agentApiKeys.id,
              agentId: agentApiKeys.agentId,
              companyId: agentApiKeys.companyId,
              responsibleUserId: agentApiKeys.responsibleUserId,
              expiresAt: agentApiKeys.expiresAt,
            })
            .from(agentApiKeys)
            .where(and(eq(agentApiKeys.id, context!.apiKeyId), isNull(agentApiKeys.revokedAt)))
            .limit(1);
          if (
            !activeKey
            || !activeKey.responsibleUserId?.trim()
            || (activeKey.expiresAt && activeKey.expiresAt.getTime() <= Date.now())
          ) {
            return false;
          }
          const [activeAgent] = await db
            .select({
              companyId: agents.companyId,
              status: agents.status,
              lifecycleHolds: agents.lifecycleHolds,
            })
            .from(agents)
            .where(eq(agents.id, activeKey.agentId))
            .limit(1);
          return isAgentRecordAuthenticable(activeAgent, activeKey.companyId);
        }
        const membership = await readCachedActiveMembership(
          db,
          { companyId: context!.companyId, principalType: "user", principalId: context!.actorId },
          () => (usePrepared
            ? liveEventsActiveMembershipStatement(db).execute({
              companyId: context!.companyId,
              principalId: context!.actorId,
            })
            : db.select().from(companyMemberships)
              .where(and(eq(companyMemberships.companyId, context!.companyId), eq(companyMemberships.principalType, "user"),
                eq(companyMemberships.principalId, context!.actorId), eq(companyMemberships.status, "active"))).limit(1)
          ).then((rows) => rows[0] ?? null),
        );
        if (membership) return true;
        return context!.actor.source !== "cloud_tenant" && !context!.actor.ignoreInstanceAdmin
          && await readInstanceAdmin(db, context!.actorId);
      });
      if (!principalActive) return null;
      const payload = event.payload;
      const detailsRecord =
        payload.details && typeof payload.details === "object" && !Array.isArray(payload.details)
          ? (payload.details as Record<string, unknown>)
          : null;
      const recordSourceIssueId =
        event.type === "activity.logged" &&
        payload.entityType === "record" &&
        typeof detailsRecord?.sourceIssueId === "string"
          ? detailsRecord.sourceIssueId
          : null;
      const issueId = typeof payload.issueId === "string" ? payload.issueId
        : payload.entityType === "issue" && typeof payload.entityId === "string" ? payload.entityId
        : recordSourceIssueId;
      const runId = typeof payload.runId === "string" ? payload.runId
        : payload.entityType === "heartbeat_run" && typeof payload.entityId === "string" ? payload.entityId : null;
      let verifiedCompanyScopeRead = false;
      if (isStreamingRunEvent) {
        const allowed = await sharedDeliveryRead(reads, "transcript-scope", async () => (await access.decide({
          actor: context!.actor, action: "company_scope:read",
          resource: { type: "company", companyId: event.companyId } })).allowed);
        if (!allowed) return null;
        verifiedCompanyScopeRead = true;
        if (isCloudSupportSession(context!.actor)) {
          if (!runId) return null;
          const usedGoogle = await sharedDeliveryRead(reads, `support-google:${runId}`, async () =>
            (await runsThatUsedGoogleWorkspace(db, event.companyId, [runId])).has(runId));
          if (usedGoogle) return null;
        }
      }
      const readBindings: Parameters<typeof getHeartbeatRunReadDecisions>[3][number][] = [];
      let navigationTask: { id: string; parentId: string | null } | undefined;
      if (issueId) {
        readBindings.push({ companyId: event.companyId, scopeKind: "issue", issueId });
      }
      if (runId) {
        const needsParentId = event.type === "heartbeat.run.status" || event.type === "heartbeat.run.queued";
        if (needsParentId) {
          const run = await sharedDeliveryRead(reads, `run:${runId}:parent`, async () => (usePrepared
            ? await liveEventsRunBindingWithParentStatement(db).execute({ runId, companyId: event.companyId })
            : await db.select({
              companyId: heartbeatRuns.companyId,
              scopeKind: heartbeatRuns.scopeKind,
              issueId: heartbeatRuns.issueId,
              parentId: issues.parentId,
            }).from(heartbeatRuns).leftJoin(issues, and(eq(issues.id, heartbeatRuns.issueId), eq(issues.companyId, heartbeatRuns.companyId)))
              .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, event.companyId))))[0]);
          if (!run) return null;
          readBindings.push(run);
          if (run.issueId) navigationTask = { id: run.issueId, parentId: run.parentId };
        } else {
          const runCacheKey = `${event.companyId}:${runId}`;
          const runCache = getLiveEventRunBindingCache(db);
          let run = runCache.get(runCacheKey);
          if (run) {
            runCache.delete(runCacheKey);
            runCache.set(runCacheKey, run);
          } else {
            run = await sharedDeliveryRead(reads, `run:${runId}`, async () => (usePrepared
              ? await liveEventsRunBindingStatement(db).execute({ runId, companyId: event.companyId })
              : await db.select({
                companyId: heartbeatRuns.companyId,
                scopeKind: heartbeatRuns.scopeKind,
                issueId: heartbeatRuns.issueId,
              }).from(heartbeatRuns)
                .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, event.companyId))).limit(1))[0]);
            if (run) {
              runCache.set(runCacheKey, run);
              while (runCache.size > LIVE_EVENT_RUN_BINDING_CACHE_MAX) {
                const oldest = runCache.keys().next().value;
                if (oldest === undefined) break;
                runCache.delete(oldest);
              }
            }
          }
          if (!run) return null;
          readBindings.push(run);
        }
      }
      if (!(await sharedDeliveryRead(reads, `read:${issueId ?? ""}:${runId ?? ""}`, async () =>
        (await getHeartbeatRunReadDecisions(
          db,
          access,
          context!.actor,
          readBindings,
          verifiedCompanyScopeRead ? { verifiedCompanyScopeReadId: event.companyId } : undefined,
        )).every(Boolean)))) return null;
      if (["company_skill", "company_skill_source"].includes(String(payload.entityType)) && typeof payload.entityId === "string") {
        try {
          const actor = context!.actor;
          const liveAdmin = actor.type === "board"
            && actor.source !== "cloud_tenant"
            && actor.source !== "local_implicit"
            && !actor.ignoreInstanceAdmin
            && !actor.isInstanceAdmin
            && Array.isArray(actor.companyIds)
            && !actor.companyIds.includes(event.companyId)
            && await sharedDeliveryRead(reads, "instance-admin", () => readInstanceAdmin(db, context!.actorId));
          const skills = skillAccessService(db, liveAdmin ? { ...actor, isInstanceAdmin: true } : actor);
          if (payload.entityType === "company_skill") await skills.assertSkill(event.companyId, payload.entityId);
          else await skills.assertSource(event.companyId, payload.entityId);
        } catch { return null; }
      }
      if (payload.entityType === "project" && typeof payload.entityId === "string") {
        const [project] = await db.select({ id: projects.id }).from(projects)
          .where(and(eq(projects.id, payload.entityId), eq(projects.companyId, event.companyId))).limit(1);
        if (!project || !(await access.decide({ actor: context!.actor, action: "project:read",
          resource: { type: "project", companyId: event.companyId, projectId: project.id } })).allowed) return null;
      }
      if (event.type.startsWith("heartbeat.run.")) {
        if (!runId) return null;
        return event.type === "heartbeat.run.status" || event.type === "heartbeat.run.queued"
          ? { ...event, payload: { ...event.payload, ...await recentSubtaskParents(db, context!.actor, event.companyId, payload, reads, navigationTask) } }
          : event;
      }
      if (event.type === "agent.session.goal.changed") {
        if (!issueId) return null;
        const { goalStatusChanged: _goalStatusChanged, ...goalPayload } = payload;
        return { ...event, payload: goalPayload };
      }
      if (event.type === "activity.logged") return { ...event, payload: {
        action: payload.action, entityType: payload.entityType, entityId: payload.entityId,
        // A closed boolean derived from details, so task pickers can tell a
        // created, deleted, hidden or renamed task from routine progress.
        ...(payload.entityType === "issue"
          ? { taskIdentityChanged: issueActivityChangesTaskIdentity(payload.action, payload.details) }
          : {}),
        // Expose only the authorized sourceIssueId for record events so signed-in
        // task chat threads invalidate live without sending restricted record details.
        ...(recordSourceIssueId ? { sourceIssueId: recordSourceIssueId } : {}),
        ...(issueId && payload.entityType !== "record" ? await readActivityIdentity(event) : {}),
        ...await recentSubtaskParents(db, context!.actor, event.companyId, payload, reads),
      } };
      if (event.type === "agent.status") return { ...event, payload: { agentId: payload.agentId, status: payload.status } };
      if (event.type === "agent.runtime_state.updated") return { ...event, payload: { agentId: payload.agentId } };
      if (event.type === "external_object.updated") return { ...event, payload: { externalObjectId: payload.externalObjectId } };
      // Only the id: reading the checklist itself goes through the board-only API.
      if (event.type === "agent_setup_progress.updated") return { ...event, payload: { progressId: payload.progressId } };
      // Safe, content-free provider budget notification; clients refetch their
      // authorized AI connections/catalog state instead of trusting WS payloads.
      if (event.type === "ai_provider.budget_exhausted") {
        return {
          ...event,
          payload: {
            ...(typeof payload.pluginKey === "string" ? { pluginKey: payload.pluginKey } : {}),
            ...(typeof payload.agentId === "string" ? { agentId: payload.agentId } : {}),
          },
        };
      }
      // Safe, content-free gate status notification (no private issue titles/ids);
      // the browser refetches `/api/companies/:companyId/cloud-inference/status`.
      if (event.type === "cloud_trial.status.updated") {
        return {
          ...event,
          payload: {
            ...(typeof payload.status === "string" ? { status: payload.status } : {}),
            ...(payload.gateReason === null || typeof payload.gateReason === "string"
              ? { gateReason: payload.gateReason }
              : {}),
            ...(typeof payload.llmBlocked === "boolean" ? { llmBlocked: payload.llmBlocked } : {}),
            ...(typeof payload.heldIssueCount === "number" ? { heldIssueCount: payload.heldIssueCount } : {}),
            ...(typeof payload.migratedCount === "number" ? { migratedCount: payload.migratedCount } : {}),
          },
        };
      }
      if (event.type === "team.break_glass_read") {
        const viewerId = context!.actor.type === "board" ? context!.actor.userId : null;
        const teamLeadUserIds = Array.isArray(payload.teamLeadUserIds)
          ? payload.teamLeadUserIds.filter((id): id is string => typeof id === "string")
          : [];
        if (!viewerId || !teamLeadUserIds.includes(viewerId)) return null;
        return {
          ...event,
          payload: {
            teamId: payload.teamId ?? null,
            teamSlug: payload.teamSlug ?? null,
            teamName: payload.teamName ?? null,
            resourceType: payload.resourceType ?? null,
            resourceId: payload.resourceId ?? null,
            actorType: payload.actorType ?? null,
            actorId: payload.actorId ?? null,
            occurredAt: payload.occurredAt ?? null,
          },
        };
      }
      if (event.type.startsWith("plugin.")) return event;
      return null;
    }
    const delivery = createLiveEventDelivery({ socket, companyId: context.companyId, authorize: async (event, reads) => {
      const visible = await visibleEvent(event, reads);
      if (!visible || visible.type !== "heartbeat.run.event") return visible;
      const payload = visible.payload.payload;
      if (!payload || typeof payload !== "object" || Array.isArray(payload) || !("prpEvent" in payload)) return visible;
      return redactRunEvent(visible, reads);
    },
      decorate: async visible => {
        let toastEligible = false;
        try {
          toastEligible = await taskToastEligible(db, visible,
            context.actor.type === "board" ? context.actor.userId ?? null : null);
        } catch (err) { logger.warn({ err, companyId: context.companyId }, "task toast eligibility failed"); }
        return { ...visible, toastEligible };
      },
      onError: err => logger.warn({ err, companyId: context.companyId }, "live event authorization failed"),
    });
    const unsubscribe = subscribeCompanyLiveEvents(context.companyId, event => delivery.enqueue(event));
    const unsubscribeInvalidation = opts.subscribeInvalidation?.(context.companyId, delivery.requestResync);
    socket.on("message", (data, isBinary) => {
      if (isBinary) { socket.close(1003, "text messages required"); return; }
      delivery.receive(data.toString());
    });
    cleanupByClient.set(socket, () => { unsubscribe(); unsubscribeInvalidation?.(); delivery.dispose(); });
    aliveByClient.set(socket, true);

    socket.on("pong", () => {
      aliveByClient.set(socket, true);
    });

    socket.on("close", () => {
      const cleanup = cleanupByClient.get(socket);
      if (cleanup) cleanup();
      cleanupByClient.delete(socket);
      aliveByClient.delete(socket);
    });

    socket.on("error", (err: Error) => {
      logger.warn({ err, companyId: context.companyId }, "live websocket client error");
    });
  });

  wss.on("close", () => {
    clearInterval(pingInterval);
  });

  server.on("upgrade", (req, socket, head) => {
    if ((req as IncomingMessageWithContext).paperclipWebSocketHandled) {
      return;
    }

    const logPath = req.url?.split("?")[0];
    const onRawSocketError = (err: Error) => {
      logger.warn({ err, path: logPath }, "live websocket upgrade socket error");
    };
    const cleanupRawSocketListeners = () => {
      socket.off("error", onRawSocketError);
      socket.off("close", cleanupRawSocketListeners);
    };

    socket.on("error", onRawSocketError);
    socket.once("close", cleanupRawSocketListeners);

    if (!req.url) {
      rejectUpgrade(socket, "400 Bad Request", "missing url");
      return;
    }

    const url = new URL(req.url, "http://localhost");
    const companyId = parseCompanyId(url.pathname);
    if (!companyId) {
      closeUpgradeSocket(socket);
      return;
    }

    if (url.searchParams.has("token")) {
      rejectUpgrade(socket, "400 Bad Request", "credentials are not accepted in the URL");
      return;
    }

    // Upgrade admission precedes this async authentication. An idle hold or
    // socket close must not make its accepted database writes disappear.
    void trackIdleWork(authorizeUpgrade(db, req, companyId, {
      deploymentMode: opts.deploymentMode,
      allowedHostnames: opts.allowedHostnames,
      trustProxy: opts.trustProxy,
      resolveSessionFromHeaders: opts.resolveSessionFromHeaders,
      resolveCloudActor: opts.resolveCloudActor,
    })
      .then((context) => {
        if (!context) {
          rejectUpgrade(socket, "403 Forbidden", "forbidden");
          return;
        }

        if (!isWritableUpgradeSocket(socket)) {
          cleanupRawSocketListeners();
          return;
        }

        const reqWithContext = req as IncomingMessageWithContext;
        reqWithContext.paperclipUpgradeContext = context;

        cleanupRawSocketListeners();
        wss.handleUpgrade(req, socket, head, (ws: WsSocket) => {
          wss.emit("connection", ws, reqWithContext);
        });
      })
      .catch((err) => {
        logger.error({ err, path: logPath }, "failed websocket upgrade authorization");
        rejectUpgrade(socket, "500 Internal Server Error", "upgrade failed");
      }));
  });

  return wss;
}

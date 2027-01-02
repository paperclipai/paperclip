import { finishCloudBootstrapDiagnostics, measureCloudBootstrapPhase } from "../services/cloud-bootstrap-diagnostics.js";
import { notifyMuseContactVerification } from "../modules/external-agents/index.js";
import { idleApiActivity } from "../services/idle-api-activity.js";
import { createHash } from "node:crypto";
import type { Request, RequestHandler } from "express";
import { and, eq, exists, isNull, sql, type Placeholder } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  agentApiKeys,
  agents,
  authUsers,
  companies,
  companyMemberships,
  heartbeatRuns,
  instanceUserRoles,
  principalPermissionGrants,
} from "@paperclipai/db";
import {
  MAX_ISSUE_PREFIX_ATTEMPTS,
  deriveIssuePrefixBase,
  isIssuePrefixConflict,
  issuePrefixSuffixForAttempt,
  pickAvailableIssuePrefix,
  rekeyCompanyIssueIdentifiers,
} from "../services/issue-prefix.js";
import { verifyLocalAgentJwt } from "../agent-auth-jwt.js";
import { agentRunSupersededByFreshContinuation, agentRunWritesRevoked } from "../agent-run-cancellation.js";
import { isHeartbeatRunRuntimeStatusActive } from "../services/heartbeat/terminal-status.js";
import { loadAgentRunAuthentication } from "./agent-run-authentication.js";
import { isUuidLike, normalizeAgentApiKeyScope, type DeploymentMode } from "@paperclipai/shared";
import type { BetterAuthSessionResult } from "../auth/better-auth.js";
import { logger, recordHttpRefusal, recordVerifiedHttpCaller } from "./logger.js";
import { localAgentProcessBoundary, type LocalAgentProcessBoundary } from "./local-agent-process-boundary.js";
import { localOperatorCredential, type LocalOperatorCredential } from "./local-operator-credential.js";
import { resolveRequestRunIdentity } from "../services/run-identity.js";
import { boardAuthService, createDebouncedKeyToucher } from "../services/board-auth.js";
import { preparedStatement } from "../services/prepared-statements.js";
import { seedActorAuthorizationContext } from "../services/authorization-read-scope.js";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { beginIdleTrackedWork } from "../services/task-admission.js";
import { notifyChatCompanyAuthorityChange } from "../services/chat-run-milestone-notifications.js";

export {
  isTransientDbConnectionError,
  retryIdempotentDatabaseOperation as retryOnTransientDbConnectionError,
} from "../database-retry.js";

import { syncCloudTenantWrites } from "./cloud-tenant-sync.js";
import {
  adoptCloudStandbyCompany,
  clearCloudStandbyCompanyMayBeUnclaimed,
  cloudStandbyCompanyMayBeUnclaimed,
  LEGACY_PROVISIONED_DESCRIPTION_PREFIX,
  legacyProvisionedIssuePrefix,
} from "../services/cloud-standby-company.js";
import { resolveOwnerInstanceAdmin } from "../services/cloud-tenant-authority.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { grantsForHumanRole, normalizeHumanRole } from "../services/company-member-roles.js";
import {
  dropLocalMembershipAndGrantReadCache,
  invalidateInstanceAdminReadCache,
  invalidatePermissionGrantReadCache,
  readCachedActiveUserCompanyMemberships,
  readCachedCloudTenantMembershipsWithStaleAdmin,
  readCachedInstanceAdmin,
  readCachedResponsibleUserMemberships,
  withScopedMembershipCacheInvalidation,
} from "../services/membership-read-cache.js";
import { forbidden, unauthorized, unprocessable } from "../errors.js";

export { isCloudManagedInstance } from "../services/cloud-instance.js";
import {
  cloudTenantPrimaryCompanyId,
  cloudTenantStackIdAccepted,
  isCloudManagedInstance,
  presentedCloudTenantCredential,
} from "../services/cloud-instance.js";

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function normalizeOptionalString(value: string | null | undefined) {
  return value?.trim() || null;
}

function invalidAgentTokenMessage(token: string) {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    if (typeof payload.exp === "number" && payload.exp <= Math.floor(Date.now() / 1000)) {
      return "Expired agent token; obtain fresh credentials and retry";
    }
  } catch {
    // Malformed and incorrectly signed tokens share the generic failure below.
  }
  return "Agent token did not verify; obtain fresh credentials and retry";
}

const agentAuthenticationFields = {
  id: agents.id,
  companyId: agents.companyId,
  role: agents.role,
  status: agents.status,
  reportsTo: agents.reportsTo,
  permissions: agents.permissions,
  lifecycleHolds: agents.lifecycleHolds,
};

type Bound<Value> = Value | Placeholder;

export function agentAuthenticationQuery(db: Db, agentId: Bound<string>) {
  return db.select(agentAuthenticationFields).from(agents).where(eq(agents.id, agentId));
}

const agentAuthenticationStatement = preparedStatement(db =>
  agentAuthenticationQuery(db, sql.placeholder("agentId")).prepare("agent_authentication"));

function loadAgentAuthentication(db: Db, agentId: string) {
  return agentAuthenticationStatement(db).execute({ agentId }).then((rows) => rows[0] ?? null);
}

export function agentApiKeyAuthenticationQuery(db: Db, keyHash: Bound<string>) {
  return db
    .select({
      id: agentApiKeys.id,
      agentId: agentApiKeys.agentId,
      companyId: agentApiKeys.companyId,
      responsibleUserId: agentApiKeys.responsibleUserId,
      scopeConfig: agentApiKeys.scopeConfig,
      expiresAt: agentApiKeys.expiresAt,
      revokedAt: agentApiKeys.revokedAt,
      agentRecord: sql<{ companyId: string; status: string; lifecycleHolds: string[] | null } | null>`(select jsonb_build_object('companyId', ${agents}."company_id", 'status', ${agents}."status", 'lifecycleHolds', ${agents}."lifecycle_holds") from ${agents} where ${agents}."id" = ${agentApiKeys}."agent_id")`,
    })
    .from(agentApiKeys)
    .where(and(eq(agentApiKeys.keyHash, keyHash), isNull(agentApiKeys.revokedAt)));
}

const agentApiKeyAuthenticationStatement = preparedStatement((db) =>
  agentApiKeyAuthenticationQuery(db, sql.placeholder("keyHash")).prepare("agent_api_key_authentication"),
);

export function responsibleUserMembershipsQuery(db: Db, input: { companyId: Bound<string>; userId: Bound<string> }) {
  return db
    .select({
      companyId: companyMemberships.companyId,
      membershipRole: companyMemberships.membershipRole,
      status: companyMemberships.status,
    })
    .from(companyMemberships)
    .where(
      and(
        eq(companyMemberships.companyId, input.companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, input.userId),
        eq(companyMemberships.status, "active"),
        exists(db.select({ id: authUsers.id }).from(authUsers).where(eq(authUsers.id, input.userId))),
      ),
    );
}

const responsibleUserMembershipsStatement = preparedStatement(db => responsibleUserMembershipsQuery(db, {
  companyId: sql.placeholder("companyId"),
  userId: sql.placeholder("userId"),
}).prepare("responsible_user_memberships"));

async function loadResponsibleUserMemberships(
  db: Db,
  input: { companyId: string; userId: string | null },
) {
  if (!input.userId) return [];
  const userId = input.userId;
  return readCachedResponsibleUserMemberships(db, { companyId: input.companyId, userId }, () =>
    responsibleUserMembershipsStatement(db).execute({ companyId: input.companyId, userId }));
}

function activeUserMembershipFilter(userId: string) {
  return and(
    eq(companyMemberships.principalType, "user"),
    eq(companyMemberships.principalId, userId),
    eq(companyMemberships.status, "active"),
  );
}

async function loadActiveUserCompanyMemberships(db: Db, userId: string) {
  return readCachedActiveUserCompanyMemberships(db, userId, () => db
    .select({
      companyId: companyMemberships.companyId,
      membershipRole: companyMemberships.membershipRole,
      status: companyMemberships.status,
    })
    .from(companyMemberships)
    .where(activeUserMembershipFilter(userId)));
}

async function loadCloudTenantMembershipsWithStaleAdmin(db: Db, userId: string) {
  return readCachedCloudTenantMembershipsWithStaleAdmin(db, userId, () => db
    .select({
      companyId: companyMemberships.companyId,
      membershipRole: companyMemberships.membershipRole,
      status: companyMemberships.status,
      staleInstanceAdmin: sql<boolean>`exists (select 1 from ${instanceUserRoles}
        where ${instanceUserRoles.userId} = ${userId} and ${instanceUserRoles.role} = 'instance_admin')`,
      grantedPermissionKeys: sql<string[] | null>`(select array_agg(${principalPermissionGrants.permissionKey})
        from ${principalPermissionGrants}
        where ${principalPermissionGrants.companyId} = ${companyMemberships.companyId}
          and ${principalPermissionGrants.principalType} = 'user'
          and ${principalPermissionGrants.principalId} = ${userId})`,
    })
    .from(companyMemberships)
    .where(activeUserMembershipFilter(userId)));
}

/** A lock held elsewhere fails the repair quickly instead of holding the request. */
const CLOUD_TENANT_GRANT_REPAIR_LOCK_TIMEOUT_MS = 2_000;
const CLOUD_TENANT_GRANT_REPAIR_STATEMENT_TIMEOUT_MS = 5_000;

function missesDefaultGrants(grantedPermissionKeys: unknown, membershipRole: string) {
  if (!Array.isArray(grantedPermissionKeys)) return true;
  const granted = new Set(grantedPermissionKeys);
  return grantsForHumanRole(normalizeHumanRole(membershipRole, "operator"))
    .some((grant) => !granted.has(grant.permissionKey));
}

async function repairCloudTenantDefaultGrants(
  db: Db,
  input: { companyId: string; userId: string; membershipRole: string },
) {
  const scope = {
    companyId: input.companyId,
    principalType: "user" as const,
    principalId: input.userId,
  };
  await withScopedMembershipCacheInvalidation(db, scope, () => db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('lock_timeout', ${`${CLOUD_TENANT_GRANT_REPAIR_LOCK_TIMEOUT_MS}ms`}, true),
      set_config('statement_timeout', ${`${CLOUD_TENANT_GRANT_REPAIR_STATEMENT_TIMEOUT_MS}ms`}, true)`);
    await ensureHumanRoleDefaultGrants(tx as unknown as Db, {
      companyId: input.companyId,
      principalId: input.userId,
      membershipRole: input.membershipRole,
      grantedByUserId: null,
    });
  }));
  invalidatePermissionGrantReadCache(db, scope);
}

async function auditAgentJwtRunHeaderMismatch(
  db: Db,
  input: { companyId: string; agentId: string; claimRunId: string; headerRunId: string; method: string; url: string },
) {
  try {
    // The claimed run id is untrusted input from a rejected token. activity_log
    // .run_id is a real FK to heartbeat_runs, so writing it unconditionally
    // makes the insert fail — and the catch swallows it — exactly when the
    // claim is bogus. Keep the claim in entityId/details and populate the FK
    // column only when the row actually exists.
    const claimedRunExists = isUuidLike(input.claimRunId)
      ? await db
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, input.claimRunId))
          .then((rows) => rows.length > 0)
      : false;
    await db.insert(activityLog).values({
      companyId: input.companyId,
      actorType: "agent",
      actorId: input.agentId,
      action: "auth.agent_jwt_run_header_mismatch",
      entityType: "heartbeat_run",
      entityId: input.claimRunId,
      ...(isUuidLike(input.agentId) ? { agentId: input.agentId } : {}),
      ...(claimedRunExists ? { runId: input.claimRunId } : {}),
      details: {
        claimRunId: input.claimRunId,
        headerRunId: input.headerRunId,
        method: input.method,
        url: input.url,
      },
    });
  } catch (err) {
    logger.warn(
      { err, companyId: input.companyId, agentId: input.agentId, claimRunId: input.claimRunId },
      "Failed to audit rejected agent JWT run header mismatch",
    );
  }
}

async function auditAgentKeyMissingResponsibleUser(
  db: Db,
  input: { companyId: string; agentId: string; keyId: string; method: string; url: string },
) {
  try {
    await db.insert(activityLog).values({
      companyId: input.companyId,
      actorType: "agent",
      actorId: input.agentId,
      action: "auth.agent_key_missing_responsible_user",
      entityType: "agent_api_key",
      entityId: input.keyId,
      ...(isUuidLike(input.agentId) ? { agentId: input.agentId } : {}),
      details: {
        method: input.method,
        url: input.url,
      },
    });
  } catch (err) {
    logger.warn(
      { err, companyId: input.companyId, agentId: input.agentId, keyId: input.keyId },
      "Failed to audit rejected agent key without responsible user binding",
    );
  }
}

interface ActorMiddlewareOptions {
  deploymentMode: DeploymentMode;
  resolveSession?: (req: Request) => Promise<BetterAuthSessionResult | null>;
  localAgentProcessBoundary?: LocalAgentProcessBoundary | null;
  localOperatorCredential?: LocalOperatorCredential | null;
}

const publicRoutineWebhookPath = /^\/api\/routine-triggers\/public\/[a-f0-9]{24}\/fire\/?$/i;

const publicChatWebhookPath = /^\/api\/chat-webhooks\/[A-Za-z0-9_-]{43}\/(?:slack|github|telegram|microsoft-teams)\/?$/;

const publicMcpGatewayProtocolPath = /^\/mcp\/gateways\/gw_[a-f0-9]{32}\/?$/i;

export function actorMiddleware(db: Db, opts: ActorMiddlewareOptions): RequestHandler {
  const boardAuth = boardAuthService(db);
  const touchAgentApiKey = createDebouncedKeyToucher((keyId) =>
    db
      .update(agentApiKeys)
      .set({ lastUsedAt: new Date() })
      .where(eq(agentApiKeys.id, keyId)),
  );
  const touchAgentApiKeyInBackground = (keyId: string) => {
    const finish = beginIdleTrackedWork();
    void touchAgentApiKey(keyId)
      .catch((err) => {
        logger.warn({ err, keyId }, "Failed to update agent API key lastUsedAt");
      })
      .finally(finish);
  };
  const touchBoardApiKeyInBackground = (keyId: string) => {
    const finish = beginIdleTrackedWork();
    void boardAuth
      .touchBoardApiKey(keyId)
      .catch((err) => {
        logger.warn({ err, keyId }, "Failed to update board API key lastUsedAt");
      })
      .finally(finish);
  };
  const localBoundary = opts.deploymentMode === "local_trusted"
    ? opts.localAgentProcessBoundary === undefined ? localAgentProcessBoundary() : opts.localAgentProcessBoundary
    : null;
  const operatorCredential = opts.deploymentMode === "local_trusted"
    ? opts.localOperatorCredential === undefined ? localOperatorCredential() : opts.localOperatorCredential
    : null;
  const authenticate: RequestHandler = async (req, _res, next) => {
    req.actor =
      opts.deploymentMode === "local_trusted"
        ? {
            type: "board",
            userId: "local-board",
            userName: "Local user",
            userEmail: null,
            isInstanceAdmin: true,
            source: "local_implicit",
          }
        : { type: "none", source: "none" };

    // Routine and chat webhook ingress authenticate their own provider bearer/signature.
    // Never interpret webhook credentials (such as Microsoft Bot Framework JWTs) as
    // Paperclip agent keys or attach an ambient browser session.
    if (
      req.method === "POST" &&
      (publicRoutineWebhookPath.test(req.path) || publicChatWebhookPath.test(req.path))
    ) {
      req.actor = { type: "none", source: "none" };
      next();
      return;
    }

    const runIdHeader = req.header("x-paperclip-run-id");

    const authHeader = req.header("authorization");
    const hasBearerCredentials = /^bearer(?:\s|$)/i.test(authHeader ?? "");

    // Public MCP gateway protocol requests carry a pcgw_* bearer that is
    // validated by the gateway service itself. Do not interpret that bearer as
    // a board key or agent JWT here: doing so rejects the MCP handshake before
    // the protocol route can verify its run-scoped credential. Keep this bypass
    // restricted to the unguessable public gateway path; all /api routes retain
    // the normal actor authentication path below.
    if (hasBearerCredentials && publicMcpGatewayProtocolPath.test(req.path)) {
      if (runIdHeader) req.actor.runId = runIdHeader;
      next();
      return;
    }

    if (!hasBearerCredentials) {
      if (opts.deploymentMode === "authenticated" && opts.resolveSession) {
        const cloudTenantActor = await resolveCloudTenantActor(db, req);
        if (cloudTenantActor) {
          req.actor = {
            ...cloudTenantActor,
            runId: runIdHeader ?? undefined,
          };
          recordVerifiedHttpCaller(req, { type: "board", source: cloudTenantActor.source, userId: cloudTenantActor.userId });
          next();
          return;
        }

        let session: BetterAuthSessionResult | null = null;
        try {
          session = await opts.resolveSession(req);
        } catch (err) {
          logger.warn(
            { err, method: req.method, url: req.originalUrl },
            "Failed to resolve auth session from request headers",
          );
        }
        if (session?.user?.id && session.session?.id) {
          const userId = session.user.id;
          const [isInstanceAdmin, memberships] = await Promise.all([
            readCachedInstanceAdmin(db, userId, () => db
              .select({ id: instanceUserRoles.id })
              .from(instanceUserRoles)
              .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
              .then((rows) => rows.length > 0)),
            loadActiveUserCompanyMemberships(db, userId),
          ]);
          req.actor = {
            type: "board",
            userId,
            sessionId: session.session.id,
            userName: session.user.name ?? null,
            userEmail: session.user.email ?? null,
            companyIds: memberships.map((row) => row.companyId),
            memberships,
            isInstanceAdmin,
            runId: runIdHeader ?? undefined,
            source: "session",
          };
          recordVerifiedHttpCaller(req, { type: "board", source: "session", userId });
          next();
          return;
        }
      }
      if (req.actor.source === "local_implicit") {
        const operatorPresent = !operatorCredential?.required
          || operatorCredential.hasOperatorHeader(req.headers)
          || operatorCredential.hasSocketToken(req.method, req.headers, req.query as Record<string, unknown>)
          || operatorCredential.hasDirectReadCookie(req.method, req.path, req.headers);
        const granted = operatorPresent && (await localBoundary?.grantsImplicitBoard(req.socket)) === true;
        if (!granted) req.actor = { type: "none", source: "none" };
        else recordVerifiedHttpCaller(req, { type: "board", source: "local_implicit", userId: "local-board" });
      }
      if (runIdHeader) req.actor.runId = runIdHeader;
      next();
      return;
    }

    const token = authHeader!.slice("bearer".length).trim();
    if (!token) {
      next(unauthorized("Empty bearer token; provide valid agent credentials and retry"));
      return;
    }

    const verifiedClaims = verifyLocalAgentJwt(token); if (verifiedClaims) recordVerifiedHttpCaller(req, { type: "agent", agentId: verifiedClaims.sub, companyId: verifiedClaims.company_id, runId: verifiedClaims.run_id, userId: verifiedClaims.responsible_user_id ?? undefined, source: "agent_jwt" });
    const authenticatedBoardKey = verifiedClaims ? null : await boardAuth.authenticateBoardApiKey(token);
    if (authenticatedBoardKey) {
      const { key: boardKey, access } = authenticatedBoardKey;
      touchBoardApiKeyInBackground(boardKey.id);
      const scopedCompanyIds = boardKey.companyId
        ? access.companyIds.filter((id) => id === boardKey.companyId)
        : access.companyIds;
      const scopedMemberships = boardKey.companyId
        ? access.memberships.filter((m) => m.companyId === boardKey.companyId)
        : access.memberships;
      const hasKeyRestriction = Boolean(
        boardKey.companyId || boardKey.lockedProfile || boardKey.scopes,
      );
      req.actor = {
        type: "board",
        userId: boardKey.userId,
        userName: access.user.name ?? null,
        userEmail: access.user.email ?? null,
        companyIds: scopedCompanyIds,
        memberships: scopedMemberships,
        isInstanceAdmin: hasKeyRestriction ? false : access.isInstanceAdmin,
        ignoreInstanceAdmin: hasKeyRestriction ? true : undefined,
        keyId: boardKey.id,
        keyCompanyId: boardKey.companyId ?? null,
        keyLockedProfile: boardKey.lockedProfile ?? null,
        keyScopes: boardKey.scopes ?? null,
        runId: runIdHeader || undefined,
        source: "board_key",
        };
        recordVerifiedHttpCaller(req, { type: "board", source: "board_key", userId: boardKey.userId, keyId: boardKey.id, companyId: boardKey.companyId ?? undefined });
        if (isCloudManagedInstance() && (!hasKeyRestriction && access.isInstanceAdmin || scopedCompanyIds.length)) {
        _res.once("finish", () => { if (_res.statusCode >= 200 && _res.statusCode < 400) idleApiActivity.record(); });
      }
      next();
      return;
    }

    const key = verifiedClaims
      ? null
      : await agentApiKeyAuthenticationStatement(db)
          .execute({ keyHash: hashToken(token) })
          .then((rows) => rows.find((row) => !row.expiresAt || row.expiresAt.getTime() > Date.now()) ?? null); if (key) recordVerifiedHttpCaller(req, { type: "agent", agentId: key.agentId, companyId: key.companyId, userId: key.responsibleUserId ?? undefined, source: "agent_key", keyId: key.id });

    if (!key) {
      const claims = verifiedClaims;
      if (!claims) {
        next(unauthorized(invalidAgentTokenMessage(token)));
        return;
      }

      const normalizedRunIdHeader = normalizeOptionalString(runIdHeader);
      const runHeaderMismatch = Boolean(normalizedRunIdHeader && normalizedRunIdHeader !== claims.run_id);
      const agentReadAt = Date.now();
      const agentReadPromise = loadAgentAuthentication(db, claims.sub);
      const runReadAt = Date.now();
      const runReadPromise = runHeaderMismatch || !isUuidLike(claims.run_id)
        ? Promise.resolve([])
        : loadAgentRunAuthentication(db, {
            runId: claims.run_id,
            companyId: claims.company_id,
            agentId: claims.sub,
          });
      const [agentRecord, [identityRun]] = await Promise.all([agentReadPromise, runReadPromise]);

      if (!agentRecord || agentRecord.companyId !== claims.company_id) {
        next(unauthorized("Agent record is missing or belongs to another company; obtain fresh credentials and retry"));
        return;
      }

      if (agentRecord.lifecycleHolds?.includes("setup")) {
        next(unauthorized("Agent setup is incomplete and cannot authenticate"));
        return;
      }
      if (agentRecord.status === "terminated") {
        next(unauthorized("Agent is terminated and cannot authenticate"));
        return;
      }
      if (agentRecord.status === "pending_approval") {
        next(unauthorized("Agent is pending approval and cannot authenticate"));
        return;
      }

      if (normalizedRunIdHeader && runHeaderMismatch) {
        await auditAgentJwtRunHeaderMismatch(db, {
          companyId: claims.company_id,
          agentId: claims.sub,
          claimRunId: claims.run_id,
          headerRunId: normalizedRunIdHeader,
          method: req.method,
          url: req.originalUrl,
        });
        next(
          unprocessable("X-Paperclip-Run-Id does not match signed agent JWT run_id", {
            code: "agent_jwt_run_id_mismatch",
            claimRunId: claims.run_id,
            headerRunId: normalizedRunIdHeader,
          }),
        );
        return;
      }

      if (!identityRun) {
        next(unauthorized("Agent run is missing or belongs to another company; obtain fresh credentials and retry"));
        return;
      }

      const isReadMethod = ["GET", "HEAD", "OPTIONS"].includes(req.method);
      const runIsActiveStatus = isHeartbeatRunRuntimeStatusActive(identityRun.status);
      if (agentRunWritesRevoked(identityRun) && (!isReadMethod || !runIsActiveStatus)) {
        const conversation = identityRun.contextSnapshot?.conversationMode === true;
        if (agentRunSupersededByFreshContinuation(identityRun)) {
          recordHttpRefusal(req, { status: 403, code: "agent_run_superseded", message: "A newer run continues this task. End the turn." }); _res.status(403).json({ error: "A newer run continues this task. End the turn.", code: "agent_run_superseded" });
          return;
        }
        recordHttpRefusal(req, { status: 403, code: conversation ? "conversation_turn_cancelled" : "agent_run_cancelled", message: conversation ? "This conversation turn was cancelled. End the turn." : "This run was cancelled. End the turn." }); _res.status(403).json({ error: conversation ? "This conversation turn was cancelled" : "This run was cancelled",
          code: conversation ? "conversation_turn_cancelled" : "agent_run_cancelled" });
        return;
      }
      if (!runIsActiveStatus) {
        next(unauthorized("Agent run is no longer active; obtain fresh credentials and retry"));
        return;
      }
      Object.assign(identityRun, await resolveRequestRunIdentity(db,
        { companyId: claims.company_id, agentId: claims.sub, runId: claims.run_id }, identityRun));
      if (claims.authorizing_user_id) {
        // This signed projection exists only for internal native tools. Recheck
        // the admitted run and current immutable binding on every API call.
        try {
          const { parseNativeExecutionInput } = await import("../vendor/paperclip-runner/index.js");
          const { museRunnerBroker } = await import("../services/muse-runner-broker.js");
          const [nativeRun] = await db.select({ status: heartbeatRuns.status, runtimeMode: heartbeatRuns.runtimeMode,
            nativeExecutionInput: sql<unknown>`${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput'`,
          }).from(heartbeatRuns).where(and(
            eq(heartbeatRuns.id, claims.run_id), eq(heartbeatRuns.companyId, claims.company_id), eq(heartbeatRuns.agentId, claims.sub),
          ));
          const execution = parseNativeExecutionInput(nativeRun?.nativeExecutionInput);
          if (nativeRun?.status !== "running" || nativeRun.runtimeMode !== "native" || execution.schema !== "paperclip.native-execution-input.v8"
            || execution.binding.runId !== claims.run_id || execution.binding.agentId !== claims.sub || execution.binding.companyId !== claims.company_id
            || await museRunnerBroker(db).authorizingUserIdForBinding(execution.provider.binding) !== claims.authorizing_user_id) {
            throw new Error("Muse internal tool authority mismatch");
          }
          await museRunnerBroker(db).assertRunAuthority(execution);
        } catch {
          recordHttpRefusal(req, { status: 403, message: "Muse native tool authority is unavailable" }); _res.status(403).json({ error: "Muse native tool authority is unavailable" });
          return;
        }
      }
      const onBehalfOfUserId = identityRun?.activeIdentityContextId
        ? identityRun.responsibleUserId
        : claims.responsible_user_id !== undefined
        ? normalizeOptionalString(claims.responsible_user_id)
        : isUuidLike(claims.run_id)
        ? normalizeOptionalString(identityRun?.responsibleUserId)
        : null;
      const onBehalfOfMemberships = await loadResponsibleUserMemberships(db, {
        companyId: claims.company_id,
        userId: onBehalfOfUserId,
      });

      req.actor = {
        type: "agent",
        agentId: claims.sub,
        companyId: claims.company_id,
        keyId: undefined,
        keyScope: normalizeAgentApiKeyScope(claims.key_scope),
        runId: claims.run_id,
        onBehalfOfUserId,
        ...(claims.authorizing_user_id ? { authorizingUserId: claims.authorizing_user_id } : {}),
        identityContextId: identityRun?.activeIdentityContextId ?? null,
        onBehalfOfMemberships,
        source: "agent_jwt",
      };
      // Refresh after resolveRequestRunIdentity so the log line carries the
      // final responsible user, not the pre-resolution claim.
      recordVerifiedHttpCaller(req, {
        type: "agent",
        source: "agent_jwt",
        agentId: claims.sub,
        companyId: claims.company_id,
        runId: claims.run_id,
        userId: onBehalfOfUserId ?? undefined,
      });
      if (
        typeof agentRecord.id === "string"
        && typeof agentRecord.role === "string"
        && "permissions" in agentRecord
      ) {
        seedActorAuthorizationContext(req.actor, {
          db,
          agent: {
            id: agentRecord.id,
            companyId: agentRecord.companyId,
            role: agentRecord.role,
            status: agentRecord.status,
            reportsTo: agentRecord.reportsTo ?? null,
            permissions: agentRecord.permissions,
            readAt: agentReadAt,
          },
          ...(!runHeaderMismatch && (!identityRun || "executionPolicy" in identityRun)
            ? {
                runPolicy: {
                  runId: claims.run_id,
                  companyId: claims.company_id,
                  agentId: claims.sub,
                  executionPolicy: identityRun?.executionPolicy ?? null,
                  readAt: runReadAt,
                },
              }
            : {}),
        }, _res);
      }
      next();
      return;
    }

    const agentRecord = key.agentRecord;
    touchAgentApiKeyInBackground(key.id);

    if (!agentRecord || agentRecord.companyId !== key.companyId) {
      next(unauthorized("Agent record is missing or belongs to another company; obtain fresh credentials and retry"));
      return;
    }
    if (agentRecord.lifecycleHolds?.includes("setup")) {
      next(unauthorized("Agent setup is incomplete and cannot authenticate"));
      return;
    }
    if (agentRecord.status === "terminated") {
      next(unauthorized("Agent is terminated and cannot authenticate"));
      return;
    }
    if (agentRecord.status === "pending_approval") {
      next(unauthorized("Agent is pending approval and cannot authenticate"));
      return;
    }

    const responsibleUserId = normalizeOptionalString(key.responsibleUserId);
    if (!responsibleUserId) {
      await auditAgentKeyMissingResponsibleUser(db, {
        companyId: key.companyId,
        agentId: key.agentId,
        keyId: key.id,
        method: req.method,
        url: req.originalUrl,
      });
      next(forbidden("Responsible user is unavailable for this agent key", {
        code: "RESPONSIBLE_USER_UNAVAILABLE",
      }));
      return;
    }

    req.actor = {
      type: "agent",
      agentId: key.agentId,
      companyId: key.companyId,
      keyId: key.id,
      keyScope: normalizeAgentApiKeyScope(key.scopeConfig),
      onBehalfOfUserId: responsibleUserId,
      onBehalfOfMemberships: await loadResponsibleUserMemberships(db, {
        companyId: key.companyId,
        userId: responsibleUserId,
      }),
      runId: runIdHeader || undefined,
      source: "agent_key",
      };
      recordVerifiedHttpCaller(req, {
        type: "agent",
        source: "agent_key",
        agentId: key.agentId,
        keyId: key.id,
        companyId: key.companyId,
        userId: responsibleUserId,
      });
    if (isCloudManagedInstance() && req.actor.onBehalfOfMemberships?.length) {
      _res.once("finish", () => { if (_res.statusCode >= 200 && _res.statusCode < 400) idleApiActivity.record(); });
    }
    next();
  };
  return async (req, res, next) => {
    // Health and task-drain requests bypass tenant admission, but resolving
    // their actor can still write users, companies, memberships and key usage.
    // Finish all authentication before entering the next handler: the report
    // must count concurrent authentication, without counting its own auth.
    const finish = beginIdleTrackedWork();
    let continueRequest: (() => void) | undefined;
    try {
      await authenticate(req, res, (error?: unknown) => {
        if (error) finishCloudBootstrapDiagnostics("failed");
        continueRequest = () => next(error);
      });
    } catch (error) {
      finishCloudBootstrapDiagnostics("failed");
      throw error;
    } finally {
      finish();
    }
    continueRequest?.();
  };
}

/**
 * Minimal header accessor `resolveCloudTenantActor` needs. Express `Request`
 * satisfies it directly; websocket upgrade paths adapt a raw
 * `IncomingMessage` with {@link cloudActorHeaderSourceFromHeaders} since
 * trusted-header authentication must work identically for upgrades — a
 * cloud-proxied browser has no local Better Auth session to fall back on.
 */
export interface CloudActorHeaderSource {
  header(name: string): string | undefined;
}

/** Adapts a raw header map (e.g. `IncomingMessage.headers`) to {@link CloudActorHeaderSource}. */
export function cloudActorHeaderSourceFromHeaders(
  headers: Record<string, string | string[] | undefined>,
): CloudActorHeaderSource {
  return {
    header(name: string) {
      const value = headers[name.toLowerCase()];
      return Array.isArray(value) ? value[0] : value;
    },
  };
}

/**
 * Trusted-header actor resolution with bounded transient-connection retries.
 * The tenant sync inside is idempotent end to end — every write is an
 * upsert/on-conflict/delete and the write debounce records only after the
 * whole sync succeeds — so replaying it after a dropped connection is safe,
 * and turns a golden-path authentication 500 into a served request.
 */
export async function resolveCloudTenantActor(
  db: Db,
  req: CloudActorHeaderSource,
): Promise<Express.Request["actor"] | null> {
  return measureCloudBootstrapPhase("owner.authentication", () =>
    retryIdempotentDatabaseOperation(() => resolveCloudTenantActorOnce(db, req)));
}

async function resolveCloudTenantActorOnce(
  db: Db,
  req: CloudActorHeaderSource,
): Promise<Express.Request["actor"] | null> {
  const credential = presentedCloudTenantCredential((name) => req.header(name));
  if (!credential) return null;

  const userId = requiredCloudHeader(req, "x-paperclip-cloud-user-id");
  const userEmail = requiredCloudHeader(req, "x-paperclip-cloud-user-email").toLowerCase();
  const stackId = requiredCloudHeader(req, "x-paperclip-cloud-stack-id");
  if (!cloudTenantStackIdAccepted(credential, stackId)) {
    logger.warn("Rejected Cloud trusted headers that do not name this workspace");
    return null;
  }
  const stackRole = stackMembershipRole(req.header("x-paperclip-cloud-stack-role"));
  const userName = req.header("x-paperclip-cloud-user-name")?.trim() || userEmail;
  const paperclipCompanyId = req.header("x-paperclip-cloud-paperclip-company-id")?.trim();
  const paperclipCompanyName = req
    .header("x-paperclip-cloud-paperclip-company-name")
    ?.trim();
  const companyId = cloudTenantCompanyId(stackId);
  const companyName = paperclipCompanyName || humanizeCloudStackSlug(stackId);
  const membershipRole = stackRole === "owner" || stackRole === "admin" ? "owner" : stackRole;
  const syncFingerprint = JSON.stringify([
    userEmail, userName, stackId, stackRole, paperclipCompanyId ?? "", paperclipCompanyName ?? "",
  ]);
  let effectiveMembership: { companyId: string; membershipRole: string | null; status: string } = {
    companyId,
    membershipRole,
    status: "active",
  };

  // Earlier cloud_tenant builds granted every tenant user `instance_admin`.
  // Stale rows from those deployments would still elevate this user through
  // the BetterAuth session path, board API keys, and the authorization
  // service's own instanceUserRoles lookup — so actively purge them on every
  // trusted-header authentication instead of merely no longer inserting them.
  //
  // Every request runs this path, static files included. The membership read
  // below reports whether such a row exists, so the purge runs only when one
  // does, or when that read cannot tell. A loaded database then costs one
  // round trip per request rather than three in a row.
  const membershipRowsRead = measureCloudBootstrapPhase("owner.memberships_read", () => loadCloudTenantMembershipsWithStaleAdmin(db, userId));
  const purgeStaleInstanceAdmin = () => measureCloudBootstrapPhase("owner.stale_admin_purge", async () => {
    await withScopedMembershipCacheInvalidation(db, { userId }, async () => {
      await db
        .delete(instanceUserRoles)
        .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")));
    });
    invalidateInstanceAdminReadCache(db, userId);
  });
  const purge = membershipRowsRead.then(
    (rows) => rows.length === 0 || rows.some((row) => row.staleInstanceAdmin) ? purgeStaleInstanceAdmin() : undefined,
    () => purgeStaleInstanceAdmin(),
  );
  // The same promise for every request that shares one pending per-user sync.
  const tenantSync = syncCloudTenantWrites(db, userId, syncFingerprint, async () => {
    const now = new Date();
    await measureCloudBootstrapPhase("owner.user_upsert", () => db
      .insert(authUsers)
      .values({
        id: userId,
        name: userName,
        email: userEmail,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: authUsers.id,
        set: { name: userName, email: userEmail, emailVerified: true, updatedAt: now },
        setWhere: sql`${authUsers.name} is distinct from ${userName}
          or ${authUsers.email} is distinct from ${userEmail}
          or ${authUsers.emailVerified} is distinct from true`,
      }));

    await measureCloudBootstrapPhase("owner.company_setup", async () => {
      await measureCloudBootstrapPhase("owner.company_insert", () => insertCloudTenantCompany(db, { companyId, companyName, stackId, now }));
      if (paperclipCompanyName) {
        await measureCloudBootstrapPhase("owner.company_name_repair", () => repairCloudTenantCompanyName(db, {
          companyId,
          paperclipCompanyId,
          paperclipCompanyName,
          now,
        }));
      }
      // Derive any legacy prefix from the repaired name, preserving the helper's
      // exact legacy-marker guards and the operator's own edits.
      await measureCloudBootstrapPhase("owner.company_defaults_repair", () => repairCloudTenantCompanyProvisionDefaults(db, { companyId, stackId, now }));
    });

    const userScope = { companyId, principalType: "user" as const, principalId: userId };
    const membershipFilter = and(
      eq(companyMemberships.companyId, companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, userId),
    );
    effectiveMembership = await measureCloudBootstrapPhase("owner.membership_transaction", async () => {
      const [current] = await db.select({
        status: companyMemberships.status,
        membershipRole: companyMemberships.membershipRole,
      }).from(companyMemberships).where(membershipFilter).then(rows => rows, () => []);
      if (current?.status === "active" && current.membershipRole === membershipRole) {
        return { companyId, membershipRole, status: "active" };
      }
      return withScopedMembershipCacheInvalidation(db, userScope, () => db.transaction(async tx => {
        const [existing] = await tx.select({
          status: companyMemberships.status,
          membershipRole: companyMemberships.membershipRole,
        }).from(companyMemberships).where(membershipFilter).for("update");
        if (!existing || existing.status !== "active" || existing.membershipRole === "viewer") {
          await notifyChatCompanyAuthorityChange(tx, { companyId });
          await notifyMuseContactVerification(tx, { companyId, operatorId: userId });
        }
        return tx
          .insert(companyMemberships)
          .values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole, updatedAt: now })
          .onConflictDoUpdate({
            target: [companyMemberships.companyId, companyMemberships.principalType, companyMemberships.principalId],
            set: { status: "active", membershipRole, updatedAt: now },
            setWhere: sql`${companyMemberships.status} is distinct from 'active'
              or ${companyMemberships.membershipRole} is distinct from ${membershipRole}`,
          })
          .returning({ companyId: companyMemberships.companyId, membershipRole: companyMemberships.membershipRole, status: companyMemberships.status })
          .then((rows) => rows[0] ?? { companyId, membershipRole, status: "active" });
      }));
    });
    dropLocalMembershipAndGrantReadCache(db, userScope);

    await measureCloudBootstrapPhase("owner.permission_grants", () =>
      withScopedMembershipCacheInvalidation(db, userScope, () => ensureHumanRoleDefaultGrants(db, {
        companyId,
        principalId: userId,
        membershipRole: effectiveMembership.membershipRole ?? membershipRole,
        grantedByUserId: null,
      })));
    dropLocalMembershipAndGrantReadCache(db, userScope);
  });
  // Handled at once: the decision below attaches its handler only after the
  // membership read returns.
  tenantSync.catch(() => {});
  // A request waits for the sync only when its authority depends on it: a new
  // user, or a role or status change. When the stored primary membership
  // already grants exactly this authority, the sync cannot change the actor,
  // so it finishes in the background. Otherwise one open transaction holding
  // this user's rows queues every request of the user, static files included,
  // behind the shared per-user sync.
  const tenantSyncForRequest = membershipRowsRead.then(
    (rows) => {
      const primary = rows.find((row) => row.companyId === companyId && row.status === "active"
        && row.membershipRole === membershipRole);
      if (!primary) return tenantSync;
      finishCloudTenantSyncInBackground(tenantSync, { userId, stackId });
      // Missing default grants deny the user, so this request waits for the
      // grant insert alone, bounded, and never for the rest of the sync.
      // A failed repair never fails the request: authorization still denies
      // what a missing grant covers, and the background sync retries it.
      return missesDefaultGrants(primary.grantedPermissionKeys, membershipRole)
        ? repairCloudTenantDefaultGrants(db, { companyId, userId, membershipRole }).catch((err) => {
          logger.warn({ err, userId, stackId }, "Cloud tenant default grant repair failed; the sync retries it");
        })
        : undefined;
    },
    () => tenantSync,
  );

  // The stack's seeded company is only where Cloud provisioned this user.
  // Companies created afterwards on the instance (imports, in-app company
  // creation) attach real membership rows for the user, so union those with
  // the pinned primary — the same active-membership scope a locally
  // authenticated session actor carries. Strictly this user's own rows; the
  // membership-creating flows seed their own permission grants, so nothing
  // needs seeding per request here. The sync above writes only the primary
  // company's membership, which this read excludes, so it need not wait for
  // the sync. A read failure degrades to the pinned primary instead of
  // blocking authentication, mirroring the fail-closed owner-elevation
  // resolution below.
  const additionalMembershipsRead: Promise<{ companyId: string; membershipRole: string | null; status: string }[]> =
    membershipRowsRead.then(
      (rows) => rows
        .filter((row) => row.companyId !== companyId)
        .map((row) => ({ companyId: row.companyId, membershipRole: row.membershipRole, status: row.status })),
      (err) => {
        logger.warn(
          { err, userId, stackId },
          "Failed to load cloud tenant user's company memberships; scoping actor to the stack's primary company",
        );
        return [];
      },
    );
  // Computed per request, never persisted: the stack owner is elevated to
  // instance admin of their own dedicated instance only while the
  // `enableOwnerInstanceAdmin` flag is on. Non-owner stack roles stay
  // company-scoped. Turning the flag off de-elevates on the next request —
  // there is no role row to clean up.
  const ownerInstanceAdminRead = measureCloudBootstrapPhase("owner.settings_read", () => resolveOwnerInstanceAdmin(db, stackRole));

  // Settle every started statement before an error leaves: the caller stops
  // counting authentication work for idle and drain checks when this throws,
  // and the owner-settings read can insert the missing settings row.
  const [purged, synced, membershipsRead, ownerRead] = await Promise.allSettled([
    purge,
    measureCloudBootstrapPhase("owner.sync_wait", () => tenantSyncForRequest),
    additionalMembershipsRead,
    ownerInstanceAdminRead,
  ]);
  if (purged.status === "rejected") throw purged.reason;
  if (synced.status === "rejected") throw synced.reason;
  if (membershipsRead.status === "rejected") throw membershipsRead.reason;
  if (ownerRead.status === "rejected") throw ownerRead.reason;
  const additionalMemberships = membershipsRead.value;
  const isInstanceAdmin = ownerRead.value;
  const supportSession = req.header("x-paperclip-cloud-support-session")?.trim() === "1";
  // Like the role, these grants belong to this authenticated request only.
  // Never persist them in the membership sync or its debounce cache.
  const grants = supportSession ? undefined : req.header("x-paperclip-cloud-experimental-grants");

  return {
    type: "board",
    userId,
    userName,
    userEmail,
    companyIds: [companyId, ...additionalMemberships.map((row) => row.companyId)],
    memberships: [
      {
        companyId,
        membershipRole: effectiveMembership.membershipRole ?? membershipRole,
        status: effectiveMembership.status,
      },
      ...additionalMemberships,
    ],
    isInstanceAdmin,
    canManageExperimentalSettings: stackRole === "admin",
    source: "cloud_tenant",
    // Paperclip staff entering through Cloud's audited admin stack login.
    // Trusted only on this path: the marker rides with the verified tenant
    // token, and Cloud drops browser-supplied `x-paperclip-cloud-*` headers.
    ...(supportSession ? { supportSession: true } : {}),
    ...(grants ? { experimentalFeatureGrants: grants.split(",").map(key => key.trim()) } : {}),
  };
}

// Requests of one user share one sync promise. Track and report each shared
// sync once, so a long-blocked sync does not gain a handler per request.
const backgroundCloudTenantSyncs = new WeakSet<Promise<void>>();

function finishCloudTenantSyncInBackground(sync: Promise<void>, context: { userId: string; stackId: string }) {
  if (backgroundCloudTenantSyncs.has(sync)) return;
  backgroundCloudTenantSyncs.add(sync);
  // Idle and drain checks still count the writes until they settle.
  const finish = beginIdleTrackedWork();
  sync
    .catch((err) => logger.warn({ err, ...context }, "Cloud tenant sync failed; the next request retries it"))
    .finally(finish);
}

function requiredCloudHeader(req: CloudActorHeaderSource, name: string): string {
  const value = req.header(name)?.trim();
  if (!value) {
    throw new Error(`Missing trusted Cloud tenant header ${name}`);
  }
  return value;
}

function stackMembershipRole(value: string | undefined): "owner" | "admin" | "member" | "support" {
  if (value === "owner" || value === "admin" || value === "member" || value === "support") {
    return value;
  }
  throw new Error("Invalid trusted Cloud tenant stack role");
}

function cloudTenantCompanyId(stackId: string): string {
  return cloudTenantPrimaryCompanyId(stackId);
}

export function humanizeCloudStackSlug(stackId: string): string {
  const slug = stackId
    .trim()
    .replace(/^paperclip-stack-/i, "")
    .replace(/^stack-/i, "");
  const displayName = slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join(" ");
  return displayName || "Workspace";
}

export function isKnownBadCloudCompanyName(
  name: string,
  ids: { companyId: string; paperclipCompanyId?: string },
): boolean {
  const normalized = name.trim();
  return (
    /^paperclip-stack-.+/i.test(normalized) ||
    /^stack-.+\s+paperclip$/i.test(normalized) ||
    normalized === ids.companyId ||
    (ids.paperclipCompanyId !== undefined &&
      normalized === ids.paperclipCompanyId)
  );
}

async function repairCloudTenantCompanyName(
  db: Db,
  input: {
    companyId: string;
    paperclipCompanyId?: string;
    paperclipCompanyName: string;
    now: Date;
  },
): Promise<void> {
  try {
    const existing = await db
      .select({ name: companies.name })
      .from(companies)
      .where(eq(companies.id, input.companyId))
      .then((rows) => rows[0]);
    if (
      !existing ||
      !isKnownBadCloudCompanyName(existing.name, {
        companyId: input.companyId,
        paperclipCompanyId: input.paperclipCompanyId,
      })
    ) {
      return;
    }
    await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(companies)
        .set({ name: input.paperclipCompanyName, updatedAt: input.now })
        .where(
          and(
            eq(companies.id, input.companyId),
            // A user may rename the company between the read above and this
            // repair. Match the exact observed machine name so that concurrent
            // genuine renames always win.
            eq(companies.name, existing.name),
          ),
        )
        .returning({ id: companies.id });
      if (!updated) return;

      await tx.insert(activityLog).values({
        companyId: input.companyId,
        actorType: "system",
        actorId: "cloud-tenant-auth",
        action: "company.updated",
        entityType: "company",
        entityId: input.companyId,
        details: {
          source: "cloud_tenant_auth",
          reason: "legacy_machine_name_repair",
          previousName: existing.name,
          name: input.paperclipCompanyName,
        },
      });
    });
  } catch (err) {
    logger.warn(
      { err, companyId: input.companyId },
      "Failed to repair legacy Cloud tenant company name",
    );
  }
}

/**
 * Claims the tenant company row for this stack.
 *
 * The prefix derives from the company name, exactly as it does for a
 * self-hosted company. Each prefix attempt gets its own transaction so
 * concurrent requests cannot see a new company before its skills exist.
 * A warm standby already created this company with its skills; the claim
 * then only gives it the claim's name and prefix.
 */
async function insertCloudTenantCompany(
  db: Db,
  input: { companyId: string; companyName: string; stackId: string; now: Date },
): Promise<void> {
  const base = deriveIssuePrefixBase(input.companyName);
  for (let attempt = 1; attempt <= MAX_ISSUE_PREFIX_ATTEMPTS; attempt += 1) {
    try {
      const issuePrefix = `${base}${issuePrefixSuffixForAttempt(attempt)}`;
      const adopted = await db.transaction(async tx => {
        const [created] = await tx.insert(companies).values({
          id: input.companyId,
          name: input.companyName,
          description: null,
          status: "active",
          issuePrefix,
          updatedAt: input.now,
        }).onConflictDoNothing({ target: companies.id }).returning({ id: companies.id });
        if (created?.id) {
          const { initializeCompanySkills } = await import("../services/company-skills.js");
          await initializeCompanySkills(tx, created.id);
          return false;
        }
        if (!cloudStandbyCompanyMayBeUnclaimed()) return false;
        return adoptCloudStandbyCompany(tx, {
          stackId: input.stackId,
          companyName: input.companyName,
          issuePrefix,
          now: input.now,
        });
      });
      if (adopted) clearCloudStandbyCompanyMayBeUnclaimed();
      return;
    } catch (error) {
      if (!isIssuePrefixConflict(error)) throw error;
    }
  }
  throw new Error("Unable to allocate a unique issue prefix for the tenant company");
}

/**
 * One-time repair for companies claimed by a pre-name-derivation build.
 *
 * Those companies carry an opaque hash prefix and a placeholder description
 * that the operator never chose. Re-derive the prefix from the company's
 * current name, re-key the stored issue identifiers onto it, and drop
 * the placeholder. Both guards stop matching once the repair lands, so a later
 * pass is a no-op.
 */
async function repairCloudTenantCompanyProvisionDefaults(
  db: Db,
  input: { companyId: string; stackId: string; now: Date },
): Promise<void> {
  try {
    const existing = await db
      .select({
        name: companies.name,
        issuePrefix: companies.issuePrefix,
        description: companies.description,
      })
      .from(companies)
      .where(eq(companies.id, input.companyId))
      .then((rows) => rows[0]);
    if (!existing) return;

    const legacyPrefix = legacyProvisionedIssuePrefix(input.stackId);
    const legacyDescription = existing.description?.startsWith(LEGACY_PROVISIONED_DESCRIPTION_PREFIX)
      ? existing.description
      : null;
    if (existing.issuePrefix !== legacyPrefix) {
      if (!legacyDescription) return;
      // The prefix was already re-derived, so only the placeholder is left.
      await db
        .update(companies)
        .set({ description: null, updatedAt: input.now })
        .where(and(
          eq(companies.id, input.companyId),
          eq(companies.description, legacyDescription),
        ));
      return;
    }

    await db.transaction(async (tx) => {
      const candidate = await pickAvailableIssuePrefix(tx, deriveIssuePrefixBase(existing.name));
      if (!candidate || candidate === legacyPrefix) return;

      const [updated] = await tx
        .update(companies)
        .set({
          issuePrefix: candidate,
          ...(legacyDescription ? { description: null } : {}),
          updatedAt: input.now,
        })
        .where(and(
          eq(companies.id, input.companyId),
          // A user may rename the company between the read above and this
          // repair. Match the exact observed legacy prefix so that concurrent
          // genuine renames always win.
          eq(companies.issuePrefix, legacyPrefix),
        ))
        .returning({ id: companies.id });
      if (!updated) return;

      const rekeyed = await rekeyCompanyIssueIdentifiers(tx, {
        companyId: input.companyId,
        fromPrefix: legacyPrefix,
        toPrefix: candidate,
      });

      await tx.insert(activityLog).values({
        companyId: input.companyId,
        actorType: "system",
        actorId: "cloud-tenant-auth",
        action: "company.updated",
        entityType: "company",
        entityId: input.companyId,
        details: {
          source: "cloud_tenant_auth",
          reason: "legacy_provision_defaults_repair",
          previousIssuePrefix: legacyPrefix,
          issuePrefix: candidate,
          descriptionCleared: legacyDescription !== null,
          issuesRekeyed: rekeyed.issues,
        },
      });
    });
  } catch (err) {
    logger.warn(
      { err, companyId: input.companyId },
      "Failed to repair legacy tenant company provisioning defaults",
    );
  }
}

export function requireBoard(req: Express.Request) {
  return req.actor.type === "board";
}

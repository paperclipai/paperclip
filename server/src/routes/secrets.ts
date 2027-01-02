import { Router, type Response } from "express";
import { agents, companyMemberships, companySecretProposals, issues as issuesTable, teams, type Db } from "@paperclipai/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  addSecretAccessMemberSchema,
  createSecretProviderConfigSchema,
  createSecretSchema,
  createUserSecretDefinitionSchema,
  createUserSecretValueSchema,
  remoteSecretImportPreviewSchema,
  remoteSecretImportSchema,
  rotateSecretSchema,
  rotateUserSecretValueSchema,
  secretProviderConfigDiscoveryPreviewSchema,
  secretTeamBindingInputSchema,
  updateSecretAccessMemberSchema,
  updateSecretProviderConfigSchema,
  updateSecretSchema,
  updateUserSecretDefinitionSchema,
  updateUserSecretValueSchema,
  type SecretVisibility,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { assertBoard, assertBoardOrAgent, assertCompanyAccess, getAccessibleResource } from "./authz.js";
import { logActivity, secretService } from "../services/index.js";
import { teamService } from "../services/teams.js";
import { createSecretProposalsService } from "../services/secret-proposals.js";
import { getConfiguredSecretProvider } from "../secrets/configured-provider.js";
import { forbidden, notFound, unauthorized, unprocessable } from "../errors.js";
import { authorizationDeniedDetails } from "../services/authorization.js";
import { getActorTeamIds, getEffectiveActorTeamIds } from "../services/authorization-read-scope.js";
import { accessService } from "../services/access.js";
import { heartbeatService } from "../services/heartbeat.js";
import { issueService } from "../services/issues.js";
import type { IssueAssignmentWakeupDeps } from "../services/issue-assignment-wakeup.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { notifySecretProposalResolution } from "../services/secret-proposal-notifications.js";
import {
  assertCanResolveProposal,
  isActorResponsibleUserForProposal,
} from "../services/secret-proposal-authorization.js";
import {
  evaluateUserSecretAccess,
  isRestrictedSecret,
  isTeamAuthorizedForRestrictedSecret,
} from "../services/secret-access.js";
import { agentInstructionsBundleMode } from "../services/agent-instructions.js";

type SecretRoutesDeps = {
  heartbeat?: IssueAssignmentWakeupDeps;
  issues?: Pick<ReturnType<typeof issueService>, "getById" | "addComment">;
};

const DEFAULT_PROPOSAL_LIST_LIMIT = 100;
const MAX_PROPOSAL_LIST_LIMIT = 200;

function proposalListPage(query: Record<string, unknown>) {
  const rawLimit = query.limit;
  const rawOffset = query.offset;
  if (rawLimit !== undefined && (typeof rawLimit !== "string" || !/^\d+$/.test(rawLimit))) {
    throw unprocessable("limit must be a positive integer");
  }
  if (rawOffset !== undefined && (typeof rawOffset !== "string" || !/^\d+$/.test(rawOffset))) {
    throw unprocessable("offset must be a non-negative integer");
  }
  const requestedLimit = rawLimit === undefined ? DEFAULT_PROPOSAL_LIST_LIMIT : Number.parseInt(rawLimit, 10);
  if (requestedLimit < 1) throw unprocessable("limit must be a positive integer");
  return {
    limit: Math.min(requestedLimit, MAX_PROPOSAL_LIST_LIMIT),
    offset: rawOffset === undefined ? 0 : Number.parseInt(rawOffset, 10),
  };
}

function setProposalPaginationHeaders(
  res: Response,
  page: { limit: number; offset: number },
  hasMore: boolean,
) {
  res.setHeader("X-Page-Limit", String(page.limit));
  res.setHeader("X-Page-Offset", String(page.offset));
  if (hasMore) res.setHeader("X-Next-Offset", String(page.offset + page.limit));
}

function hasSecretDefinitionAdminAccess(req: Parameters<typeof assertBoard>[0], companyId: string) {
  assertBoard(req);
  assertCompanyAccess(req, companyId);
  if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return true;
  const membership = req.actor.memberships?.find((item) => item.companyId === companyId);
  return membership?.status === "active" && ["owner", "admin"].includes(String(membership.membershipRole));
}

function assertSecretDefinitionAdmin(req: Parameters<typeof assertBoard>[0], companyId: string) {
  if (hasSecretDefinitionAdminAccess(req, companyId)) return;
  throw forbidden("Company admin access required");
}

function assertNonViewerInline(req: Parameters<typeof assertBoard>[0], companyId: string) {
  assertBoard(req);
  assertCompanyAccess(req, companyId);
  if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
  const membership = req.actor.memberships?.find((item) => item.companyId === companyId);
  if (membership) {
    if (membership.status !== "active") {
      throw forbidden("Active company membership required");
    }
    if (membership.membershipRole === "viewer") {
      throw forbidden("Viewer membership does not grant secret access");
    }
  }
}

async function assertNonViewerCompanySecretAccess(
  db: Db,
  req: Parameters<typeof assertBoard>[0],
  companyId: string,
) {
  assertNonViewerInline(req, companyId);
  if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
  if (req.actor.memberships?.some((item) => item.companyId === companyId)) return;
  if (
    req.actor.userId &&
    req.actor.userId !== "board" &&
    typeof (db as { select?: unknown })?.select === "function"
  ) {
    const [row] = await db
      .select({
        status: companyMemberships.status,
        membershipRole: companyMemberships.membershipRole,
      })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, req.actor.userId),
        ),
      )
      .limit(1);
    if (row && (row.status !== "active" || row.membershipRole === "viewer")) {
      throw forbidden("Viewer membership does not grant secret access");
    }
  }
}

function assertCompanySecretWrite(req: Parameters<typeof assertBoard>[0], companyId: string) {
  assertNonViewerInline(req, companyId);
}

function currentUserId(req: Parameters<typeof assertBoard>[0]) {
  assertBoard(req);
  if (req.actor.userId) return req.actor.userId;
  throw unauthorized("User identity required for user-specific secrets");
}

function boardActorUser(req: Parameters<typeof assertBoard>[0]) {
  assertBoard(req);
  return { userId: req.actor.userId ?? null, agentId: null };
}

function userSecretDefinitionActivityActor(req: Parameters<typeof assertBoard>[0]) {
  assertBoard(req);
  if (req.actor.userId) {
    return { actorType: "user" as const, actorId: req.actor.userId };
  }
  return { actorType: "system" as const, actorId: req.actor.source ?? "board" };
}

export function secretRoutes(db: Db, deps: SecretRoutesDeps = {}) {
  const router = Router();
  const svc = secretService(db);
  const proposals = createSecretProposalsService(db);
  const access = accessService(db);
  const issues = deps.issues ?? issueService(db);
  const heartbeat = deps.heartbeat ?? heartbeatService(db);
  const runRedactions = createRunSecretRedactionRegistry(db);
  const defaultProvider = getConfiguredSecretProvider();

  async function resolveActorTeamIds(
    companyId: string,
    subjectType: "user" | "agent",
    subjectId: string | null | undefined,
  ): Promise<string[]> {
    if (!subjectId || typeof (db as { select?: unknown })?.select !== "function") return [];
    return getActorTeamIds(db, companyId, subjectType, subjectId);
  }

  async function getAccessibleCompanyOrTeamSecret(
    req: Parameters<typeof assertBoard>[0],
    res: Response,
    secretId: string,
    operation: "read" | "rotate" | "update" | "usage" | "access_events" | "manage_access" | "delete",
  ) {
    const fetched = await svc.getById(secretId);
    const existing = await getAccessibleResource(req, res, fetched, "Secret not found");
    if (!existing) return null;
    await assertNonViewerCompanySecretAccess(db, req, existing.companyId);

    const scope = existing.scope ?? "company";
    if (scope !== "company" && scope !== "team" && scope !== "restricted") {
      res.status(404).json({ error: "Secret not found" });
      return null;
    }

    const restricted = isRestrictedSecret({
      scope,
      visibility: (existing as { visibility?: string }).visibility ?? (scope === "team" ? "private" : "open"),
    });

    if (!restricted) {
      if (
        operation === "manage_access" ||
        (operation === "update" && req.body?.visibility === "private")
      ) {
        const isCreator = Boolean(existing.createdByUserId && existing.createdByUserId === req.actor.userId);
        if (!isCreator && !hasSecretDefinitionAdminAccess(req, existing.companyId)) {
          throw forbidden("Only the secret creator or a company admin can restrict an open company secret");
        }
      }
      return existing;
    }

    // Fallback when unit tests pass an empty mock db object
    if (typeof (db as { select?: unknown })?.select !== "function") {
      if (
        (existing as { privacyOwnerUserId?: string | null }).privacyOwnerUserId &&
        (existing as { privacyOwnerUserId?: string | null }).privacyOwnerUserId === req.actor.userId
      ) {
        return existing;
      }
      res.status(404).json({ error: "Secret not found" });
      return null;
    }

    const isCompanyAdmin = hasSecretDefinitionAdminAccess(req, existing.companyId);
    const accessEval = await evaluateUserSecretAccess(db, existing, req.actor.userId, {
      isCompanyAdmin,
      isLocalImplicitOrInstanceAdmin:
        req.actor.source === "local_implicit" || Boolean(req.actor.isInstanceAdmin),
    });

    // Narrow admin cleanup carve-out for departed users' orphaned private secrets:
    // allows ONLY delete or disabling/archiving, never reading/rotating/opening/binding.
    const isOrphanStatusOnlyUpdate =
      operation === "update" &&
      Object.keys(req.body ?? {}).length > 0 &&
      Object.keys(req.body ?? {}).every((k) => k === "status") &&
      ["disabled", "archived"].includes(String(req.body?.status));

    if (!accessEval.allowed) {
      if (accessEval.canAdminCleanupOrphan && (operation === "delete" || isOrphanStatusOnlyUpdate)) {
        return existing;
      }
      res.status(404).json({ error: "Secret not found" });
      return null;
    }

    if (
      (operation === "rotate" ||
        operation === "update" ||
        operation === "manage_access" ||
        operation === "delete") &&
      accessEval.accessLevel !== "manage"
    ) {
      throw forbidden("Manage access is required to modify, rotate, or delete this restricted secret", {
        code: "secret_manage_required",
      });
    }

    return existing;
  }

  async function assertSecretCatalogReadAllowed(req: Parameters<typeof assertBoard>[0], companyId: string) {
    const decision = await access.decide({
      actor: req.actor,
      action: "secrets:read",
      resource: { type: "company", companyId },
    });
    if (decision.allowed) return;
    throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
  }

  function agentSecretContext(req: Parameters<typeof assertBoard>[0]) {
    if (req.actor.type !== "agent" || !req.actor.agentId || !req.actor.companyId || !req.actor.runId) {
      throw forbidden("Run-bound agent authentication required");
    }
    return {
      companyId: req.actor.companyId,
      agentId: req.actor.agentId,
      actorSource: req.actor.source === "agent_jwt" ? "agent_jwt" as const : "agent_key" as const,
      keyId: req.actor.keyId ?? null,
      keyScope: req.actor.keyScope ?? null,
      heartbeatRunId: req.actor.runId,
      responsibleUserId: req.actor.onBehalfOfUserId ?? null,
    };
  }

  async function proposalAgentContext(req: Parameters<typeof assertBoard>[0]) {
    const context = agentSecretContext(req);
    if (req.actor.source !== "agent_jwt" || req.actor.keyScope?.kind === "task_bridge" || req.actor.keyScope?.kind === "skill_test") {
      throw forbidden("Secret proposals require a verified run-bound agent token");
    }
    const decision = await access.decide({
      actor: req.actor,
      action: "secrets:propose",
      resource: { type: "company", companyId: context.companyId },
    });
    if (!decision.allowed) {
      throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
    }
    return context;
  }

  function agentProposalView(row: Awaited<ReturnType<typeof proposals.listForAgent>>[number]) {
    const { valueFingerprintSha256: _fingerprint, valueLength: _length, ...safe } = row;
    return safe;
  }

  async function bindingApprovalDecision(req: Parameters<typeof assertBoard>[0], proposal: {
    kind: string;
    targetId: string | null;
    proposedByAgentId?: string | null;
    selfEnvVarName?: string | null;
  }) {
    if (proposal.kind === "secret") {
      if (!proposal.selfEnvVarName) return null;
      if (!proposal.proposedByAgentId) throw unprocessable("Secret proposal agent is missing");
      return access.decide({
        actor: req.actor,
        action: "agent_config:update",
        resource: { type: "agent", companyId: req.params.companyId as string, agentId: proposal.proposedByAgentId },
        scope: { requiresChangeGrant: true },
      });
    }
    if (proposal.kind !== "binding") return null;
    if (!proposal.targetId) throw unprocessable("Binding proposal target is missing");
    return access.decide({
      actor: req.actor,
      action: "agent_config:update",
      resource: { type: "agent", companyId: req.params.companyId as string, agentId: proposal.targetId },
      scope: { requiresChangeGrant: true },
    });
  }

  async function boardProposalView(req: Parameters<typeof assertBoard>[0], proposal: Awaited<ReturnType<typeof proposals.listForBoard>>[number]) {
    if (proposal.status !== "pending") {
      return { ...proposal, viewerCanApprove: false, approveBlockReason: "Proposal is no longer pending" };
    }
    const companyId = req.params.companyId as string;
    if (proposal.kind === "secret" && !hasSecretDefinitionAdminAccess(req, companyId)) {
      const isResponsible = await isActorResponsibleUserForProposal({
        db,
        actor: req.actor,
        companyId,
        proposal: {
          originIssueId: proposal.originIssue?.id ?? null,
          originRunId: proposal.originRunId,
        },
      });
      if (!isResponsible) {
        return { ...proposal, viewerCanApprove: false, approveBlockReason: "Company admin access required" };
      }
    }
    const decision = await bindingApprovalDecision(req, proposal);
    return {
      ...proposal,
      viewerCanApprove: decision?.allowed ?? true,
      approveBlockReason: decision && !decision.allowed ? decision.explanation : null,
    };
  }

  router.post("/agents/me/secret-proposals", async (req, res) => {
    const context = await proposalAgentContext(req);
    const body = req.body ?? {};
    if (
      body.kind === "secret" &&
      (
        body.targetAgentIds !== undefined ||
        body.agentIds !== undefined ||
        body.grantAgentIds !== undefined ||
        body.targetType !== undefined
      )
    ) {
      throw forbidden("Secret proposals can only request env var access for the proposing agent itself");
    }
    const proposal = body.kind === "secret"
      ? await proposals.createSecret({
          companyId: context.companyId,
          heartbeatRunId: context.heartbeatRunId,
          registerForRedaction: (value) => runRedactions.register(context.companyId, context.heartbeatRunId, value),
        }, {
          name: body.name,
          key: body.key,
          description: body.description,
          value: body.value,
          justification: body.justification,
          grantSelfAccess: body.grantSelfAccess,
          envVarName: body.envVarName,
          targetAgentId: body.targetAgentId,
        })
      : body.kind === "binding"
        ? await proposals.createBinding({ companyId: context.companyId, heartbeatRunId: context.heartbeatRunId }, {
            secretId: body.secretId, sourceConfigPath: body.sourceConfigPath,
            secretProposalId: body.secretProposalId, targetAgentId: body.targetAgentId,
            configPath: body.configPath, justification: body.justification, bindingTargetPolicy: "self_and_reports",
          })
        : (() => { throw unprocessable("kind must be secret or binding"); })();
    res.status(201).json(agentProposalView(await proposals.view(proposal)));
  });

  router.get("/agents/me/secret-proposals", async (req, res) => {
    const context = await proposalAgentContext(req);
    const page = proposalListPage(req.query);
    const rows = await proposals.listForAgent(context.companyId, context.agentId, {
      limit: page.limit + 1,
      offset: page.offset,
    });
    const hasMore = rows.length > page.limit;
    setProposalPaginationHeaders(res, page, hasMore);
    res.json({
      proposals: rows.slice(0, page.limit).map(agentProposalView),
      nextOffset: hasMore ? page.offset + page.limit : null,
    });
  });

  router.delete("/agents/me/secret-proposals/:id", async (req, res) => {
    const context = await proposalAgentContext(req);
    const proposal = await proposals.transition(context.companyId, req.params.id as string, "withdrawn", { proposerAgentId: context.agentId });
    res.json(agentProposalView(await proposals.view(proposal)));
  });

  router.get("/companies/:companyId/secret-proposals", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const rawStatus = typeof req.query.status === "string" ? req.query.status : null;
    const status = rawStatus === "all" ? null : rawStatus;
    const rawOriginIssueId = typeof req.query.originIssueId === "string" ? req.query.originIssueId.trim() : null;
    if (rawOriginIssueId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawOriginIssueId)) {
      throw unprocessable("originIssueId must be a valid UUID");
    }
    const page = proposalListPage(req.query);
    if (req.query.order !== undefined && req.query.order !== "created" && req.query.order !== "resolved") {
      throw unprocessable("order must be created or resolved");
    }
    await assertNonViewerCompanySecretAccess(db, req, companyId);
    let excludedOriginIssueIds: string[] | undefined;
    if (
      typeof (db as { selectDistinct?: unknown; select?: unknown })?.selectDistinct === "function" &&
      req.actor.source !== "local_implicit" &&
      !req.actor.isInstanceAdmin
    ) {
      const privateOriginIssues = await db
        .selectDistinct({ id: issuesTable.id })
        .from(companySecretProposals)
        .innerJoin(
          issuesTable,
          and(
            eq(issuesTable.id, companySecretProposals.originIssueId),
            eq(issuesTable.companyId, companySecretProposals.companyId),
          ),
        )
        .where(
          and(
            eq(companySecretProposals.companyId, companyId),
            status ? eq(companySecretProposals.status, status) : undefined,
            rawOriginIssueId ? eq(companySecretProposals.originIssueId, rawOriginIssueId) : undefined,
            eq(issuesTable.visibility, "private"),
          ),
        );
      if (privateOriginIssues.length > 0) {
        const unreadableIds: string[] = [];
        await Promise.all(
          privateOriginIssues.map(async (issueRow) => {
            const decision = await access.decide({
              actor: req.actor,
              action: "issue:read",
              resource: { type: "issue", companyId, issueId: issueRow.id },
            });
            if (!decision.allowed) unreadableIds.push(issueRow.id);
          }),
        );
        if (unreadableIds.length > 0) {
          excludedOriginIssueIds = unreadableIds;
        }
      }
    }
    const rows = await proposals.listForBoard(companyId, status, {
      limit: page.limit + 1,
      offset: page.offset,
      order: req.query.order === "resolved" ? "resolved" : "created",
      originIssueId: rawOriginIssueId,
      ...(excludedOriginIssueIds ? { excludedOriginIssueIds } : {}),
    });
    const hasMore = rows.length > page.limit;
    setProposalPaginationHeaders(res, page, hasMore);
    res.json(await Promise.all(rows.slice(0, page.limit).map((proposal) => boardProposalView(req, proposal))));
  });

  router.post("/companies/:companyId/secret-proposals/:id/approve", async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertNonViewerCompanySecretAccess(db, req, companyId);
    const proposal = await proposals.getById(companyId, req.params.id as string);
    if (!proposal) throw notFound("Secret proposal not found");
    const isAdmin = hasSecretDefinitionAdminAccess(req, companyId);
    const rawVisibilityOverride = req.body?.overrides?.visibility;
    if (!isAdmin && rawVisibilityOverride !== undefined && rawVisibilityOverride !== "private") {
      assertSecretDefinitionAdmin(req, companyId);
    }
    const effectiveOverrides = !isAdmin
      ? { ...(req.body?.overrides ?? {}), visibility: "private" as const }
      : req.body?.overrides;
    const requestedVisibility: SecretVisibility =
      effectiveOverrides?.visibility === "private" ? "private" : "open";
    await assertCanResolveProposal({
      db,
      actor: req.actor,
      companyId,
      proposal,
      requestedVisibility,
      assertSecretDefinitionAdmin: () => assertSecretDefinitionAdmin(req, companyId),
    });
    const resolvedByUserId = req.actor.userId ?? "board";
    const approved = await proposals.approve(companyId, proposal.id, {
      resolvedByUserId,
      cascade: req.body?.cascade === true,
      overrides: effectiveOverrides,
      assertCanResolve: (lockedProposal, txDb) => assertCanResolveProposal({
        db: txDb,
        actor: req.actor,
        companyId,
        proposal: lockedProposal,
        requestedVisibility,
        assertSecretDefinitionAdmin: () => assertSecretDefinitionAdmin(req, companyId),
      }),
    });
    await notifySecretProposalResolution({ proposal, status: "approved", userId: resolvedByUserId, issues, heartbeat });
    res.json(await boardProposalView(req, await proposals.view(approved)));
  });

  router.post("/companies/:companyId/secret-proposals/:id/reject", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!reason) throw unprocessable("Rejection reason is required");
    const existing = await proposals.getById(companyId, req.params.id as string);
    if (!existing) throw notFound("Secret proposal not found");
    await assertCanResolveProposal({
      db,
      actor: req.actor,
      companyId,
      proposal: existing,
      assertSecretDefinitionAdmin: () => assertSecretDefinitionAdmin(req, companyId),
    });
    const resolvedByUserId = req.actor.userId ?? "board";
    const proposal = await proposals.transition(companyId, req.params.id as string, "rejected", {
      resolvedByUserId, reason,
    });
    await notifySecretProposalResolution({
      proposal: existing,
      status: "rejected",
      userId: resolvedByUserId,
      reason,
      issues,
      heartbeat,
    });
    res.json(await boardProposalView(req, await proposals.view(proposal)));
  });

  router.get("/agents/me/secrets", async (req, res) => {
    const context = agentSecretContext(req);
    const secrets = await svc.listAgentSecretAccess(context.companyId, context);
    await logActivity(db, {
      companyId: context.companyId,
      actorType: "agent",
      actorId: context.agentId,
      action: "secret.access.listed",
      entityType: "agent",
      entityId: context.agentId,
      agentId: context.agentId,
      runId: context.heartbeatRunId,
      details: { count: secrets.length },
    });
    res.json({
      secrets: secrets.map(({ secretId, bindingId: _bindingId, configPath: _configPath, ...secret }) => ({
        ...secret,
        secretRef: secretId,
      })),
    });
  });

  router.post("/agents/me/secrets/:key/value", async (req, res) => {
    const context = agentSecretContext(req);
    const available = await svc.listAgentSecretAccess(context.companyId, context);
    const secret = available.find((entry) => entry.key === req.params.key);
    if (!secret) throw forbidden("Secret access is not granted for this agent");
    const resolution = await svc.resolveSecretValueForAgentAccess(
      context.companyId,
      secret.secretId,
      secret.versionSelector,
      {
        ...context,
        configPath: secret.configPath,
        bindingId: secret.bindingId,
        issueId: null,
        registerForRedaction: (value) => runRedactions.register(context.companyId, context.heartbeatRunId, value),
      },
    );
    res.set("Cache-Control", "no-store");
    res.json({
      key: secret.key,
      value: resolution.value,
      version: resolution.version,
    });
  });

  router.get("/companies/:companyId/secret-providers", async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertNonViewerCompanySecretAccess(db, req, companyId);
    res.json(svc.listProviders());
  });

  router.get("/companies/:companyId/secret-providers/health", async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertNonViewerCompanySecretAccess(db, req, companyId);
    const checks = await svc.checkProviders();
    res.json({ providers: checks });
  });

  router.get("/companies/:companyId/secret-provider-configs", async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertNonViewerCompanySecretAccess(db, req, companyId);
    res.json(await svc.listProviderConfigs(companyId));
  });

  router.post(
    "/companies/:companyId/secret-provider-configs/discovery/preview",
    validate(secretProviderConfigDiscoveryPreviewSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertSecretDefinitionAdmin(req, companyId);

      const preview = await svc.previewProviderConfigDiscovery(companyId, {
        provider: req.body.provider,
        config: req.body.config,
        query: req.body.query,
        nextToken: req.body.nextToken,
        pageSize: req.body.pageSize,
      });

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "secret_provider_config.discovery_previewed",
        entityType: "secret_provider_config_discovery",
        entityId: companyId,
        details: {
          provider: preview.provider,
          candidateCount: preview.candidates.length,
          sampledSecretCount: preview.sampledSecretCount,
          warningCount: preview.warnings.length,
        },
      });

      res.json(preview);
    },
  );

  router.post("/companies/:companyId/secret-provider-configs", validate(createSecretProviderConfigSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertSecretDefinitionAdmin(req, companyId);

    const created = await svc.createProviderConfig(
      companyId,
      {
        provider: req.body.provider,
        displayName: req.body.displayName,
        status: req.body.status,
        isDefault: req.body.isDefault,
        config: req.body.config,
      },
      { userId: req.actor.userId ?? "board", agentId: null },
    );

    await logActivity(db, {
      companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "secret_provider_config.created",
      entityType: "secret_provider_config",
      entityId: created.id,
      details: {
        provider: created.provider,
        displayName: created.displayName,
        status: created.status,
        isDefault: created.isDefault,
      },
    });

    res.status(201).json(created);
  });

  router.get("/secret-provider-configs/:id", async (req, res) => {
    assertBoard(req);
    const existing = await getAccessibleResource(req, res, svc.getProviderConfigById(req.params.id as string), "Provider vault not found");
    if (!existing) return;
    await assertNonViewerCompanySecretAccess(db, req, existing.companyId);
    res.json(existing);
  });

  router.patch("/secret-provider-configs/:id", validate(updateSecretProviderConfigSchema), async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getProviderConfigById(id), "Provider vault not found");
    if (!existing) return;
    assertSecretDefinitionAdmin(req, existing.companyId);

    const updated = await svc.updateProviderConfig(id, {
      displayName: req.body.displayName,
      status: req.body.status,
      isDefault: req.body.isDefault,
      config: req.body.config,
    });
    if (!updated) {
      res.status(404).json({ error: "Provider vault not found" });
      return;
    }

    await logActivity(db, {
      companyId: updated.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "secret_provider_config.updated",
      entityType: "secret_provider_config",
      entityId: updated.id,
      details: {
        provider: updated.provider,
        displayName: updated.displayName,
        status: updated.status,
        isDefault: updated.isDefault,
      },
    });

    res.json(updated);
  });

  router.delete("/secret-provider-configs/:id", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getProviderConfigById(id), "Provider vault not found");
    if (!existing) return;
    assertSecretDefinitionAdmin(req, existing.companyId);

    const removed = await svc.removeProviderConfig(id);
    if (!removed) {
      res.status(404).json({ error: "Provider vault not found" });
      return;
    }

    await logActivity(db, {
      companyId: removed.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "secret_provider_config.removed",
      entityType: "secret_provider_config",
      entityId: removed.id,
      details: {
        provider: removed.provider,
        displayName: removed.displayName,
        remoteDeleted: false,
      },
    });

    res.json(removed);
  });

  router.post("/secret-provider-configs/:id/default", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getProviderConfigById(id), "Provider vault not found");
    if (!existing) return;
    assertSecretDefinitionAdmin(req, existing.companyId);

    const updated = await svc.setDefaultProviderConfig(id);
    if (!updated) {
      res.status(404).json({ error: "Provider vault not found" });
      return;
    }

    await logActivity(db, {
      companyId: updated.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "secret_provider_config.default_set",
      entityType: "secret_provider_config",
      entityId: updated.id,
      details: {
        provider: updated.provider,
        displayName: updated.displayName,
        isDefault: updated.isDefault,
      },
    });

    res.json(updated);
  });

  router.post("/secret-provider-configs/:id/health", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getProviderConfigById(id), "Provider vault not found");
    if (!existing) return;
    await assertNonViewerCompanySecretAccess(db, req, existing.companyId);

    const health = await svc.checkProviderConfigHealth(id);
    if (!health) {
      res.status(404).json({ error: "Provider vault not found" });
      return;
    }

    await logActivity(db, {
      companyId: existing.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "secret_provider_config.health_checked",
      entityType: "secret_provider_config",
      entityId: existing.id,
      details: {
        provider: existing.provider,
        status: health.status,
        code: health.details.code,
      },
    });

    res.json(health);
  });

  // Agent-readable catalog: returns only non-sensitive metadata (id, name, key, status).
  // Agents need this to resolve a secret name to its UUID when wiring env bindings,
  // without requiring board access or exposing any secret values.
  router.get("/companies/:companyId/secrets/catalog", async (req, res) => {
    assertBoardOrAgent(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    await assertSecretCatalogReadAllowed(req, companyId);
    const hasRealDb = typeof (db as { select?: unknown })?.select === "function";
    const secrets = !hasRealDb
      ? await svc.listCatalog(companyId)
      : req.actor.type === "agent"
        ? await svc.listCatalog(companyId, {
            actorType: "agent",
            actorAgentId: req.actor.agentId ?? null,
            responsibleUserId: req.actor.onBehalfOfUserId ?? null,
            actorTeamIds: await resolveActorTeamIds(companyId, "agent", req.actor.agentId),
            responsibleUserTeamIds: await resolveActorTeamIds(companyId, "user", req.actor.onBehalfOfUserId),
          })
        : await svc.listCatalog(companyId, {
            actorType: "board",
            actorUserId: req.actor.userId ?? null,
            actorTeamIds: await getEffectiveActorTeamIds(db, companyId, req.actor),
          });
    res.json(secrets.map(({ id, name, key, status }) => ({ id, name, key, status })));
  });

  router.get("/companies/:companyId/secrets", async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertNonViewerCompanySecretAccess(db, req, companyId);
    const hasRealDb = typeof (db as { select?: unknown })?.select === "function";
    if (!hasRealDb) {
      res.json(await svc.list(companyId));
      return;
    }
    const actorTeamIds = await resolveActorTeamIds(companyId, "user", req.actor.userId);
    const isCompanyAdmin = hasSecretDefinitionAdminAccess(req, companyId);
    const secrets = await svc.list(companyId, {
      actorUserId: req.actor.userId ?? null,
      actorTeamIds,
      includeOrphanedForAdmin: req.query.includeOrphaned === "true" && isCompanyAdmin,
      isCompanyAdmin,
      isLocalImplicitOrInstanceAdmin:
        req.actor.source === "local_implicit" || Boolean(req.actor.isInstanceAdmin),
    });
    res.json(secrets);
  });

  router.get("/companies/:companyId/user-secret-definitions", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertSecretDefinitionAdmin(req, companyId);
    const includeCoverage = req.query.includeCoverage === "true" && hasSecretDefinitionAdminAccess(req, companyId);
    res.json(await (includeCoverage ? svc.listUserSecretDefinitions(companyId, { includeCoverage: true }) : svc.listUserSecretDefinitions(companyId)));
  });

  router.post(
    "/companies/:companyId/user-secret-definitions",
    validate(createUserSecretDefinitionSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertSecretDefinitionAdmin(req, companyId);

      const created = await svc.createUserSecretDefinition(
        companyId,
        {
          key: req.body.key,
          name: req.body.name,
          description: req.body.description,
          status: req.body.status,
          provider: req.body.provider ?? defaultProvider,
          providerConfigId: req.body.providerConfigId,
          managedMode: req.body.managedMode,
          providerMetadata: req.body.providerMetadata,
          usageGuidance: req.body.usageGuidance,
        },
        boardActorUser(req),
      );
      const activityActor = userSecretDefinitionActivityActor(req);

      await logActivity(db, {
        companyId,
        actorType: activityActor.actorType,
        actorId: activityActor.actorId,
        action: "user_secret_definition.created",
        entityType: "user_secret_definition",
        entityId: created.id,
        details: { key: created.key, provider: created.provider },
      });

      res.status(201).json(created);
    },
  );

  router.patch(
    "/companies/:companyId/user-secret-definitions/:definitionId",
    validate(updateUserSecretDefinitionSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const definitionId = req.params.definitionId as string;
      assertSecretDefinitionAdmin(req, companyId);

      const updated = await svc.updateUserSecretDefinition(
        companyId,
        definitionId,
        {
          key: req.body.key,
          name: req.body.name,
          description: req.body.description,
          status: req.body.status,
          providerConfigId: req.body.providerConfigId,
          providerMetadata: req.body.providerMetadata,
          usageGuidance: req.body.usageGuidance,
        },
        boardActorUser(req),
      );
      if (!updated) {
        res.status(404).json({ error: "User secret definition not found" });
        return;
      }
      const activityActor = userSecretDefinitionActivityActor(req);
      const activityAction = req.body.status === "deleted"
        ? "user_secret_definition.deleted"
        : "user_secret_definition.updated";

      await logActivity(db, {
        companyId,
        actorType: activityActor.actorType,
        actorId: activityActor.actorId,
        action: activityAction,
        entityType: "user_secret_definition",
        entityId: updated.id,
        details: { key: updated.key, status: updated.status },
      });

      res.json(updated);
    },
  );

  router.delete("/companies/:companyId/user-secret-definitions/:definitionId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const definitionId = req.params.definitionId as string;
    assertSecretDefinitionAdmin(req, companyId);

    const removed = await svc.removeUserSecretDefinition(
      companyId,
      definitionId,
      boardActorUser(req),
    );
    if (!removed) {
      res.status(404).json({ error: "User secret definition not found" });
      return;
    }
    const activityActor = userSecretDefinitionActivityActor(req);

    await logActivity(db, {
      companyId,
      actorType: activityActor.actorType,
      actorId: activityActor.actorId,
      action: "user_secret_definition.deleted",
      entityType: "user_secret_definition",
      entityId: removed.id,
      details: { key: removed.key },
    });

    res.json({ ok: true });
  });

  router.get("/companies/:companyId/user-secret-definitions/:definitionId/coverage", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertSecretDefinitionAdmin(req, companyId);
    res.json(await svc.getUserSecretDefinitionCoverage(companyId, req.params.definitionId as string));
  });

  router.get("/companies/:companyId/me/user-secrets", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(await svc.listCurrentUserSecretValues(companyId, currentUserId(req)));
  });

  router.post(
    "/companies/:companyId/me/user-secrets",
    validate(createUserSecretValueSchema),
    async (req, res) => {
      assertBoard(req);
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      const ownerUserId = currentUserId(req);
      const created = await svc.createCurrentUserSecretValue(
        companyId,
        ownerUserId,
        {
          definitionKey: req.body.definitionKey,
          definitionId: req.body.definitionId,
          value: req.body.value,
          externalRef: req.body.externalRef,
          providerVersionRef: req.body.providerVersionRef,
          providerConfigId: req.body.providerConfigId,
        },
        { userId: ownerUserId, agentId: null },
      );

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: ownerUserId,
        action: "user_secret_value.created",
        entityType: "secret",
        entityId: created.id,
        details: {
          userSecretDefinitionId: created.userSecretDefinitionId,
          ownerUserId: created.ownerUserId,
          provider: created.provider,
        },
      });

      res.status(201).json(created);
    },
  );

  router.patch(
    "/companies/:companyId/me/user-secrets/:secretId",
    validate(updateUserSecretValueSchema),
    async (req, res) => {
      assertBoard(req);
      const companyId = req.params.companyId as string;
      const secretId = req.params.secretId as string;
      assertCompanyAccess(req, companyId);
      const ownerUserId = currentUserId(req);
      const updated = await svc.updateCurrentUserSecretValue(
        companyId,
        ownerUserId,
        secretId,
        {
          status: req.body.status,
          value: req.body.value,
          externalRef: req.body.externalRef,
          providerVersionRef: req.body.providerVersionRef,
          providerConfigId: req.body.providerConfigId,
        },
        { userId: ownerUserId, agentId: null },
      );
      if (!updated) {
        res.status(404).json({ error: "User secret value not found" });
        return;
      }

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: ownerUserId,
        action: "user_secret_value.updated",
        entityType: "secret",
        entityId: updated.id,
        details: {
          userSecretDefinitionId: updated.userSecretDefinitionId,
          ownerUserId: updated.ownerUserId,
          status: updated.status,
        },
      });

      res.json(updated);
    },
  );

  router.post(
    "/companies/:companyId/me/user-secrets/:secretId/rotate",
    validate(rotateUserSecretValueSchema),
    async (req, res) => {
      assertBoard(req);
      const companyId = req.params.companyId as string;
      const secretId = req.params.secretId as string;
      assertCompanyAccess(req, companyId);
      const ownerUserId = currentUserId(req);
      const rotated = await svc.rotateCurrentUserSecretValue(
        companyId,
        ownerUserId,
        secretId,
        {
          value: req.body.value,
          externalRef: req.body.externalRef,
          providerVersionRef: req.body.providerVersionRef,
          providerConfigId: req.body.providerConfigId,
        },
        { userId: ownerUserId, agentId: null },
      );

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: ownerUserId,
        action: "user_secret_value.rotated",
        entityType: "secret",
        entityId: rotated.id,
        details: {
          userSecretDefinitionId: rotated.userSecretDefinitionId,
          ownerUserId: rotated.ownerUserId,
          version: rotated.latestVersion,
        },
      });

      res.json(rotated);
    },
  );

  router.delete("/companies/:companyId/me/user-secrets/:secretId", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    const secretId = req.params.secretId as string;
    assertCompanyAccess(req, companyId);
    const ownerUserId = currentUserId(req);
    const removed = await svc.removeCurrentUserSecretValue(companyId, ownerUserId, secretId);
    if (!removed) {
      res.status(404).json({ error: "User secret value not found" });
      return;
    }

    await logActivity(db, {
      companyId,
      actorType: "user",
      actorId: ownerUserId,
      action: "user_secret_value.deleted",
      entityType: "secret",
      entityId: removed.id,
      details: {
        userSecretDefinitionId: removed.userSecretDefinitionId,
        ownerUserId: removed.ownerUserId,
      },
    });

    res.json({ ok: true });
  });

  router.post("/companies/:companyId/secrets", (req, _res, next) => {
    const companyId = req.params.companyId as string;
    if (req.actor.type === "agent") {
      assertCompanyAccess(req, companyId);
      throw forbidden("Company secret creation requires a human operator. Ask the human to enter the value in Settings → Secrets for this company. Do not send secret values in chat or tool calls. You can finish the current conversation response with these secure-entry instructions without claiming that credential setup is complete. If you need a resumable wait, first create a non-governing secure-save acknowledgment with request_human_input with interactionKind=\"confirmation\"; ask only whether secure entry is complete, never ask for the secret value in that card. Wait only on the actual saved request.");
    }
    assertCompanySecretWrite(req, companyId);
    next();
  }, validate(createSecretSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertNonViewerCompanySecretAccess(db, req, companyId);
    const requestedVisibility: SecretVisibility | undefined = req.body.visibility;
    const requestedScope =
      req.body.scope ??
      (req.body.ownerTeamId && requestedVisibility === undefined ? "team" : "company");

    if (requestedScope !== "company" && requestedScope !== "team") {
      throw unprocessable("Secrets created via this endpoint must have scope 'company' or 'team'");
    }
    if (req.body.ownerTeamId && requestedScope !== "team" && requestedVisibility !== "private") {
      throw unprocessable("ownerTeamId can only be set for team-scoped or restricted secrets");
    }
    if (requestedScope === "team" && !req.body.ownerTeamId) {
      throw unprocessable("Team-scoped secrets require ownerTeamId");
    }

    if (req.body.ownerTeamId && typeof (db as { select?: unknown })?.select === "function") {
      const ownerTeamId = req.body.ownerTeamId as string;
      const [team] = await db
        .select({ id: teams.id })
        .from(teams)
        .where(and(eq(teams.id, ownerTeamId), eq(teams.companyId, companyId), isNull(teams.archivedAt)))
        .limit(1);
      if (!team) {
        throw notFound("Team not found");
      }
      const actorTeamIds = await resolveActorTeamIds(companyId, "user", req.actor.userId);
      if (!actorTeamIds.includes(ownerTeamId)) {
        throw forbidden("You must be a member of this team to create a team secret");
      }
    }

    const effectiveOwnerTeamId =
      requestedScope === "team" || requestedVisibility === "private"
        ? ((req.body.ownerTeamId as string | null | undefined) ?? null)
        : null;

    const grantedTeamIds = [
      ...new Set([
        ...(effectiveOwnerTeamId ? [effectiveOwnerTeamId] : []),
        ...((req.body.accessMembers ?? []) as Array<{ subjectType: string; subjectId: string }>)
          .filter((m) => m.subjectType === "team")
          .map((m) => m.subjectId),
        ...((req.body.teamBindings ?? []) as Array<{ teamId: string }>).map((tb) => tb.teamId),
      ]),
    ];
    if (grantedTeamIds.length > 0 && typeof (db as { select?: unknown })?.select === "function") {
      await teamService(db).assertTeamGrantsAllowed({
        companyId,
        teamIds: grantedTeamIds,
        actor: req.actor,
      });
    }

    const created = await svc.create(
      companyId,
      {
        name: req.body.name,
        key: req.body.key,
        scope: requestedScope,
        ...(requestedVisibility !== undefined ? { visibility: requestedVisibility } : {}),
        ownerTeamId:
          requestedScope === "team" || requestedVisibility === "private"
            ? (req.body.ownerTeamId ?? null)
            : null,
        ...(req.body.accessMembers !== undefined ? { accessMembers: req.body.accessMembers } : {}),
        ...(req.body.teamBindings !== undefined ? { teamBindings: req.body.teamBindings } : {}),
        provider: req.body.provider ?? defaultProvider,
        providerConfigId: req.body.providerConfigId,
        managedMode: req.body.managedMode,
        value: req.body.value,
        description: req.body.description,
        externalRef: req.body.externalRef,
        providerVersionRef: req.body.providerVersionRef,
        providerMetadata: req.body.providerMetadata,
      },
      { userId: req.actor.userId ?? "board", agentId: null },
    );

    await logActivity(db, {
      companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "secret.created",
      entityType: "secret",
      entityId: created.id,
      details: {
        name: created.name,
        provider: created.provider,
        ...((created as { visibility?: string }).visibility === "private"
          ? { visibility: "private" }
          : {}),
        ...(created.scope === "team" ? { scope: created.scope, ownerTeamId: created.ownerTeamId } : {}),
      },
    });

    res.status(201).json(created);
  });

  router.post(
    "/companies/:companyId/secrets/remote-import/preview",
    validate(remoteSecretImportPreviewSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertSecretDefinitionAdmin(req, companyId);

      const preview = await svc.previewRemoteImport(companyId, {
        providerConfigId: req.body.providerConfigId,
        query: req.body.query,
        nextToken: req.body.nextToken,
        pageSize: req.body.pageSize,
      });

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "secret.remote_import.previewed",
        entityType: "secret_provider_config",
        entityId: preview.providerConfigId,
        details: {
          provider: preview.provider,
          candidateCount: preview.candidates.length,
          readyCount: preview.candidates.filter((candidate) => candidate.status === "ready").length,
          duplicateCount: preview.candidates.filter((candidate) => candidate.status === "duplicate").length,
          conflictCount: preview.candidates.filter((candidate) => candidate.status === "conflict").length,
        },
      });

      res.json(preview);
    },
  );

  router.post(
    "/companies/:companyId/secrets/remote-import",
    validate(remoteSecretImportSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertSecretDefinitionAdmin(req, companyId);

      const result = await svc.importRemoteSecrets(
        companyId,
        {
          providerConfigId: req.body.providerConfigId,
          secrets: req.body.secrets,
        },
        { userId: req.actor.userId ?? "board", agentId: null },
      );

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "secret.remote_import.completed",
        entityType: "secret_provider_config",
        entityId: result.providerConfigId,
        details: {
          provider: result.provider,
          importedCount: result.importedCount,
          skippedCount: result.skippedCount,
          errorCount: result.errorCount,
        },
      });

      res.json(result);
    },
  );

  router.post("/secrets/:id/rotate", validate(rotateSecretSchema), async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await getAccessibleCompanyOrTeamSecret(req, res, id, "rotate");
    if (!existing) return;
    if (existing.status === "deleted") {
      res.status(404).json({ error: "Secret not found" });
      return;
    }

    const rotated = await svc.rotate(
      id,
      {
        value: req.body.value,
        externalRef: req.body.externalRef,
        providerVersionRef: req.body.providerVersionRef,
        providerConfigId: req.body.providerConfigId,
      },
      { userId: req.actor.userId ?? "board", agentId: null },
    );

    await logActivity(db, {
      companyId: rotated.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "secret.rotated",
      entityType: "secret",
      entityId: rotated.id,
      details: { version: rotated.latestVersion },
    });

    res.json(rotated);
  });

  router.patch("/secrets/:id", validate(updateSecretSchema), async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await getAccessibleCompanyOrTeamSecret(req, res, id, "update");
    if (!existing) return;
    if (existing.status === "deleted") {
      res.status(404).json({ error: "Secret not found" });
      return;
    }
    if (
      req.body.ownerTeamId !== undefined
      && (
        existing.scope === "team"
        || existing.scope === "restricted"
        || existing.visibility === "private"
        || req.body.visibility === "private"
      )
      && req.body.ownerTeamId !== existing.ownerTeamId
      && req.body.ownerTeamId !== null
    ) {
      const actorTeamIds = await resolveActorTeamIds(existing.companyId, "user", req.actor.userId);
      if (!actorTeamIds.includes(req.body.ownerTeamId)) {
        throw forbidden("You must be a member of the target team to reassign a team secret");
      }
      if (typeof (db as { select?: unknown })?.select === "function") {
        await teamService(db).assertTeamGrantAllowed({
          companyId: existing.companyId,
          teamId: req.body.ownerTeamId,
          actor: req.actor,
        });
      }
    }

    const patchPayload = {
      name: req.body.name,
      key: req.body.key,
      ...(req.body.visibility !== undefined ? { visibility: req.body.visibility } : {}),
      ownerTeamId: req.body.ownerTeamId,
      status: req.body.status,
      providerConfigId: req.body.providerConfigId,
      description: req.body.description,
      externalRef: req.body.externalRef,
      providerMetadata: req.body.providerMetadata,
    };
    const updated =
      req.body.visibility !== undefined || req.body.ownerTeamId !== undefined
        ? await svc.update(id, patchPayload, { userId: req.actor.userId ?? "board", agentId: null })
        : await svc.update(id, patchPayload);

    if (!updated) {
      res.status(404).json({ error: "Secret not found" });
      return;
    }

    await logActivity(db, {
      companyId: updated.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "secret.updated",
      entityType: "secret",
      entityId: updated.id,
      details: {
        name: updated.name,
        ...(req.body.visibility !== undefined ? { visibility: req.body.visibility } : {}),
      },
    });

    res.json(updated);
  });

  const readCurrentSecretAccess = (req: Parameters<typeof assertBoard>[0], secret: { id: string; companyId: string }) =>
    svc.getAccess(secret.id, req.actor.userId, {
      isCompanyAdmin: hasSecretDefinitionAdminAccess(req, secret.companyId),
      isLocalImplicitOrInstanceAdmin:
        req.actor.source === "local_implicit" || Boolean(req.actor.isInstanceAdmin),
    });

  router.get("/secrets/:id/access", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await getAccessibleCompanyOrTeamSecret(req, res, id, "read");
    if (!existing) return;
    const accessInfo = await readCurrentSecretAccess(req, existing);
    res.json(accessInfo);
  });

  router.post("/secrets/:id/access", validate(addSecretAccessMemberSchema), async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await getAccessibleCompanyOrTeamSecret(req, res, id, "manage_access");
    if (!existing) return;
    if (req.body.subjectType === "team" && typeof (db as { select?: unknown })?.select === "function") {
      await teamService(db).assertTeamGrantAllowed({
        companyId: existing.companyId,
        teamId: req.body.subjectId,
        actor: req.actor,
      });
    }
    const member = await svc.upsertAccessMember(
      existing.id,
      {
        subjectType: req.body.subjectType,
        subjectId: req.body.subjectId,
        accessLevel: req.body.accessLevel,
      },
      req.actor.userId ?? null,
    );
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "secret.access_member.upserted",
      entityType: "secret",
      entityId: existing.id,
      details: {
        subjectType: member.subjectType,
        subjectId: member.subjectId,
        accessLevel: member.accessLevel,
      },
    });
    res.status(201).json(await readCurrentSecretAccess(req, existing));
  });

  router.patch("/secrets/:id/access/:memberId", validate(updateSecretAccessMemberSchema), async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const memberId = req.params.memberId as string;
    const existing = await getAccessibleCompanyOrTeamSecret(req, res, id, "manage_access");
    if (!existing) return;
    const updated = await svc.updateAccessMember(
      existing.id,
      memberId,
      req.body.accessLevel,
      typeof (db as { select?: unknown })?.select === "function"
        ? async (teamId) => {
            await teamService(db).assertTeamGrantAllowed({
              companyId: existing.companyId,
              teamId,
              actor: req.actor,
            });
          }
        : undefined,
    );
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "secret.access_member.updated",
      entityType: "secret",
      entityId: existing.id,
      details: {
        memberId: updated.id,
        subjectType: updated.subjectType,
        subjectId: updated.subjectId,
        accessLevel: updated.accessLevel,
      },
    });
    res.json(await readCurrentSecretAccess(req, existing));
  });

  router.delete("/secrets/:id/access/:memberId", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const memberId = req.params.memberId as string;
    const existing = await getAccessibleCompanyOrTeamSecret(req, res, id, "manage_access");
    if (!existing) return;
    const removed = await svc.removeAccessMember(existing.id, memberId);
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "secret.access_member.removed",
      entityType: "secret",
      entityId: existing.id,
      details: {
        memberId: removed.id,
        subjectType: removed.subjectType,
        subjectId: removed.subjectId,
      },
    });
    res.json(await readCurrentSecretAccess(req, existing));
  });

  router.post("/secrets/:id/team-bindings", validate(secretTeamBindingInputSchema), async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await getAccessibleCompanyOrTeamSecret(req, res, id, "read");
    if (!existing) return;
    if (typeof (db as { select?: unknown })?.select === "function") {
      await teamService(db).assertTeamGrantAllowed({
        companyId: existing.companyId,
        teamId: req.body.teamId,
        actor: req.actor,
      });
      if (isRestrictedSecret(existing)) {
        const accessEval = await evaluateUserSecretAccess(db, existing, req.actor.userId, {
          isCompanyAdmin: hasSecretDefinitionAdminAccess(req, existing.companyId),
          isLocalImplicitOrInstanceAdmin:
            req.actor.source === "local_implicit" || Boolean(req.actor.isInstanceAdmin),
        });
        if (accessEval.accessLevel !== "manage") {
          const teamAlreadyGranted = await isTeamAuthorizedForRestrictedSecret(
            db,
            existing.companyId,
            existing,
            req.body.teamId,
          );
          if (!teamAlreadyGranted) {
            throw forbidden(
              "Manage access is required to deliver a restricted secret to a team outside its access list",
              { code: "secret_manage_required" },
            );
          }
        }
      }
    }
    const binding = await svc.upsertTeamBinding(
      existing.id,
      { teamId: req.body.teamId, envKey: req.body.envKey },
      req.actor.userId ?? null,
    );
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "secret.team_binding.upserted",
      entityType: "secret",
      entityId: existing.id,
      details: {
        bindingId: binding.id,
        teamId: binding.targetId,
        configPath: binding.configPath,
      },
    });
    res.status(201).json(await readCurrentSecretAccess(req, existing));
  });

  router.delete("/secrets/:id/team-bindings/:bindingId", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const bindingId = req.params.bindingId as string;
    const existing = await getAccessibleCompanyOrTeamSecret(req, res, id, "manage_access");
    if (!existing) return;
    const removed = await svc.removeTeamBinding(existing.id, bindingId);
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "secret.team_binding.removed",
      entityType: "secret",
      entityId: existing.id,
      details: {
        bindingId: removed.id,
        teamId: removed.targetId,
        configPath: removed.configPath,
      },
    });
    res.json(await readCurrentSecretAccess(req, existing));
  });

  router.get("/secrets/:id/usage", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await getAccessibleCompanyOrTeamSecret(req, res, id, "usage");
    if (!existing) return;
    const bindings = await svc.listBindingReferences(existing.companyId, existing.id);
    res.json({ secretId: existing.id, bindings });
  });

  router.get("/secrets/:id/access-events", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await getAccessibleCompanyOrTeamSecret(req, res, id, "access_events");
    if (!existing) return;
    const events = await svc.listAccessEvents(existing.companyId, existing.id);
    res.json(events);
  });

  router.delete("/secrets/:id", async (req, res) => {
    assertBoard(req);
    const id = req.params.id as string;
    const existing = await getAccessibleCompanyOrTeamSecret(req, res, id, "delete");
    if (!existing) return;

    const resolvedByUserId = req.actor.userId ?? "board";
    const reason = "The referenced secret was deleted.";
    const removed = await svc.remove(id, {
      protectConnectionSignIn: true,
      authorizeRuntimeRemoval: async (executor, bindings) => {
        if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return;
        // Restricted secret managers (and admins cleaning up orphaned private secrets) can always
        // revoke & purge their own secret's runtime bindings from shared agents/projects/routines.
        const existingIsRestricted = isRestrictedSecret({
          scope: existing.scope ?? "company",
          visibility:
            (existing as { visibility?: string }).visibility ??
            (existing.scope === "team" ? "private" : "open"),
        });
        if (existingIsRestricted) return;
        const policy = accessService(executor as Db);
        const checked = new Set<string>();
        for (const { targetType, targetId } of bindings) {
          const target = `${targetType}:${targetId}`;
          if (checked.has(target)) continue;
          checked.add(target);
          const companyId = existing.companyId;
          const denied = () => forbidden("You need permission to edit the settings that use this secret. Ask an administrator to review its bindings and delete it.");
          if (targetType === "environment") throw denied();
          if (targetType === "agent") {
            const decision = await policy.decide({ actor: req.actor, action: "agent_config:update",
              resource: { type: "agent", companyId, agentId: targetId } });
            if (!decision.allowed) throw denied();
            const [agent] = await executor.select().from(agents)
              .where(and(eq(agents.companyId, companyId), eq(agents.id, targetId))).limit(1);
            if (agent && agentInstructionsBundleMode(agent) === "external") throw denied();
          }
          if (targetType === "project") {
            const decision = await policy.decide({ actor: req.actor, action: "project:read",
              resource: { type: "project", companyId, projectId: targetId } });
            if (!decision.allowed) throw denied();
          }
          // Routine settings use the same company board access checked above for the secret.
        }
      },
      beforeDelete: async (secret) => {
        const rejected = await proposals.rejectPendingBindingsForSecret(secret.companyId, secret.id, { resolvedByUserId, reason });
        // Same signal as an ordinary rejection, so the proposing agent continues.
        for (const proposal of rejected) {
          await notifySecretProposalResolution({ proposal, status: "rejected", userId: resolvedByUserId, reason, issues, heartbeat });
        }
      },
    });
    if (!removed) {
      res.status(404).json({ error: "Secret not found" });
      return;
    }

    await logActivity(db, {
      companyId: removed.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "secret.deleted",
      entityType: "secret",
      entityId: removed.id,
      details: { name: removed.name, removedRuntimeBindings: removed.removedRuntimeBindings },
    });

    res.json({ ok: true });
  });

  return router;
}

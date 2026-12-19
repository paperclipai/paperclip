import { assertSupportSessionMayMintCredentials } from "./cloud-support-session.js";
import { createHash, randomBytes } from "node:crypto";
import type { Request } from "express";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentApiKeys, agents, boardApiKeys, companies } from "@paperclipai/db";
import {
  AGENT_ROLES,
  deriveAgentUrlKey,
  isUuidLike,
  type AgentIdentityPolicy,
  type AgentRole,
  type CompanyResolutionView,
  type DeploymentMode,
  type WhoAmIView,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound, unauthorized } from "../errors.js";
import { assertCompanyAccess, boardAccessRequired, getActorInfo } from "../routes/authz.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { createHeadlessAgentInTransaction } from "./agent-lifecycle.js";
import { authorizationService } from "./authorization.js";
import {
  actionMatchesScopePattern,
  resolveHeadlessActor,
  resolveCompanyAgentIdentityPolicy,
} from "./headless-common.js";
import { pickAvailableIssuePrefix } from "./issue-prefix.js";
import { logger } from "../middleware/logger.js";

function normalizeAgentRole(rawRole?: string | null): AgentRole {
  const candidate = rawRole?.trim().toLowerCase() ?? "";
  if ((AGENT_ROLES as readonly string[]).includes(candidate)) {
    return candidate as AgentRole;
  }
  return "general";
}

function hashAgentToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function createHeadlessAgentToken(): string {
  return `pcp_${randomBytes(24).toString("base64url")}`;
}

function deriveRequestApiBase(req: Request): string {
  const forwardedProto = req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  const proto = forwardedProto || req.protocol || "http";
  const forwardedHost = req.header("x-forwarded-host")?.split(",")[0]?.trim();
  const host = forwardedHost || req.get("host") || "127.0.0.1:3100";
  return `${proto}://${host}`;
}

export function headlessIdentityService(
  db: Db,
  opts: { deploymentMode?: DeploymentMode } = {},
) {
  function resolveDeploymentMode(req: Request): DeploymentMode {
    return (
      opts.deploymentMode ??
      (req.actor?.source === "local_implicit" ? "local_trusted" : "authenticated")
    );
  }

  async function resolveBoardKeyCompanyScope(req: Request): Promise<string | null> {
    if (req.actor?.type === "board" && req.actor.source === "board_key" && req.actor.keyId) {
      const [keyRow] = await db
        .select({ companyId: boardApiKeys.companyId })
        .from(boardApiKeys)
        .where(eq(boardApiKeys.id, req.actor.keyId));
      return keyRow?.companyId ?? null;
    }
    return null;
  }

  async function resolveDefaultCompany(
    req: Request,
    companyQuery?: string | null,
  ): Promise<CompanyResolutionView> {
    if (!req.actor || req.actor.type === "none") {
      throw unauthorized("Authentication required");
    }

    const deploymentMode = resolveDeploymentMode(req);
    const trimmedQuery = companyQuery?.trim() || null;

    type CompanyRow = {
      id: string;
      name: string;
      issuePrefix: string;
      agentIdentityPolicy: AgentIdentityPolicy | null;
      createdAt: Date;
    };

    let accessible: CompanyRow[] = [];
    let keyCompanyId: string | null = null;

    if (req.actor.type === "agent") {
      if (req.actor.keyScope && req.actor.keyScope.kind !== "standard") {
        throw forbidden(
          `Scoped '${req.actor.keyScope.kind}' agent keys cannot access headless company resolution`,
          { code: "scope_denied" },
        );
      }
      if (req.actor.companyId) {
        accessible = await db
          .select({
            id: companies.id,
            name: companies.name,
            issuePrefix: companies.issuePrefix,
            agentIdentityPolicy: companies.agentIdentityPolicy,
            createdAt: companies.createdAt,
          })
          .from(companies)
          .where(
            and(
              eq(companies.id, req.actor.companyId),
              eq(companies.status, "active"),
            ),
          )
          .orderBy(asc(companies.createdAt));
      }
    } else {
      keyCompanyId = await resolveBoardKeyCompanyScope(req);
      const isLocalImplicit = req.actor.source === "local_implicit";
      const isUnrestrictedAdmin = isLocalImplicit || Boolean(req.actor.isInstanceAdmin);

      if (keyCompanyId) {
        if (isUnrestrictedAdmin || (req.actor.companyIds ?? []).includes(keyCompanyId)) {
          accessible = await db
            .select({
              id: companies.id,
              name: companies.name,
              issuePrefix: companies.issuePrefix,
              agentIdentityPolicy: companies.agentIdentityPolicy,
              createdAt: companies.createdAt,
            })
            .from(companies)
            .where(and(eq(companies.id, keyCompanyId), eq(companies.status, "active")))
            .orderBy(asc(companies.createdAt));
        }
      } else if (isUnrestrictedAdmin) {
        accessible = await db
          .select({
            id: companies.id,
            name: companies.name,
            issuePrefix: companies.issuePrefix,
            agentIdentityPolicy: companies.agentIdentityPolicy,
            createdAt: companies.createdAt,
          })
          .from(companies)
          .where(eq(companies.status, "active"))
          .orderBy(asc(companies.createdAt));
      } else {
        const companyIds = req.actor.companyIds ?? [];
        if (companyIds.length > 0) {
          accessible = await db
            .select({
              id: companies.id,
              name: companies.name,
              issuePrefix: companies.issuePrefix,
              agentIdentityPolicy: companies.agentIdentityPolicy,
              createdAt: companies.createdAt,
            })
            .from(companies)
            .where(
              and(inArray(companies.id, companyIds), eq(companies.status, "active")),
            )
            .orderBy(asc(companies.createdAt));
        }
      }

      if (
        accessible.length === 0 &&
        !trimmedQuery &&
        !keyCompanyId &&
        (deploymentMode === "local_trusted" || req.actor.source === "local_implicit")
      ) {
        const autoCreated = await db.transaction(async (tx) => {
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtext('paperclip:auto-default-company'))`,
          );
          const existing = await tx
            .select({
              id: companies.id,
              name: companies.name,
              issuePrefix: companies.issuePrefix,
              agentIdentityPolicy: companies.agentIdentityPolicy,
              createdAt: companies.createdAt,
            })
            .from(companies)
            .where(eq(companies.status, "active"))
            .orderBy(asc(companies.createdAt));
          if (existing.length > 0) {
            return existing[0]!;
          }
          const prefix = (await pickAvailableIssuePrefix(tx, "PC")) ?? "PC";
          const [inserted] = await tx
            .insert(companies)
            .values({
              name: "Workspace",
              issuePrefix: prefix,
              status: "active",
              defaultResponsibleUserId: "local-board",
            })
            .returning({
              id: companies.id,
              name: companies.name,
              issuePrefix: companies.issuePrefix,
              agentIdentityPolicy: companies.agentIdentityPolicy,
              createdAt: companies.createdAt,
            });
          const { initializeCompanySkills } = await import("./company-skills.js");
          await initializeCompanySkills(tx, inserted!.id);
          return inserted!;
        });
        accessible = [autoCreated];
      }
    }

    let selected: CompanyRow | undefined;
    if (trimmedQuery) {
      const lowerQuery = trimmedQuery.toLowerCase();
      selected = isUuidLike(trimmedQuery)
        ? accessible.find((c) => c.id.toLowerCase() === lowerQuery)
        : accessible.find((c) => c.issuePrefix.toLowerCase() === lowerQuery) ??
          accessible.find((c) => c.name.trim().toLowerCase() === lowerQuery);
      if (!selected) {
        throw notFound(`Company '${trimmedQuery}' not found`, {
          code: "no_company_found",
        });
      }
    } else {
      selected = accessible[0];
      if (!selected) {
        throw notFound("no_company_found", { code: "no_company_found" });
      }
    }

    return {
      id: selected.id,
      name: selected.name,
      issuePrefix: selected.issuePrefix,
      agentIdentityPolicy: resolveCompanyAgentIdentityPolicy(
        selected.agentIdentityPolicy,
        deploymentMode,
      ),
    };
  }

  async function whoami(
    req: Request,
    companyIdQuery?: string | null,
  ): Promise<WhoAmIView> {
    if (!req.actor || req.actor.type === "none") {
      throw unauthorized("Authentication required");
    }
    const deploymentMode = resolveDeploymentMode(req);
    const trimmed = companyIdQuery?.trim() || null;
    const companyId =
      trimmed && isUuidLike(trimmed)
        ? trimmed
        : (await resolveDefaultCompany(req, trimmed)).id;

    const actor = await resolveHeadlessActor(db, req, companyId, {
      deploymentMode,
    });

    return {
      apiBase: deriveRequestApiBase(req),
      companyId: actor.companyId,
      companyPrefix: actor.companyPrefix,
      companyName: actor.companyName,
      principalType: actor.principalType,
      userId: actor.userId,
      agentId: actor.agentId,
      agentName: actor.agentName,
      actorProfile: actor.actorProfile,
      agentIdentityPolicy: actor.agentIdentityPolicy,
      scopes: actor.scopes,
    };
  }

  async function connectAgent(
    req: Request,
    companyId: string,
    input: { name: string; role?: string; ttlSec?: number },
  ) {
    if (!req.actor || req.actor.type === "none") {
      throw unauthorized("Authentication required");
    }
    assertSupportSessionMayMintCredentials(req.actor);
    if (req.actor.type !== "board") {
      throw boardAccessRequired(req);
    }
    if (!isUuidLike(companyId)) {
      throw notFound("Company not found");
    }
    const headlessActor = await resolveHeadlessActor(db, req, companyId, {
      deploymentMode: resolveDeploymentMode(req),
      requiredAction: "agents.connect",
    });
    if (headlessActor.actorProfile && req.actor.source === "board_key") {
      throw forbidden("Profile-locked credentials cannot mint registered agent API keys", {
        code: "profile_locked",
      });
    }
    if (headlessActor.scopes?.channels && headlessActor.scopes.channels.length >= 0) {
      throw forbidden("Channel-scoped credentials cannot mint unrestricted agent API keys", {
        code: "scope_denied",
      });
    }
    if (
      headlessActor.scopes?.actions &&
      !headlessActor.scopes.actions.some((pattern) =>
        actionMatchesScopePattern("agents.connect", pattern),
      )
    ) {
      throw forbidden("Caller scopes do not allow connecting agents", {
        code: "scope_denied",
      });
    }
    assertCompanyAccess(req, companyId);

    const trimmedName = input.name.trim();
    if (!trimmedName) {
      throw conflict("Agent name cannot be empty");
    }

    const publications: ActivityPublication[] = [];
    const result = await db.transaction(async (tx) => {
      const [company] = await tx
        .select({
          id: companies.id,
          defaultResponsibleUserId: companies.defaultResponsibleUserId,
          requireBoardApprovalForNewAgents: companies.requireBoardApprovalForNewAgents,
        })
        .from(companies)
        .where(eq(companies.id, companyId));

      if (!company) {
        throw notFound("Company not found");
      }

      const authz = authorizationService(tx as unknown as Db);
      const createDecision = await authz.decide({
        actor: req.actor,
        action: "agents:create",
        resource: { type: "company", companyId },
      });
      if (!createDecision.allowed) {
        throw forbidden(
          createDecision.explanation ?? "Missing permission: agents:create",
          { code: "forbidden", reason: createDecision.reason },
        );
      }

      const targetLower = trimmedName.toLowerCase();
      const existingAgents = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated")));

      let agent = existingAgents.find(
        (a) =>
          a.name.trim().toLowerCase() === targetLower ||
          deriveAgentUrlKey(a.name, a.id).toLowerCase() === targetLower,
      );

      if (agent) {
        if (agent.status === "pending_approval") {
          throw conflict(
            "Agent is pending board approval and cannot receive an API key until approved.",
            { code: "board_approval_required" },
          );
        }
        const configureDecision = await authz.decide({
          actor: req.actor,
          action: "agent_config:update",
          resource: { type: "agent", companyId, agentId: agent.id },
        });
        if (!configureDecision.allowed) {
          throw forbidden(
            configureDecision.explanation ??
              "Missing permission to manage the target agent",
            { code: "forbidden", reason: configureDecision.reason },
          );
        }
      } else {
        if (company.requireBoardApprovalForNewAgents) {
          throw conflict(
            "Direct agent creation requires approval. Use POST /api/companies/:companyId/agent-hires to create a pending hire approval.",
            { code: "board_approval_required" },
          );
        }
        agent = await createHeadlessAgentInTransaction(tx as unknown as Db, {
          companyId,
          name: trimmedName,
          role: normalizeAgentRole(input.role),
          createdByUserId: req.actor.userId ?? null,
        });
      }

      const rawToken = createHeadlessAgentToken();
      const keyHash = hashAgentToken(rawToken);
      const responsibleUserId =
        req.actor.userId && req.actor.userId !== "local-board"
          ? req.actor.userId
          : company.defaultResponsibleUserId ?? "local-board";
      const keyName = `cli-${trimmedName}-${new Date().toISOString().replaceAll(":", "-")}`;
      const expiresAt =
        input.ttlSec !== undefined ? new Date(Date.now() + input.ttlSec * 1000) : null;

      const [keyRow] = await tx
        .insert(agentApiKeys)
        .values({
          agentId: agent.id,
          companyId,
          name: keyName,
          keyHash,
          responsibleUserId,
          expiresAt,
        })
        .returning();

      const actorInfo = getActorInfo(req);
      await logActivity(
        tx as unknown as Db,
        {
          companyId,
          actorType: actorInfo.actorType,
          actorId: actorInfo.actorId,
          agentId: actorInfo.agentId,
          runId: actorInfo.runId,
          action: "agent_api_key.created",
          entityType: "agent",
          entityId: agent.id,
          details: {
            agentId: agent.id,
            agentName: agent.name,
            agentApiKeyId: keyRow!.id,
            name: keyRow!.name,
          },
        },
        publications,
      );

      return {
        agent,
        agentId: agent.id,
        agentName: agent.name,
        companyId,
        apiKey: rawToken,
        token: rawToken,
        key: {
          id: keyRow!.id,
          name: keyRow!.name,
          token: rawToken,
          createdAt: keyRow!.createdAt.toISOString(),
          expiresAt: keyRow!.expiresAt ? keyRow!.expiresAt.toISOString() : null,
        },
      };
    });

    for (const publication of publications) {
      try {
        publishActivity(publication);
      } catch (err) {
        logger.warn({ err }, "Failed to publish agent_api_key.created activity");
      }
    }

    return result;
  }

  async function updateAgentIdentityPolicy(
    req: Request,
    companyId: string,
    agentIdentityPolicy: AgentIdentityPolicy,
  ) {
    if (!req.actor || req.actor.type === "none") {
      throw unauthorized("Authentication required");
    }
    if (req.actor.type !== "board") {
      throw boardAccessRequired(req);
    }
    if (!isUuidLike(companyId)) {
      throw notFound("Company not found");
    }
    const headlessActor = await resolveHeadlessActor(db, req, companyId, {
      deploymentMode: resolveDeploymentMode(req),
      requiredAction: "company.policy.update",
    });
    if (headlessActor.actorProfile && req.actor.source === "board_key") {
      throw forbidden("Profile-locked credentials cannot update company identity policy", {
        code: "profile_locked",
      });
    }
    if (headlessActor.scopes?.channels) {
      throw forbidden("Channel-scoped credentials cannot update company identity policy", {
        code: "scope_denied",
      });
    }
    if (
      headlessActor.scopes?.actions &&
      !headlessActor.scopes.actions.some((pattern) =>
        actionMatchesScopePattern("company.policy.update", pattern),
      )
    ) {
      throw forbidden("Caller scopes do not allow updating company identity policy", {
        code: "scope_denied",
      });
    }
    if (
      req.actor.source !== "local_implicit" &&
      !req.actor.isInstanceAdmin &&
      Array.isArray(req.actor.memberships)
    ) {
      const membership = req.actor.memberships.find((item) => item.companyId === companyId);
      if (
        !membership ||
        membership.status !== "active" ||
        (membership.membershipRole !== "owner" && membership.membershipRole !== "admin")
      ) {
        throw forbidden("Owner or admin membership required to update identity policy");
      }
    }
    assertCompanyAccess(req, companyId);

    const publications: ActivityPublication[] = [];
    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(companies)
        .set({
          agentIdentityPolicy,
          updatedAt: new Date(),
        })
        .where(eq(companies.id, companyId))
        .returning({
          id: companies.id,
          agentIdentityPolicy: companies.agentIdentityPolicy,
        });

      if (!row) {
        throw notFound("Company not found");
      }

      const actorInfo = getActorInfo(req);
      await logActivity(
        tx as unknown as Db,
        {
          companyId,
          actorType: actorInfo.actorType,
          actorId: actorInfo.actorId,
          agentId: actorInfo.agentId,
          runId: actorInfo.runId,
          action: "company.agent_identity_policy_updated",
          entityType: "company",
          entityId: companyId,
          details: { agentIdentityPolicy },
        },
        publications,
      );

      return row;
    });

    for (const publication of publications) {
      try {
        publishActivity(publication);
      } catch (err) {
        logger.warn(
          { err },
          "Failed to publish company.agent_identity_policy_updated activity",
        );
      }
    }

    return {
      id: updated.id,
      agentIdentityPolicy: updated.agentIdentityPolicy,
    };
  }

  return {
    resolveDefaultCompany,
    whoami,
    connectAgent,
    updateAgentIdentityPolicy,
  };
}

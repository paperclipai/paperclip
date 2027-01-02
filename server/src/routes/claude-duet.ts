import { Router, type Request } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { createDuetInvitationSchema, pairDuetBindingSchema, revokeDuetBindingSchema } from "@paperclipai/shared";
import { forbidden, HttpError, notFound, unprocessable } from "../errors.js";
import { canConfigureAgentConnection } from "../modules/agent-lifecycle/index.js";
import { accessService } from "../services/access.js";
import { canActorReadPrivateAgent } from "../services/agent-privacy.js";
import { agentService } from "../services/agents.js";
import { assertSupportSessionMayMintCredentials, isCloudSupportSession } from "../services/cloud-support-session.js";
import { dotInvitationService } from "../services/dot-invitations.js";
import { dotRunnerBroker } from "../services/dot-runner-broker.js";
import { authorizeExternalBotOperator } from "../services/external-bot-authority.js";
import { resolveLiveOrigin, type LiveOrigin } from "../services/live-origin.js";
import { McpOAuthError, supportsDuetResource } from "../services/public-mcp/oauth.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";

export function claudeDuetRoutes(db: Db, resource: LiveOrigin) {
  const router = Router();
  const access = accessService(db);
  const broker = dotRunnerBroker(db);
  const provider = "claude_duet";
  const invitations = dotInvitationService(db, provider);
  const invitePath = "/companies/:companyId/duet-invitations";
  const path = "/companies/:companyId/agents/:agentId/duet-binding";

  async function operator(req: Request) {
    const companyId = z.uuid().parse(req.params.companyId);
    assertBoard(req);
    assertCompanyAccess(req, companyId);
    const operatorId = req.actor.userId;
    if (!operatorId || !["session", "cloud_tenant"].includes(req.actor.source ?? "")
        || req.actor.memberships?.find(m => m.companyId === companyId)?.membershipRole === "viewer") {
      throw forbidden("Sign in as a company operator to manage Claude Duet.");
    }
    await authorizeExternalBotOperator(db, companyId, operatorId);
    return { companyId, operatorId };
  }

  async function scope(req: Request, change = false) {
    const input = await operator(req);
    const agentId = z.uuid().parse(req.params.agentId);
    const agent = await agentService(db).getById(agentId);
    if (!agent || agent.companyId !== input.companyId || agent.adapterType !== "paperclip_runner"
        || agent.adapterConfig.provider !== provider || !await canActorReadPrivateAgent(db, req.actor, agent)) {
      throw notFound("Claude Duet agent not found");
    }
    const target = { type: "agent" as const, companyId: input.companyId, agentId };
    const read = await access.decide({ actor: req.actor, action: "agent:read", resource: target });
    if (!read.allowed) throw forbidden(read.explanation);
    const update = await access.decide({ actor: req.actor, action: "agent_config:update", resource: target });
    if (change && !update.allowed) throw forbidden(update.explanation);
    return { ...input, agentId, agent, canManageBinding: update.allowed };
  }

  async function assertSetupAvailable() {
    if (!await broker.enabled(provider)) throw unprocessable("Enable Claude Duet before connecting an agent.");
    if (!supportsDuetResource(resolveLiveOrigin(resource))) {
      throw unprocessable("Claude Duet requires an authenticated instance with a public HTTPS address on port 443.");
    }
  }

  router.get(invitePath, async (req, res) => {
    const { companyId, operatorId } = await operator(req);
    res.set("Cache-Control", "no-store").json(await invitations.resume(companyId, operatorId));
  });
  router.post(invitePath, async (req, res) => {
    assertSupportSessionMayMintCredentials(req.actor);
    const { companyId, operatorId } = await operator(req);
    await assertSetupAvailable();
    const details = createDuetInvitationSchema.parse(req.body);
    res.set("Cache-Control", "no-store").status(201).json(await invitations.create(companyId, operatorId, details));
  });
  router.get(path, async (req, res) => {
    const { companyId, agentId, operatorId, agent, canManageBinding } = await scope(req);
    const canConfigureConnection = canConfigureAgentConnection(agent);
    const viewer = canManageBinding && canConfigureConnection && !isCloudSupportSession(req.actor)
      ? { operatorId, agentReady: agent.lifecycleState === "ready", idle: agent.status === "idle" } : undefined;
    const [enabled, binding] = await Promise.all([broker.enabled(provider), broker.bindingForAgent(companyId, agentId, viewer)]);
    const resourceUrl = resolveLiveOrigin(resource);
    res.set("Cache-Control", "no-store").json({
      enabled, resourceUrl: supportsDuetResource(resourceUrl) ? resourceUrl : null,
      agentStatus: agent.status, agentLifecycleState: agent.lifecycleState,
      canConfigureConnection, canManageBinding,
      binding: binding?.providerKind === provider ? binding : null,
    });
  });
  router.post(path, async (req, res) => {
    assertSupportSessionMayMintCredentials(req.actor);
    const { companyId, agentId, operatorId } = await scope(req, true);
    await assertSetupAvailable();
    const body = pairDuetBindingSchema.parse(req.body ?? {});
    const pairing = await broker.createPairing({ companyId, agentId, operatorId, provider, ...body });
    res.set("Cache-Control", "no-store").status(201).json(pairing);
  });
  router.delete(path, async (req, res) => {
    const { companyId, agentId, operatorId } = await scope(req, true);
    const { bindingId } = revokeDuetBindingSchema.parse(req.body);
    await broker.revoke(companyId, agentId, operatorId, undefined, bindingId, provider);
    res.set("Cache-Control", "no-store").json({ ok: true });
  });
  router.use((error: unknown, _req: Request, _res: unknown, next: (error: unknown) => void) => {
    next(error instanceof McpOAuthError ? new HttpError(error.status, error.message) : error);
  });
  return router;
}

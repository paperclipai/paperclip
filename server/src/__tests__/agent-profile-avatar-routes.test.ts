import { randomUUID } from "node:crypto";
import express, { type ErrorRequestHandler, type Request } from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { StorageService } from "../storage/types.js";
import type { AuthorizationDecision } from "../services/authorization.js";

const mockDecide = vi.fn();
const mockGetById = vi.fn();
const mockCanActorReadPrivateAgent = vi.fn();
const mockSetAgentProfileAvatar = vi.fn();

vi.mock("../services/access.js", () => ({
  accessService: () => ({ decide: mockDecide }),
}));

vi.mock("../services/agents.js", () => ({
  agentService: () => ({ getById: mockGetById }),
}));

vi.mock("../services/agent-privacy.js", () => ({
  canActorReadPrivateAgent: (...args: unknown[]) => mockCanActorReadPrivateAgent(...args),
}));

vi.mock("../services/agent-profile-avatar.js", () => ({
  setAgentProfileAvatar: (...args: unknown[]) => mockSetAgentProfileAvatar(...args),
}));

import { agentProfileAvatarRoutes } from "../routes/agent-profile-avatar.js";

const imageBase64 = "AQID";
const companyId = randomUUID();
const otherCompanyId = randomUUID();
const targetAgentId = randomUUID();
const editorAgentId = randomUUID();
const userId = randomUUID();
const db = {} as Db;
const storage = {} as StorageService;

function appFor(actor: Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", agentProfileAvatarRoutes(db, storage));
  app.use(((error, _req, res, _next) => {
    res.status(error.status ?? 400).json({
      error: error.message,
      ...(error.details ? { details: error.details } : {}),
    });
  }) as ErrorRequestHandler);
  return app;
}

describe("PUT /api/companies/:companyId/agents/:agentId/avatar", () => {
  const path = `/api/companies/${companyId}/agents/${targetAgentId}/avatar`;

  beforeEach(() => {
    mockDecide.mockReset();
    mockGetById.mockReset();
    mockGetById.mockResolvedValue({
      id: targetAgentId,
      companyId,
      visibility: "open",
    });
    mockCanActorReadPrivateAgent.mockReset();
    mockCanActorReadPrivateAgent.mockResolvedValue(true);
    mockSetAgentProfileAvatar.mockReset();
    mockSetAgentProfileAvatar.mockResolvedValue({
      agentId: targetAgentId,
      appearance: { paletteId: "deep-tide" },
      avatarUrl: `/api/assets/${randomUUID()}/content`,
    });
  });

  it("allows an agent to update its own avatar without calling agent_config:update", async () => {
    const actor: Request["actor"] = {
      type: "agent",
      agentId: targetAgentId,
      companyId,
    };

    const res = await request(appFor(actor)).put(path).send({ imageBase64 }).expect(200);

    expect(res.body.agentId).toBe(targetAgentId);
    expect(mockDecide).not.toHaveBeenCalled();
    expect(mockSetAgentProfileAvatar).toHaveBeenCalledWith(
      db,
      storage,
      companyId,
      targetAgentId,
      { imageBase64 },
      expect.objectContaining({
        actorType: "agent",
        actorId: targetAgentId,
        agentId: targetAgentId,
      }),
    );
  });

  it("allows another same-company agent when agent_config:update permits it", async () => {
    const actor: Request["actor"] = {
      type: "agent",
      agentId: editorAgentId,
      companyId,
    };
    const decision: AuthorizationDecision = {
      allowed: true,
      action: "agent_config:update",
      reason: "allow_explicit_grant",
      explanation: "Allowed by agents:configure.",
    };
    mockDecide.mockResolvedValue(decision);

    await request(appFor(actor)).put(path).send({ imageBase64 }).expect(200);
    await request(appFor(actor)).put(path).send({ imageBase64: null }).expect(200);

    expect(mockDecide).toHaveBeenCalledTimes(2);
    expect(mockDecide).toHaveBeenNthCalledWith(1, {
      actor,
      action: "agent_config:update",
      resource: { type: "agent", companyId, agentId: targetAgentId },
    });
    expect(mockDecide).toHaveBeenNthCalledWith(2, {
      actor,
      action: "agent_config:update",
      resource: { type: "agent", companyId, agentId: targetAgentId },
    });
    expect(mockSetAgentProfileAvatar).toHaveBeenNthCalledWith(
      1,
      db,
      storage,
      companyId,
      targetAgentId,
      { imageBase64 },
      expect.objectContaining({
        actorType: "agent",
        actorId: editorAgentId,
        agentId: editorAgentId,
      }),
    );
    expect(mockSetAgentProfileAvatar).toHaveBeenNthCalledWith(
      2,
      db,
      storage,
      companyId,
      targetAgentId,
      { imageBase64: null },
      expect.objectContaining({
        actorType: "agent",
        actorId: editorAgentId,
        agentId: editorAgentId,
      }),
    );
  });

  it("returns 403 with authorizationDeniedDetails when agent_config:update denies another agent", async () => {
    const actor: Request["actor"] = {
      type: "agent",
      agentId: editorAgentId,
      companyId,
    };

    const consentDecision: AuthorizationDecision = {
      allowed: false,
      action: "agent_config:update",
      reason: "deny_missing_consent",
      explanation: "Direct agent configuration changes require agents:configure.",
    };
    mockDecide.mockResolvedValueOnce(consentDecision);

    const consentRes = await request(appFor(actor)).put(path).send({ imageBase64 }).expect(403);
    expect(consentRes.body).toEqual({
      error: consentDecision.explanation,
      details: { reason: "deny_missing_consent" },
    });

    const interactionDenial = {
      code: "agent_interaction_denied" as const,
      operation: "configure" as const,
      permission: "canConfigureOtherAgents" as const,
      direction: "outgoing" as const,
      policyAgentId: editorAgentId,
      actorAgentId: editorAgentId,
      targetAgentId,
      issueId: null,
    };
    const interactionDecision: AuthorizationDecision = {
      allowed: false,
      action: "agent_config:update",
      reason: "deny_agent_interaction",
      code: "agent_interaction_denied",
      interactionDenial,
      explanation: "Agent interaction is disabled by canConfigureOtherAgents.",
    };
    mockDecide.mockResolvedValueOnce(interactionDecision);

    const interactionRes = await request(appFor(actor)).put(path).send({ imageBase64: null }).expect(403);
    expect(interactionRes.body).toEqual({
      error: interactionDecision.explanation,
      details: {
        ...interactionDenial,
        code: "agent_interaction_denied",
        reason: "deny_agent_interaction",
      },
    });
    expect(mockSetAgentProfileAvatar).not.toHaveBeenCalled();
  });

  it("returns 403 with authorizationDeniedDetails when agent_config:update denies a board user", async () => {
    const actor: Request["actor"] = {
      type: "board",
      source: "session",
      userId,
      companyIds: [companyId],
      memberships: [{ companyId, status: "active", membershipRole: "member" }],
    };
    const decision: AuthorizationDecision = {
      allowed: false,
      action: "agent_config:update",
      reason: "deny_no_grant",
      explanation: "Missing agents:configure permission.",
    };
    mockDecide.mockResolvedValue(decision);

    const res = await request(appFor(actor)).put(path).send({ imageBase64 }).expect(403);

    expect(res.body).toEqual({
      error: decision.explanation,
      details: { reason: "deny_no_grant" },
    });
    expect(mockSetAgentProfileAvatar).not.toHaveBeenCalled();
  });

  it("rejects another agent using task_bridge credentials before checking permissions", async () => {
    const actor: Request["actor"] = {
      type: "agent",
      agentId: editorAgentId,
      companyId,
      keyScope: { kind: "task_bridge", parentIssueId: randomUUID() },
    };

    await request(appFor(actor)).put(path).send({ imageBase64 }).expect(403);
    await request(appFor(actor)).put(path).send({ imageBase64: null }).expect(403);

    expect(mockDecide).not.toHaveBeenCalled();
    expect(mockSetAgentProfileAvatar).not.toHaveBeenCalled();
  });

  it("rejects another agent using skill_test credentials before checking permissions", async () => {
    const actor: Request["actor"] = {
      type: "agent",
      agentId: editorAgentId,
      companyId,
      keyScope: { kind: "skill_test", issueId: randomUUID() },
    };

    await request(appFor(actor)).put(path).send({ imageBase64 }).expect(403);
    await request(appFor(actor)).put(path).send({ imageBase64: null }).expect(403);

    expect(mockDecide).not.toHaveBeenCalled();
    expect(mockSetAgentProfileAvatar).not.toHaveBeenCalled();
  });

  it("rejects cross-company agents, viewers, and unauthenticated callers before permission checks", async () => {
    await request(
      appFor({ type: "agent", agentId: editorAgentId, companyId: otherCompanyId }),
    ).put(path).send({ imageBase64 }).expect(403);

    await request(
      appFor({
        type: "board",
        source: "session",
        userId,
        companyIds: [companyId],
        memberships: [{ companyId, status: "active", membershipRole: "viewer" }],
      }),
    ).put(path).send({ imageBase64 }).expect(403);

    await request(appFor({ type: "none" })).put(path).send({ imageBase64 }).expect(401);

    expect(mockDecide).not.toHaveBeenCalled();
    expect(mockSetAgentProfileAvatar).not.toHaveBeenCalled();
  });

  it("returns 404 before checking configuration grants when target is an unreadable private agent", async () => {
    mockGetById.mockResolvedValue({
      id: targetAgentId,
      companyId,
      visibility: "private",
    });
    mockCanActorReadPrivateAgent.mockResolvedValue(false);

    const agentActor: Request["actor"] = {
      type: "agent",
      agentId: editorAgentId,
      companyId,
      source: "agent_jwt",
    };
    const boardActor: Request["actor"] = {
      type: "board",
      source: "session",
      userId,
      companyIds: [companyId],
      memberships: [{ companyId, status: "active", membershipRole: "member" }],
    };

    await request(appFor(agentActor)).put(path).send({ imageBase64 }).expect(404);
    await request(appFor(agentActor)).put(path).send({ imageBase64: null }).expect(404);
    await request(appFor(boardActor)).put(path).send({ imageBase64 }).expect(404);

    expect(mockCanActorReadPrivateAgent).toHaveBeenCalledTimes(3);
    expect(mockDecide).not.toHaveBeenCalled();
    expect(mockSetAgentProfileAvatar).not.toHaveBeenCalled();
  });

  it("returns 404 when the target agent is missing or belongs to another company", async () => {
    const actor: Request["actor"] = {
      type: "agent",
      agentId: editorAgentId,
      companyId,
      source: "agent_jwt",
    };

    mockGetById.mockResolvedValueOnce(null);
    await request(appFor(actor)).put(path).send({ imageBase64 }).expect(404);

    mockGetById.mockResolvedValueOnce({
      id: targetAgentId,
      companyId: otherCompanyId,
      visibility: "open",
    });
    await request(appFor(actor)).put(path).send({ imageBase64 }).expect(404);

    expect(mockDecide).not.toHaveBeenCalled();
    expect(mockSetAgentProfileAvatar).not.toHaveBeenCalled();
  });
});

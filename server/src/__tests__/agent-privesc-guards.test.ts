import express from "express";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { agentRoutes } from "../routes/agents.js";

const companyId = "11111111-1111-4111-8111-111111111111";
const ceoAgentId = "22222222-2222-4222-8222-222222222222";
const peerAgentId = "33333333-3333-4333-8333-333333333333";

const ceoAgent = {
  id: ceoAgentId,
  companyId,
  name: "CEO",
  urlKey: "ceo",
  role: "ceo",
  title: "CEO",
  icon: null,
  status: "idle",
  lifecycleState: "active",
  reportsTo: null,
  capabilities: null,
  adapterType: "process",
  adapterConfig: {},
  runtimeConfig: {},
  budgetMonthlyCents: 0,
  spentMonthlyCents: 0,
  pauseReason: null,
  pausedAt: null,
  permissions: { canCreateAgents: true },
  lastHeartbeatAt: null,
  metadata: null,
  defaultEnvironmentId: null,
  createdByUserId: null,
  createdAt: new Date("2026-04-11T00:00:00.000Z"),
  updatedAt: new Date("2026-04-11T00:00:00.000Z"),
};

const peerAgent = {
  ...ceoAgent,
  id: peerAgentId,
  name: "Engineer",
  urlKey: "engineer",
  role: "engineer",
  title: "Engineer",
  permissions: { canCreateAgents: false },
};

const mockAgentSvc = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
  updatePermissions: vi.fn(),
}));

const mockAccessSvc = vi.hoisted(() => ({
  decide: vi.fn(),
  hasPermission: vi.fn(async () => true),
  canUser: vi.fn(async () => true),
  ensureMembership: vi.fn(async () => undefined),
  setPrincipalPermission: vi.fn(async () => undefined),
}));

vi.mock("../services/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/index.js")>();
  return {
    ...actual,
    agentService: () => mockAgentSvc,
    accessService: () => mockAccessSvc,
    logActivity: vi.fn(async () => undefined),
  };
});

describe("agent privilege escalation route guards", () => {
  let currentActor: Express.Request["actor"];
  let app: express.Express;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = currentActor;
      next();
    });
    app.use("/api", agentRoutes({} as never));
    app.use(errorHandler);
  }, 60_000);

  beforeEach(() => {
    vi.clearAllMocks();
    mockAgentSvc.getById.mockImplementation(async (id: string) => {
      if (id === ceoAgentId) return ceoAgent;
      if (id === peerAgentId) return peerAgent;
      return null;
    });
  });

  it("runs profile-change consent check on mixed-field PATCH /api/agents/:id", async () => {
    currentActor = {
      type: "agent",
      agentId: peerAgentId,
      companyId,
      source: "agent_key",
    } as Express.Request["actor"];
    mockAccessSvc.decide.mockImplementation(async (input: { scope?: { requiresChangeGrant?: boolean } }) => {
      if (input.scope?.requiresChangeGrant === true) {
        return {
          allowed: false,
          action: "agent_config:update",
          reason: "deny_profile_consent",
          explanation: "Profile changes require consent",
        };
      }
      return {
        allowed: true,
        action: "agent_config:update",
        reason: "allow",
        explanation: "Allowed",
      };
    });

    const res = await request(app)
      .patch(`/api/agents/${peerAgentId}`)
      .send({ role: "ceo", icon: "bot" });
    expect(res.status).toBe(403);
    expect(mockAccessSvc.decide).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: expect.objectContaining({ requiresChangeGrant: true }),
      }),
    );
    expect(mockAgentSvc.update).not.toHaveBeenCalled();
  });

  it("blocks CEO agent self-modification and enforces access.decide on PATCH /api/agents/:id/permissions", async () => {
    currentActor = {
      type: "agent",
      agentId: ceoAgentId,
      companyId,
      source: "agent_key",
    } as Express.Request["actor"];
    mockAccessSvc.decide.mockResolvedValue({
      allowed: true,
      action: "agent_config:update",
      reason: "allow",
      explanation: "Allowed",
    });

    const selfRes = await request(app)
      .patch(`/api/agents/${ceoAgentId}/permissions`)
      .send({ canCreateAgents: true, canAssignTasks: true });
    expect(selfRes.status).toBe(403);
    expect(mockAgentSvc.updatePermissions).not.toHaveBeenCalled();

    mockAccessSvc.decide.mockResolvedValue({
      allowed: false,
      action: "agent_config:update",
      reason: "deny_low_trust",
      explanation: "Low-trust review agents cannot update agent config",
    });

    const lowTrustRes = await request(app)
      .patch(`/api/agents/${peerAgentId}/permissions`)
      .send({ canCreateAgents: true, canAssignTasks: true });
    expect(lowTrustRes.status).toBe(403);
    expect(mockAgentSvc.updatePermissions).not.toHaveBeenCalled();
  });
});

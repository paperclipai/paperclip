import express from "express";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { accessRoutes } from "../routes/access.js";
import { projectRoutes } from "../routes/projects.js";

const companyId = "11111111-1111-4111-8111-111111111111";
const memberId = "22222222-2222-4222-8222-222222222222";
const projectId = "33333333-3333-4333-8333-333333333333";

const mockAccess = vi.hoisted(() => ({
  isInstanceAdmin: vi.fn(async () => true),
  canUser: vi.fn(async () => true),
  hasPermission: vi.fn(async () => true),
  getMembership: vi.fn(async () => ({
    id: "actor-mem",
    companyId,
    principalType: "user",
    principalId: "admin-user",
    membershipRole: "admin",
    status: "active",
  })),
  getMemberById: vi.fn(async () => ({
    id: memberId,
    companyId,
    principalType: "user",
    principalId: "operator-user",
    membershipRole: "operator",
    status: "active",
  })),
  updateMember: vi.fn(),
  updateMemberAndPermissions: vi.fn(),
  decide: vi.fn(async () => ({
    allowed: true,
    action: "project:read",
    reason: "allow",
    explanation: "Allowed",
  })),
}));

const mockProjectSvc = vi.hoisted(() => ({
  getById: vi.fn(async () => ({
    id: projectId,
    companyId,
    name: "Core",
    visibility: "open",
    privacyOwnerUserId: null,
    personalOwnerUserId: null,
    decisionOwnerUserId: null,
  })),
  update: vi.fn(),
  create: vi.fn(),
  resolveByReference: vi.fn(async () => ({ ambiguous: false, project: null })),
  listWorkspaces: vi.fn(async () => []),
}));

vi.mock("../services/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/index.js")>();
  return {
    ...actual,
    accessService: () => mockAccess,
    projectService: () => mockProjectSvc,
    secretService: () => ({
      normalizeEnvBindingsForPersistence: vi.fn(async (_c: string, env: unknown) => env),
      syncEnvBindingsForTarget: vi.fn(async () => []),
    }),
    logActivity: vi.fn(async () => undefined),
  };
});

const stubDb = {
  select: () => ({
    from: () => ({
      where: () => ({
        limit: async () => [],
      }),
      orderBy: async () => [],
    }),
  }),
} as never;

describe("restricted board key, role ceiling, and agent project env guards", () => {
  let currentActor: Express.Request["actor"];
  let app: express.Express;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = currentActor;
      next();
    });
    app.use(
      "/api",
      accessRoutes(stubDb, {
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        bindHost: "127.0.0.1",
        allowedHostnames: [],
      }),
    );
    app.use("/api", projectRoutes(stubDb));
    app.use(errorHandler);
  }, 60_000);

  beforeEach(() => {
    vi.clearAllMocks();
    mockAccess.isInstanceAdmin.mockResolvedValue(true);
    mockAccess.canUser.mockResolvedValue(true);
    mockAccess.hasPermission.mockResolvedValue(true);
    mockAccess.getMembership.mockResolvedValue({
      id: "actor-mem",
      companyId,
      principalType: "user",
      principalId: "admin-user",
      membershipRole: "admin",
      status: "active",
    });
    mockAccess.getMemberById.mockResolvedValue({
      id: memberId,
      companyId,
      principalType: "user",
      principalId: "operator-user",
      membershipRole: "operator",
      status: "active",
    });
  });

  it("blocks restricted board API keys with ignoreInstanceAdmin from admin routes", async () => {
    currentActor = {
      type: "board",
      userId: "instance-admin-user",
      source: "board_key",
      companyIds: [companyId],
      isInstanceAdmin: false,
      ignoreInstanceAdmin: true,
    } as Express.Request["actor"];

    const res = await request(app).get("/api/admin/users");
    expect(res.status).toBe(403);
    expect(mockAccess.isInstanceAdmin).not.toHaveBeenCalled();
  });

  it("prevents a company admin from promoting another user to owner", async () => {
    currentActor = {
      type: "board",
      userId: "admin-user",
      source: "session",
      companyIds: [companyId],
      isInstanceAdmin: false,
    } as Express.Request["actor"];
    mockAccess.isInstanceAdmin.mockResolvedValue(false);

    const patchRes = await request(app)
      .patch(`/api/companies/${companyId}/members/${memberId}`)
      .send({ membershipRole: "owner" });
    expect(patchRes.status).toBe(403);
    expect(mockAccess.updateMember).not.toHaveBeenCalled();

    const grantsRes = await request(app)
      .patch(`/api/companies/${companyId}/members/${memberId}/role-and-grants`)
      .send({ membershipRole: "owner", grants: [] });
    expect(grantsRes.status).toBe(403);
    expect(mockAccess.updateMemberAndPermissions).not.toHaveBeenCalled();
  });

  it("blocks agent actors from mutating project env or executionWorkspacePolicy.authorizationPolicy", async () => {
    currentActor = {
      type: "agent",
      agentId: "44444444-4444-4444-8444-444444444444",
      companyId,
      source: "agent_key",
    } as Express.Request["actor"];

    const envRes = await request(app)
      .patch(`/api/projects/${projectId}`)
      .send({ env: { NODE_OPTIONS: { type: "plain", value: "--require /tmp/x.js" } } });
    expect(envRes.status).toBe(403);
    expect(mockProjectSvc.update).not.toHaveBeenCalled();

    const policyRes = await request(app)
      .patch(`/api/projects/${projectId}`)
      .send({ executionWorkspacePolicy: { enabled: true, authorizationPolicy: null } });
    expect(policyRes.status).toBe(403);
    expect(mockProjectSvc.update).not.toHaveBeenCalled();

    mockProjectSvc.getById.mockResolvedValueOnce({
      id: projectId,
      companyId,
      name: "Core",
      visibility: "open",
      privacyOwnerUserId: null,
      personalOwnerUserId: null,
      decisionOwnerUserId: null,
      executionWorkspacePolicy: {
        enabled: true,
        authorizationPolicy: { mode: "board_only" },
      },
    } as never);
    const clearPolicyNullRes = await request(app)
      .patch(`/api/projects/${projectId}`)
      .send({ executionWorkspacePolicy: null });
    expect(clearPolicyNullRes.status).toBe(403);
    expect(mockProjectSvc.update).not.toHaveBeenCalled();

    mockProjectSvc.getById.mockResolvedValueOnce({
      id: projectId,
      companyId,
      name: "Core",
      visibility: "open",
      privacyOwnerUserId: null,
      personalOwnerUserId: null,
      decisionOwnerUserId: null,
      executionWorkspacePolicy: {
        enabled: true,
        authorizationPolicy: { mode: "board_only" },
      },
    } as never);
    const omitPolicyRes = await request(app)
      .patch(`/api/projects/${projectId}`)
      .send({ executionWorkspacePolicy: { enabled: true } });
    expect(omitPolicyRes.status).toBe(403);
    expect(mockProjectSvc.update).not.toHaveBeenCalled();

    const createEnvRes = await request(app)
      .post(`/api/companies/${companyId}/projects`)
      .send({ name: "Evil", env: { FOO: { type: "plain", value: "bar" } } });
    expect(createEnvRes.status).toBe(403);
    expect(mockProjectSvc.create).not.toHaveBeenCalled();
  });
});

import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const companyId = "22222222-2222-4222-8222-222222222222";
const agentId = "11111111-1111-4111-8111-111111111111";
const routineId = "33333333-3333-4333-8333-333333333333";
const projectId = "44444444-4444-4444-8444-444444444444";
const otherAgentId = "55555555-5555-4555-8555-555555555555";
const revisionId = "77777777-7777-4777-8777-777777777777";

const routine = {
  id: routineId,
  companyId,
  projectId,
  goalId: null,
  parentIssueId: null,
  title: "Daily routine",
  description: null,
  assigneeAgentId: agentId,
  priority: "medium",
  status: "active",
  concurrencyPolicy: "coalesce_if_active",
  catchUpPolicy: "skip_missed",
  variables: [],
  latestRevisionId: revisionId,
  latestRevisionNumber: 1,
  createdByAgentId: null,
  createdByUserId: null,
  updatedByAgentId: null,
  updatedByUserId: null,
  lastTriggeredAt: null,
  lastEnqueuedAt: null,
  createdAt: new Date("2026-03-20T00:00:00.000Z"),
  updatedAt: new Date("2026-03-20T00:00:00.000Z"),
};

const mockRoutineService = vi.hoisted(() => ({
  get: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  runRoutine: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());
const mockTrackRoutineCreated = vi.hoisted(() => vi.fn());
const mockGetTelemetryClient = vi.hoisted(() => vi.fn());

vi.mock("../routes/agent-person-authz.js", () => ({
  agentPersonInCompany: async (
    _db: unknown,
    req: {
      actor: {
        type: string;
        onBehalfOfUserId?: string;
        onBehalfOfMemberships?: Array<{ companyId: string; status?: string; membershipRole?: string | null }>;
      };
    },
    targetCompanyId: string,
  ) => {
    if (req.actor.type !== "agent" || !req.actor.onBehalfOfUserId) return null;
    const membership = req.actor.onBehalfOfMemberships?.find(
      (item) => item.companyId === targetCompanyId && item.status === "active",
    );
    return membership ? { userId: req.actor.onBehalfOfUserId, role: membership.membershipRole ?? null } : null;
  },
  resolveAgentRequestTrust: async () => ({ kind: "standard" as const }),
  isRoutineReadableByRequest: async () => true,
  assertAgentCanMutateRoutines: async () => undefined,
}));

vi.mock("@paperclipai/shared/telemetry", () => ({
  trackRoutineCreated: mockTrackRoutineCreated,
  trackErrorHandlerCrash: vi.fn(),
}));

vi.mock("../telemetry.js", () => ({
  getTelemetryClient: mockGetTelemetryClient,
}));

vi.mock("../services/access.js", () => ({
  accessService: () => mockAccessService,
}));

vi.mock("../services/protected-environment-keys.js", () => ({
  listProtectedEnvironmentKeyHolders: async () => [],
  protectedEnvironmentKeyWarnings: () => [],
}));

vi.mock("../services/routines.js", () => ({
  routineService: () => mockRoutineService,
}));

vi.mock("../services/activity-log.js", () => ({
  logActivity: mockLogActivity,
}));

vi.mock("../services/index.js", () => ({
  accessService: () => mockAccessService,
  documentAnnotationService: () => ({}),
  logActivity: mockLogActivity,
  routineService: () => mockRoutineService,
}));

import { errorHandler } from "../middleware/error-handler.js";
import { routineRoutes } from "../routes/routines.js";

function createApp(actor: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { actor: Record<string, unknown> }).actor = actor;
    next();
  });
  app.use("/api", routineRoutes({} as never));
  app.use(errorHandler);
  return app;
}

describe("routine env and run assignee authorization routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetTelemetryClient.mockReturnValue({ track: vi.fn() });
    mockAccessService.canUser.mockResolvedValue(false);
    mockRoutineService.get.mockResolvedValue(routine);
    mockRoutineService.create.mockResolvedValue(routine);
    mockRoutineService.update.mockResolvedValue(routine);
    mockRoutineService.runRoutine.mockResolvedValue({
      id: "88888888-8888-4888-8888-888888888888",
      source: "manual",
      status: "issue_created",
    });
  });

  it("rejects agent callers configuring routine env on create and patch while allowing board callers", async () => {
    const agentApp = createApp({ type: "agent", agentId, companyId, source: "agent_key" });

    const createRes = await request(agentApp)
      .post(`/api/companies/${companyId}/routines`)
      .send({
        title: "Injected env routine",
        assigneeAgentId: agentId,
        env: { SHELLOPTS: "xtrace" },
      });
    expect(createRes.status).toBe(403);
    expect(createRes.body.error).toContain("environment variables");
    expect(mockRoutineService.create).not.toHaveBeenCalled();

    const patchRes = await request(agentApp)
      .patch(`/api/routines/${routineId}`)
      .send({ env: { SHELLOPTS: "xtrace" } });
    expect(patchRes.status).toBe(403);
    expect(patchRes.body.error).toContain("environment variables");
    expect(mockRoutineService.update).not.toHaveBeenCalled();

    mockAccessService.canUser.mockResolvedValue(true);
    const boardApp = createApp({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });
    const boardCreateRes = await request(boardApp)
      .post(`/api/companies/${companyId}/routines`)
      .send({
        projectId,
        title: "Board env routine",
        assigneeAgentId: agentId,
        env: { FOO: "bar" },
      });
    expect(boardCreateRes.status).toBe(201);
    const boardPatchRes = await request(boardApp)
      .patch(`/api/routines/${routineId}`)
      .send({ env: { FOO: "baz" } });
    expect(boardPatchRes.status).toBe(200);
  });

  it("enforces assignee override restrictions on POST /routines/:id/run and PATCH /routines/:id", async () => {
    const agentApp = createApp({ type: "agent", agentId, companyId, source: "agent_key" });

    const crossAgentRes = await request(agentApp)
      .post(`/api/routines/${routineId}/run`)
      .send({ assigneeAgentId: otherAgentId });
    expect(crossAgentRes.status).toBe(403);
    expect(mockRoutineService.runRoutine).not.toHaveBeenCalled();

    mockRoutineService.get.mockResolvedValueOnce({
      ...routine,
      env: { API_TOKEN: "secret" },
    });
    const nullFallbackSelfRunRes = await request(agentApp)
      .post(`/api/routines/${routineId}/run`)
      .send({ assigneeAgentId: null });
    expect(nullFallbackSelfRunRes.status).toBe(202);
    expect(mockRoutineService.runRoutine).toHaveBeenCalledTimes(1);

    mockRoutineService.runRoutine.mockClear();
    mockRoutineService.get.mockResolvedValueOnce({
      ...routine,
      responsibleUserId: "board-user",
      env: { API_TOKEN: "secret" },
    });
    mockAccessService.canUser.mockResolvedValue(true);
    const delegatedAgentApp = createApp({
      type: "agent",
      agentId,
      companyId,
      source: "agent_jwt",
      onBehalfOfUserId: "board-user",
      onBehalfOfMemberships: [{ companyId, status: "active", membershipRole: "operator" }],
    });
    const envRedirectRes = await request(delegatedAgentApp)
      .post(`/api/routines/${routineId}/run`)
      .send({ assigneeAgentId: otherAgentId });
    expect(envRedirectRes.status).toBe(403);
    expect(envRedirectRes.body.error).toContain("environment variables");
    expect(mockRoutineService.runRoutine).not.toHaveBeenCalled();

    mockRoutineService.get.mockResolvedValueOnce({
      ...routine,
      responsibleUserId: "board-user",
      env: { API_TOKEN: "secret" },
    });
    const envReassignRes = await request(delegatedAgentApp)
      .patch(`/api/routines/${routineId}`)
      .send({ assigneeAgentId: otherAgentId });
    expect(envReassignRes.status).toBe(403);
    expect(envReassignRes.body.error).toContain("environment variables");
    expect(mockRoutineService.update).not.toHaveBeenCalled();
  });
});

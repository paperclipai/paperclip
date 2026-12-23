import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { forbidden } from "../errors.js";

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  getIdentityById: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  getRun: vi.fn(),
  getRunReadAccess: vi.fn(),
  getRunLogAccess: vi.fn(),
  getRunWorkspaceAccess: vi.fn(),
  getRetryExhaustedReason: vi.fn(),
  decorateActiveRunStatus: vi.fn((run: Record<string, unknown>) => ({ ...run, decorated: true })),
  buildRunOutputSilence: vi.fn(),
  listEvents: vi.fn(),
  readLog: vi.fn(),
  cancelRun: vi.fn(),
}));

const mockExecutionProjectionForRun = vi.hoisted(() => vi.fn());
const mockListRunIdentityContexts = vi.hoisted(() => vi.fn());
const mockReadTaskPanelActivations = vi.hoisted(() => vi.fn());

const mockInstanceSettingsService = vi.hoisted(() => ({
  get: vi.fn(),
  getExperimental: vi.fn(),
  getGeneral: vi.fn(),
  listCompanyIds: vi.fn(),
}));

const mockRunSecretRedactionRegistry = vi.hoisted(() => ({
  redactForRuns: vi.fn(async (_companyId: string, values: unknown[]) => values),
  redactForRun: vi.fn(async (_companyId: string, _runId: string, value: unknown) => value),
  redactorForRun: vi.fn(async () => <T>(value: T) => value),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  decide: vi.fn(),
  hasPermission: vi.fn(),
}));

const mockWorkspaceOperationService = vi.hoisted(() => ({
  getById: vi.fn(),
  listForRun: vi.fn(),
  readLog: vi.fn(),
}));

const mockCanActorReadHeartbeatRun = vi.hoisted(() => vi.fn());
const mockFilterReadableWorkspaceOperations = vi.hoisted(() => vi.fn());
const mockAssertSupportSessionMayReadRun = vi.hoisted(() => vi.fn());
const mockWithoutGoogleOperationsForSupportSession = vi.hoisted(() => vi.fn());
const mockLogActivity = vi.hoisted(() => vi.fn());

vi.mock("../services/execution-projection.js", () => ({
  executionProjectionForRun: mockExecutionProjectionForRun,
  executionProjectionsForRuns: vi.fn(async () => new Map()),
}));

vi.mock("../services/run-identity.js", () => ({
  listRunIdentityContexts: mockListRunIdentityContexts,
}));

vi.mock("../services/plugin-task-panels.js", () => ({
  readTaskPanelActivations: mockReadTaskPanelActivations,
}));

vi.mock("../services/heartbeat-run-privacy.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat-run-privacy.js")>();
  return {
    ...actual,
    canActorReadHeartbeatRun: mockCanActorReadHeartbeatRun,
    filterReadableWorkspaceOperations: mockFilterReadableWorkspaceOperations,
  };
});

vi.mock("../services/cloud-support-session.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/cloud-support-session.js")>();
  return {
    ...actual,
    assertSupportSessionMayReadRun: mockAssertSupportSessionMayReadRun,
    withoutGoogleOperationsForSupportSession: mockWithoutGoogleOperationsForSupportSession,
  };
});

vi.mock("../services/agents.js", () => ({
  agentService: () => mockAgentService,
}));

vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: () => mockHeartbeatService,
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => mockInstanceSettingsService,
}));

vi.mock("../services/run-secret-redaction.js", () => ({
  createRunSecretRedactionRegistry: () => mockRunSecretRedactionRegistry,
}));

vi.mock("../services/index.js", () => ({
  agentService: () => mockAgentService,
  agentInstructionsService: () => ({}),
  accessService: () => mockAccessService,
  approvalService: () => ({}),
  builtInAgentService: () => ({ ensureCompanyDefaultAgentGrants: vi.fn() }),
  companySkillService: () => ({ listRuntimeSkillEntries: vi.fn() }),
  budgetService: () => ({}),
  heartbeatService: () => mockHeartbeatService,
  issueApprovalService: () => ({}),
  issueService: () => ({ getById: vi.fn(), getByIdentifier: vi.fn() }),
  logActivity: mockLogActivity,
  secretService: () => ({}),
  syncInstructionsBundleConfigFromFilePath: vi.fn((_agent, config) => config),
  workspaceOperationService: () => mockWorkspaceOperationService,
}));

vi.mock("../adapters/index.js", () => ({
  findServerAdapter: vi.fn(),
  listAdapterModels: vi.fn(),
  detectAdapterModel: vi.fn(),
  findActiveServerAdapter: vi.fn(),
  requireServerAdapter: vi.fn(),
}));

import { agentRoutes } from "../routes/agents.js";
import { errorHandler } from "../middleware/index.js";

const companyId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const issueId = "33333333-3333-4333-8333-333333333333";

function makeRun() {
  return {
    id: runId,
    companyId,
    agentId: "44444444-4444-4444-8444-444444444444",
    scopeKind: "issue" as const,
    issueId,
    status: "succeeded",
    executionWorkspaceId: null,
  };
}

function createBarrier(expectedCount: number, timeoutMs = 400) {
  let arrived = 0;
  let release!: () => void;
  let fail!: (error: Error) => void;
  const gate = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  let timer: ReturnType<typeof setTimeout> | null = null;

  return {
    arrive: async <T>(value: T): Promise<T> => {
      arrived += 1;
      if (arrived === 1) {
        timer = setTimeout(() => {
          fail(new Error(`Concurrency barrier timed out: only ${arrived}/${expectedCount} operations were in flight simultaneously`));
        }, timeoutMs);
      }
      if (arrived >= expectedCount) {
        if (timer) clearTimeout(timer);
        release();
      }
      await gate;
      return value;
    },
    get maxInFlight() {
      return arrived;
    },
  };
}

function createApp(actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", agentRoutes({} as never));
  app.use(errorHandler);
  return app;
}

const boardActor = {
  type: "board" as const,
  userId: "user-1",
  source: "cloud_tenant" as const,
  companyIds: [companyId],
};

describe("heartbeat run detail cold-open perf and error precedence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const run = makeRun();
    mockHeartbeatService.getRun.mockResolvedValue(run);
    mockHeartbeatService.getRunReadAccess.mockResolvedValue(run);
    mockHeartbeatService.getRunLogAccess.mockResolvedValue(run);
    mockHeartbeatService.getRunWorkspaceAccess.mockResolvedValue(run);
    mockHeartbeatService.getRetryExhaustedReason.mockResolvedValue("max_retries");
    mockHeartbeatService.decorateActiveRunStatus.mockImplementation((value) => ({ ...value, decorated: true }));
    mockHeartbeatService.buildRunOutputSilence.mockResolvedValue({ silentMs: 0 });
    mockHeartbeatService.listEvents.mockResolvedValue([{ id: "evt-1", seq: 1, payload: { text: "hello" } }]);
    mockHeartbeatService.readLog.mockResolvedValue({ content: "log line", nextOffset: 8 });
    mockHeartbeatService.cancelRun.mockResolvedValue(run);
    mockExecutionProjectionForRun.mockResolvedValue({ mode: "native" });
    mockListRunIdentityContexts.mockResolvedValue([{ id: "ctx-1" }]);
    mockReadTaskPanelActivations.mockResolvedValue([{ id: "panel-1", payload: { ok: true } }]);
    mockInstanceSettingsService.getGeneral.mockResolvedValue({ censorUsernameInLogs: false });
    mockAccessService.decide.mockResolvedValue({ allowed: true });
    mockCanActorReadHeartbeatRun.mockResolvedValue(true);
    mockAssertSupportSessionMayReadRun.mockResolvedValue(undefined);
    mockWorkspaceOperationService.listForRun.mockResolvedValue([]);
    mockFilterReadableWorkspaceOperations.mockImplementation(async (_db, _access, _actor, ops) => ops);
    mockWithoutGoogleOperationsForSupportSession.mockImplementation(async (_db, _actor, _companyId, ops) => ops);
    mockRunSecretRedactionRegistry.redactForRun.mockImplementation(async (_companyId, _runId, value) => value);
    mockRunSecretRedactionRegistry.redactorForRun.mockResolvedValue(<T>(value: T) => value);
  });

  it("GET /heartbeat-runs/:runId passes verifiedCompanyScopeReadId, overlaps auth checks, and hydrates all 5 reads concurrently", async () => {
    const authBarrier = createBarrier(2);
    mockCanActorReadHeartbeatRun.mockImplementation(async () => authBarrier.arrive(true));
    mockAssertSupportSessionMayReadRun.mockImplementation(async () => {
      await authBarrier.arrive(undefined);
    });

    const hydrationBarrier = createBarrier(5);
    mockHeartbeatService.getRetryExhaustedReason.mockImplementation(async () => hydrationBarrier.arrive("max_retries"));
    mockExecutionProjectionForRun.mockImplementation(async () => hydrationBarrier.arrive({ mode: "native" }));
    mockListRunIdentityContexts.mockImplementation(async () => hydrationBarrier.arrive([{ id: "ctx-1" }]));
    mockHeartbeatService.buildRunOutputSilence.mockImplementation(async () => hydrationBarrier.arrive({ silentMs: 12 }));
    mockInstanceSettingsService.getGeneral.mockImplementation(async () => hydrationBarrier.arrive({ censorUsernameInLogs: false }));

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/heartbeat-runs/${runId}`);

    expect(res.status).toBe(200);
    expect(authBarrier.maxInFlight).toBe(2);
    expect(hydrationBarrier.maxInFlight).toBe(5);
    expect(mockCanActorReadHeartbeatRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      boardActor,
      expect.objectContaining({ companyId, issueId }),
      { verifiedCompanyScopeReadId: companyId },
    );
    expect(res.body).toEqual(expect.objectContaining({
      id: runId,
      companyId,
      decorated: true,
      execution: { mode: "native" },
      identityHistory: [{ id: "ctx-1" }],
      retryExhaustedReason: "max_retries",
      outputSilence: { silentMs: 12 },
    }));
    expect(mockRunSecretRedactionRegistry.redactorForRun).toHaveBeenCalledTimes(1);
  });

  it("GET /heartbeat-runs/:runId preserves 404 precedence when issue read is denied even if support-session check rejects first", async () => {
    mockCanActorReadHeartbeatRun.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return false;
    });
    mockAssertSupportSessionMayReadRun.mockRejectedValue(
      forbidden("Google data restricted", { code: "support_session_google_data_restricted" }),
    );

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/heartbeat-runs/${runId}`);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Heartbeat run not found" });
    expect(mockExecutionProjectionForRun).not.toHaveBeenCalled();
  });

  it("GET /heartbeat-runs/:runId returns 403 when issue read succeeds and support-session check rejects", async () => {
    mockCanActorReadHeartbeatRun.mockResolvedValue(true);
    mockAssertSupportSessionMayReadRun.mockRejectedValue(
      forbidden("Google data restricted", { code: "support_session_google_data_restricted" }),
    );

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/heartbeat-runs/${runId}`);

    expect(res.status).toBe(403);
    expect(res.body).toEqual(expect.objectContaining({
      error: "Google data restricted",
    }));
    expect(mockExecutionProjectionForRun).not.toHaveBeenCalled();
  });

  it("GET /heartbeat-runs/:runId returns 403 without calling issue read when company_scope:read is denied", async () => {
    mockAccessService.decide.mockResolvedValue({ allowed: false });

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/heartbeat-runs/${runId}`);

    expect(res.status).toBe(403);
    expect(mockCanActorReadHeartbeatRun).not.toHaveBeenCalled();
    expect(mockAssertSupportSessionMayReadRun).not.toHaveBeenCalled();
  });

  it("GET /heartbeat-runs/:runId/events overlaps auth checks and runs listEvents + redaction options concurrently", async () => {
    const authBarrier = createBarrier(2);
    mockCanActorReadHeartbeatRun.mockImplementation(async () => authBarrier.arrive(true));
    mockAssertSupportSessionMayReadRun.mockImplementation(async () => {
      await authBarrier.arrive(undefined);
    });

    const eventsBarrier = createBarrier(2);
    mockHeartbeatService.listEvents.mockImplementation(async () =>
      eventsBarrier.arrive([{ id: "evt-1", seq: 1, payload: { text: "ok" } }]),
    );
    mockInstanceSettingsService.getGeneral.mockImplementation(async () =>
      eventsBarrier.arrive({ censorUsernameInLogs: false }),
    );

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/heartbeat-runs/${runId}/events`);

    expect(res.status).toBe(200);
    expect(authBarrier.maxInFlight).toBe(2);
    expect(eventsBarrier.maxInFlight).toBe(2);
    expect(mockCanActorReadHeartbeatRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      boardActor,
      expect.objectContaining({ companyId, issueId }),
      { verifiedCompanyScopeReadId: companyId },
    );
    expect(res.body).toEqual([{ id: "evt-1", seq: 1, payload: { text: "ok" } }]);
  });

  it("GET /heartbeat-runs/:runId/events?view=plugin-panels runs panel read + redaction options concurrently", async () => {
    const panelBarrier = createBarrier(2);
    mockReadTaskPanelActivations.mockImplementation(async () =>
      panelBarrier.arrive([{ id: "panel-1", payload: { ok: true } }]),
    );
    mockInstanceSettingsService.getGeneral.mockImplementation(async () =>
      panelBarrier.arrive({ censorUsernameInLogs: false }),
    );

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/heartbeat-runs/${runId}/events?view=plugin-panels`);

    expect(res.status).toBe(200);
    expect(panelBarrier.maxInFlight).toBe(2);
    expect(res.body).toEqual([{ id: "panel-1", payload: { ok: true } }]);
  });

  it("GET /heartbeat-runs/:runId/log passes verifiedCompanyScopeReadId and overlaps auth checks", async () => {
    const authBarrier = createBarrier(2);
    mockCanActorReadHeartbeatRun.mockImplementation(async () => authBarrier.arrive(true));
    mockAssertSupportSessionMayReadRun.mockImplementation(async () => {
      await authBarrier.arrive(undefined);
    });

    const app = createApp(boardActor);
    const res = await request(app).get(`/api/heartbeat-runs/${runId}/log`);

    expect(res.status).toBe(200);
    expect(authBarrier.maxInFlight).toBe(2);
    expect(mockCanActorReadHeartbeatRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      boardActor,
      expect.objectContaining({ companyId, issueId }),
      { verifiedCompanyScopeReadId: companyId },
    );
    expect(res.body).toEqual({ content: "log line", nextOffset: 8 });
  });

  it("GET /heartbeat-runs/:runId/workspace-operations passes verifiedCompanyScopeReadId", async () => {
    const app = createApp(boardActor);
    const res = await request(app).get(`/api/heartbeat-runs/${runId}/workspace-operations`);

    expect(res.status).toBe(200);
    expect(mockCanActorReadHeartbeatRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      boardActor,
      expect.objectContaining({ companyId, issueId }),
      { verifiedCompanyScopeReadId: companyId },
    );
  });

  it("POST /heartbeat-runs/:runId/cancel does NOT pass verifiedCompanyScopeReadId because company_scope:read was not checked", async () => {
    const app = createApp(boardActor);
    const res = await request(app).post(`/api/heartbeat-runs/${runId}/cancel`).send({});

    expect(res.status).toBe(200);
    expect(mockCanActorReadHeartbeatRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      boardActor,
      expect.objectContaining({ companyId, issueId }),
      undefined,
    );
  });
});

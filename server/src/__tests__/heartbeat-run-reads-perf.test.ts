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

const mockActivityService = vi.hoisted(() => ({
  listWithActorNames: vi.fn(),
  forIssue: vi.fn(),
  runsForIssue: vi.fn(),
  issuesForRun: vi.fn(),
  create: vi.fn(),
  withActorNames: vi.fn(),
  inputFactsForIssue: vi.fn(),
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
const mockIssueReadSqlCondition = vi.hoisted(() => vi.fn());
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

vi.mock("../services/authorization.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/authorization.js")>();
  return {
    ...actual,
    issueReadSqlCondition: mockIssueReadSqlCondition,
  };
});

vi.mock("../services/agents.js", () => ({
  agentService: () => mockAgentService,
}));

vi.mock("../services/activity.js", () => ({
  activityService: () => mockActivityService,
  normalizeActivityLimit: (limit: number | undefined) => limit ?? 100,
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
import { activityRoutes } from "../routes/activity.js";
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
    stdoutExcerpt: "secret-token-value",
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
  app.use("/api", activityRoutes({} as never));
  app.use(errorHandler);
  return app;
}

const boardActor = {
  type: "board" as const,
  userId: "user-1",
  source: "cloud_tenant" as const,
  companyIds: [companyId],
};

const supportActor = {
  type: "board" as const,
  userId: "support-user-1",
  source: "cloud_tenant" as const,
  companyIds: [companyId],
  supportSession: true,
};

function makeMaskingRedactor(secret: string) {
  const mask = <T>(value: T): T => {
    if (typeof value === "string") {
      return value.split(secret).join("[REDACTED]") as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => mask(item)) as T;
    }
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, mask(v)]),
      ) as T;
    }
    return value;
  };
  return mask;
}

describe("heartbeat run reads perf, overlap, redaction, and fail-closed auth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const run = makeRun();
    mockHeartbeatService.getRun.mockResolvedValue(run);
    mockHeartbeatService.getRunReadAccess.mockResolvedValue({
      id: run.id,
      companyId: run.companyId,
      scopeKind: run.scopeKind,
      issueId: run.issueId,
      status: run.status,
    });
    mockHeartbeatService.getRunLogAccess.mockResolvedValue(run);
    mockHeartbeatService.getRunWorkspaceAccess.mockResolvedValue(run);
    mockHeartbeatService.getRetryExhaustedReason.mockResolvedValue("max_retries");
    mockHeartbeatService.decorateActiveRunStatus.mockImplementation((value) => ({ ...value, decorated: true }));
    mockHeartbeatService.buildRunOutputSilence.mockResolvedValue({ silentMs: 0 });
    mockHeartbeatService.listEvents.mockResolvedValue([{ id: "evt-1", seq: 1, payload: { text: "secret-token-value" } }]);
    mockHeartbeatService.readLog.mockResolvedValue({ content: "secret-token-value", nextOffset: 18 });
    mockExecutionProjectionForRun.mockResolvedValue({ mode: "native" });
    mockListRunIdentityContexts.mockResolvedValue([{ id: "ctx-1" }]);
    mockReadTaskPanelActivations.mockResolvedValue([{ id: "panel-1", payload: { text: "secret-token-value" } }]);
    mockInstanceSettingsService.getGeneral.mockResolvedValue({ censorUsernameInLogs: false });
    mockAccessService.decide.mockResolvedValue({ allowed: true });
    mockCanActorReadHeartbeatRun.mockResolvedValue(true);
    mockAssertSupportSessionMayReadRun.mockResolvedValue(undefined);
    mockWorkspaceOperationService.listForRun.mockResolvedValue([
      { id: "op-1", heartbeatRunId: runId, metadata: { detail: "ok" } },
    ]);
    mockFilterReadableWorkspaceOperations.mockImplementation(async (_db, _access, _actor, ops) => ops);
    mockWithoutGoogleOperationsForSupportSession.mockImplementation(async (_db, _actor, _companyId, ops) => ops);
    mockIssueReadSqlCondition.mockResolvedValue({ sqlCondition: true });
    mockActivityService.issuesForRun.mockResolvedValue([{ issueId, title: "Tracked issue" }]);
    mockRunSecretRedactionRegistry.redactorForRun.mockResolvedValue(makeMaskingRedactor("secret-token-value"));
    mockRunSecretRedactionRegistry.redactForRun.mockImplementation(async (_cid, _rid, value) => value);
  });

  it("GET /heartbeat-runs/:runId/issues overlaps canActorReadHeartbeatRun with issueReadSqlCondition and forwards knownRun", async () => {
    const barrier = createBarrier(2);
    mockCanActorReadHeartbeatRun.mockImplementation(async () => barrier.arrive(true));
    mockIssueReadSqlCondition.mockImplementation(async () => barrier.arrive({ sqlCondition: true }));

    const res = await request(createApp(boardActor)).get(`/api/heartbeat-runs/${runId}/issues`);

    expect(res.status).toBe(200);
    expect(barrier.maxInFlight).toBe(2);
    expect(mockCanActorReadHeartbeatRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      boardActor,
      expect.objectContaining({ id: runId, companyId, issueId }),
      { verifiedCompanyScopeReadId: companyId },
    );
    expect(mockActivityService.issuesForRun).toHaveBeenCalledWith(
      runId,
      { sqlCondition: true },
      { companyId, issueId },
    );
    expect(res.body).toEqual([{ issueId, title: "Tracked issue" }]);
  });

  it("GET /heartbeat-runs/:runId/issues fails closed on 403 company_scope:read before reading run privacy or issues", async () => {
    mockAccessService.decide.mockResolvedValue({ allowed: false });

    const res = await request(createApp(boardActor)).get(`/api/heartbeat-runs/${runId}/issues`);

    expect(res.status).toBe(403);
    expect(mockCanActorReadHeartbeatRun).not.toHaveBeenCalled();
    expect(mockIssueReadSqlCondition).not.toHaveBeenCalled();
    expect(mockActivityService.issuesForRun).not.toHaveBeenCalled();
  });

  it("GET /heartbeat-runs/:runId/issues returns [] without calling issuesForRun when run read is denied", async () => {
    mockCanActorReadHeartbeatRun.mockResolvedValue(false);

    const res = await request(createApp(boardActor)).get(`/api/heartbeat-runs/${runId}/issues`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    expect(mockActivityService.issuesForRun).not.toHaveBeenCalled();
  });

  it("GET /heartbeat-runs/:runId overlaps redactorForRun with hydration reads and redacts without trailing redactForRun", async () => {
    const barrier = createBarrier(6);
    mockHeartbeatService.getRetryExhaustedReason.mockImplementation(async () => barrier.arrive("max_retries"));
    mockExecutionProjectionForRun.mockImplementation(async () => barrier.arrive({ mode: "native" }));
    mockListRunIdentityContexts.mockImplementation(async () => barrier.arrive([{ id: "ctx-1" }]));
    mockHeartbeatService.buildRunOutputSilence.mockImplementation(async () => barrier.arrive({ silentMs: 5 }));
    mockInstanceSettingsService.getGeneral.mockImplementation(async () => barrier.arrive({ censorUsernameInLogs: false }));
    mockRunSecretRedactionRegistry.redactorForRun.mockImplementation(async () =>
      barrier.arrive(makeMaskingRedactor("secret-token-value")),
    );

    const res = await request(createApp(boardActor)).get(`/api/heartbeat-runs/${runId}`);

    expect(res.status).toBe(200);
    expect(barrier.maxInFlight).toBe(6);
    expect(mockRunSecretRedactionRegistry.redactorForRun).toHaveBeenCalledWith(companyId, runId, "user-1");
    expect(mockRunSecretRedactionRegistry.redactForRun).not.toHaveBeenCalled();
    expect(res.body.stdoutExcerpt).toBe("[REDACTED]");
  });

  it("GET /heartbeat-runs/:runId never prepares redactor when unauthorized", async () => {
    mockCanActorReadHeartbeatRun.mockResolvedValue(false);

    const denied = await request(createApp(boardActor)).get(`/api/heartbeat-runs/${runId}`);
    expect(denied.status).toBe(404);
    expect(mockRunSecretRedactionRegistry.redactorForRun).not.toHaveBeenCalled();
    expect(mockRunSecretRedactionRegistry.redactForRun).not.toHaveBeenCalled();

    mockCanActorReadHeartbeatRun.mockResolvedValue(true);
    mockAssertSupportSessionMayReadRun.mockRejectedValue(forbidden("Google data restricted"));

    const supportDenied = await request(createApp(boardActor)).get(`/api/heartbeat-runs/${runId}`);
    expect(supportDenied.status).toBe(403);
    expect(mockRunSecretRedactionRegistry.redactorForRun).not.toHaveBeenCalled();
  });

  it("GET /heartbeat-runs/:runId/events overlaps listEvents, redaction options, and redactorForRun", async () => {
    const barrier = createBarrier(3);
    mockHeartbeatService.listEvents.mockImplementation(async () =>
      barrier.arrive([{ id: "evt-1", seq: 1, payload: { text: "secret-token-value" } }]),
    );
    mockInstanceSettingsService.getGeneral.mockImplementation(async () =>
      barrier.arrive({ censorUsernameInLogs: false }),
    );
    mockRunSecretRedactionRegistry.redactorForRun.mockImplementation(async () =>
      barrier.arrive(makeMaskingRedactor("secret-token-value")),
    );

    const res = await request(createApp(boardActor)).get(`/api/heartbeat-runs/${runId}/events`);

    expect(res.status).toBe(200);
    expect(barrier.maxInFlight).toBe(3);
    expect(mockRunSecretRedactionRegistry.redactorForRun).toHaveBeenCalledWith(companyId, runId);
    expect(mockRunSecretRedactionRegistry.redactForRun).not.toHaveBeenCalled();
    expect(res.body).toEqual([{ id: "evt-1", seq: 1, payload: { text: "[REDACTED]" } }]);
  });

  it("GET /heartbeat-runs/:runId/events?view=plugin-panels overlaps panel reads, redaction options, and redactorForRun", async () => {
    const barrier = createBarrier(3);
    mockReadTaskPanelActivations.mockImplementation(async () =>
      barrier.arrive([{ id: "panel-1", payload: { text: "secret-token-value" } }]),
    );
    mockInstanceSettingsService.getGeneral.mockImplementation(async () =>
      barrier.arrive({ censorUsernameInLogs: false }),
    );
    mockRunSecretRedactionRegistry.redactorForRun.mockImplementation(async () =>
      barrier.arrive(makeMaskingRedactor("secret-token-value")),
    );

    const res = await request(createApp(boardActor)).get(`/api/heartbeat-runs/${runId}/events?view=plugin-panels`);

    expect(res.status).toBe(200);
    expect(barrier.maxInFlight).toBe(3);
    expect(mockRunSecretRedactionRegistry.redactorForRun).toHaveBeenCalledWith(companyId, runId);
    expect(mockRunSecretRedactionRegistry.redactForRun).not.toHaveBeenCalled();
    expect(res.body).toEqual([{ id: "panel-1", payload: { text: "[REDACTED]" } }]);
  });

  it("GET /heartbeat-runs/:runId/events never reads events or prepares redactor when unauthorized", async () => {
    mockCanActorReadHeartbeatRun.mockResolvedValue(false);

    const res = await request(createApp(boardActor)).get(`/api/heartbeat-runs/${runId}/events`);

    expect(res.status).toBe(404);
    expect(mockHeartbeatService.listEvents).not.toHaveBeenCalled();
    expect(mockRunSecretRedactionRegistry.redactorForRun).not.toHaveBeenCalled();
  });

  it("GET /heartbeat-runs/:runId/log overlaps readLog and redactorForRun and applies redaction", async () => {
    const barrier = createBarrier(2);
    mockHeartbeatService.readLog.mockImplementation(async () =>
      barrier.arrive({ content: "secret-token-value", nextOffset: 18 }),
    );
    mockRunSecretRedactionRegistry.redactorForRun.mockImplementation(async () =>
      barrier.arrive(makeMaskingRedactor("secret-token-value")),
    );

    const res = await request(createApp(boardActor)).get(`/api/heartbeat-runs/${runId}/log`);

    expect(res.status).toBe(200);
    expect(barrier.maxInFlight).toBe(2);
    expect(mockRunSecretRedactionRegistry.redactorForRun).toHaveBeenCalledWith(companyId, runId);
    expect(mockRunSecretRedactionRegistry.redactForRun).not.toHaveBeenCalled();
    expect(res.body).toEqual({ content: "[REDACTED]", nextOffset: 18 });
  });

  it("GET /heartbeat-runs/:runId/log masks secrets registered mid-flight during active runs", async () => {
    const activeRun = { ...makeRun(), status: "running" };
    mockHeartbeatService.getRunLogAccess.mockResolvedValue(activeRun);
    const registeredSecrets = ["initial-secret"];
    mockRunSecretRedactionRegistry.redactorForRun.mockImplementation(async () => {
      const snapshot = [...registeredSecrets];
      return <T>(value: T) => snapshot.reduce((acc, s) => makeMaskingRedactor(s)(acc), value);
    });
    mockRunSecretRedactionRegistry.redactForRun.mockImplementation(async (_cid, _rid, value) =>
      registeredSecrets.reduce((acc, s) => makeMaskingRedactor(s)(acc), value),
    );
    mockHeartbeatService.readLog.mockImplementation(async () => {
      registeredSecrets.push("mid-flight-secret");
      return { content: "initial-secret and mid-flight-secret", nextOffset: 36 };
    });

    const res = await request(createApp(boardActor)).get(`/api/heartbeat-runs/${runId}/log`);

    expect(res.status).toBe(200);
    expect(mockRunSecretRedactionRegistry.redactorForRun).not.toHaveBeenCalled();
    expect(mockRunSecretRedactionRegistry.redactForRun).toHaveBeenCalledTimes(1);
    expect(res.body).toEqual({ content: "[REDACTED] and [REDACTED]", nextOffset: 36 });
  });

  it("GET /heartbeat-runs/:runId masks secrets registered mid-flight during active runs", async () => {
    const activeRun = { ...makeRun(), status: "running", stdoutExcerpt: "initial-secret mid-flight-secret" };
    mockHeartbeatService.getRun.mockResolvedValue(activeRun);
    const registeredSecrets = ["initial-secret"];
    mockRunSecretRedactionRegistry.redactForRun.mockImplementation(async (_cid, _rid, value) =>
      registeredSecrets.reduce((acc, s) => makeMaskingRedactor(s)(acc), value),
    );
    mockExecutionProjectionForRun.mockImplementation(async () => {
      registeredSecrets.push("mid-flight-secret");
      return { mode: "native" };
    });

    const res = await request(createApp(boardActor)).get(`/api/heartbeat-runs/${runId}`);

    expect(res.status).toBe(200);
    expect(mockRunSecretRedactionRegistry.redactorForRun).not.toHaveBeenCalled();
    expect(mockRunSecretRedactionRegistry.redactForRun).toHaveBeenCalledTimes(1);
    expect(res.body.stdoutExcerpt).toBe("[REDACTED] [REDACTED]");
  });

  it("GET /heartbeat-runs/:runId/events fails closed to post-read redaction when run status is active or absent", async () => {
    mockHeartbeatService.getRunReadAccess.mockResolvedValue({
      id: runId,
      companyId,
      scopeKind: "issue" as const,
      issueId,
    });
    const registeredSecrets = ["initial-secret"];
    mockRunSecretRedactionRegistry.redactForRun.mockImplementation(async (_cid, _rid, value) =>
      registeredSecrets.reduce((acc, s) => makeMaskingRedactor(s)(acc), value),
    );
    mockHeartbeatService.listEvents.mockImplementation(async () => {
      registeredSecrets.push("mid-flight-secret");
      return [{ id: "evt-1", seq: 1, payload: { text: "initial-secret mid-flight-secret" } }];
    });

    const res = await request(createApp(boardActor)).get(`/api/heartbeat-runs/${runId}/events`);

    expect(res.status).toBe(200);
    expect(mockRunSecretRedactionRegistry.redactorForRun).not.toHaveBeenCalled();
    expect(mockRunSecretRedactionRegistry.redactForRun).toHaveBeenCalledTimes(1);
    expect(res.body).toEqual([{ id: "evt-1", seq: 1, payload: { text: "[REDACTED] [REDACTED]" } }]);
  });

  it("GET /heartbeat-runs/:runId/workspace-operations short-circuits support-session Google filtering for non-support actors", async () => {
    const res = await request(createApp(boardActor)).get(`/api/heartbeat-runs/${runId}/workspace-operations`);

    expect(res.status).toBe(200);
    expect(mockWithoutGoogleOperationsForSupportSession).not.toHaveBeenCalled();
    expect(res.body).toEqual([{ id: "op-1", heartbeatRunId: runId, metadata: { detail: "ok" } }]);
  });

  it("GET /heartbeat-runs/:runId/workspace-operations applies support-session Google filtering for cloud support sessions", async () => {
    mockWithoutGoogleOperationsForSupportSession.mockResolvedValue([
      { id: "op-1", heartbeatRunId: runId },
    ]);

    const res = await request(createApp(supportActor)).get(`/api/heartbeat-runs/${runId}/workspace-operations`);

    expect(res.status).toBe(200);
    expect(mockWithoutGoogleOperationsForSupportSession).toHaveBeenCalledWith(
      expect.anything(),
      supportActor,
      companyId,
      [{ id: "op-1", heartbeatRunId: runId, metadata: { detail: "ok" } }],
    );
    expect(res.body).toEqual([{ id: "op-1", heartbeatRunId: runId }]);
  });

  it("GET /heartbeat-runs/:runId/workspace-operations fails closed before listing operations when unauthorized", async () => {
    mockCanActorReadHeartbeatRun.mockResolvedValue(false);

    const res = await request(createApp(supportActor)).get(`/api/heartbeat-runs/${runId}/workspace-operations`);

    expect(res.status).toBe(404);
    expect(mockWorkspaceOperationService.listForRun).not.toHaveBeenCalled();
    expect(mockWithoutGoogleOperationsForSupportSession).not.toHaveBeenCalled();
  });
});

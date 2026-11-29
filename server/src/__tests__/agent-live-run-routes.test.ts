import express from "express";
import request from "supertest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDurableRunLogStore } from "../services/run-log-store.js";

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  list: vi.fn(async (): Promise<unknown[]> => []),
  buildRunOutputSilence: vi.fn(),
  buildRunOutputSilences: vi.fn(),
  decorateActiveRunStatus: vi.fn(),
  getRunIssueSummary: vi.fn(),
  getActiveRunIssueSummaryForAgent: vi.fn(),
  getRunReadAccess: vi.fn(),
  getRunLogAccess: vi.fn(),
  getRunWorkspaceAccess: vi.fn(),
  readLog: vi.fn(),
  wakeup: vi.fn(),
  cancelRun: vi.fn(),
  getRun: vi.fn(),
  listEvents: vi.fn(),
  getRetryExhaustedReason: vi.fn(),
  reportAssignedWorkInvariant: vi.fn(),
}));

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  getByIdentifier: vi.fn(),
}));
const mockNativeReviewAssignment = vi.hoisted(() => vi.fn());
const mockRejectedModelRetryRefusal = vi.hoisted(() => vi.fn());

const mockExecutionProjection = vi.hoisted(() => ({
  executionProjectionForRun: vi.fn(async () => null),
  executionProjectionsForRuns: vi.fn(async () => new Map()),
}));

const mockInstanceSettingsService = vi.hoisted(() => ({
  get: vi.fn(),
  getExperimental: vi.fn(),
  getGeneral: vi.fn(),
  listCompanyIds: vi.fn(),
}));

const mockRunSecretRedactionRegistry = vi.hoisted(() => ({
  redactForRuns: vi.fn(async (_companyId: string, values: unknown[]) => values),
  redactForRun: vi.fn(
    async (_companyId: string, _runId: string, value: unknown) => value,
  ),
}));

const mockProviderTraceStore = vi.hoisted(() => ({
  inspect: vi.fn(),
  getByRun: vi.fn(),
  readExactEntries: vi.fn(),
  revealFrame: vi.fn(),
  download: vi.fn(),
  remove: vi.fn(),
  listMetadataForRuns: vi.fn(),
}));
const mockWorkspaceDiffReprojection = vi.hoisted(() => ({
  project: vi.fn(),
  persist: vi.fn(),
}));
const mockLogActivity = vi.hoisted(() => vi.fn());
const mockQueueRuntimeRequestResolution = vi.hoisted(() => vi.fn());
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

const routeAgentId = "11111111-1111-4111-8111-111111111111";
const failedChatRunId = "22222222-2222-4222-8222-222222222222";
const failedChatIssueId = "33333333-3333-4333-8333-333333333333";
const retryActionId = "44444444-4444-4444-8444-444444444444";
const mockChatRunRetries = vi.hoisted(() => ({
  prepareFailedChatRunRetry: vi.fn(),
  processFailedChatRunRetry: vi.fn(),
}));

function registerModuleMocks() {
  vi.doMock("../services/native-runtime/model-rejected-retry.js", async () => ({
    ...(await vi.importActual<typeof import("../services/native-runtime/model-rejected-retry.js")>("../services/native-runtime/model-rejected-retry.js")),
    rejectedModelRetryRefusal: mockRejectedModelRetryRefusal,
  }));
  vi.doMock("../services/native-runtime/native-review-participant.js", async () => ({
    ...(await vi.importActual<typeof import("../services/native-runtime/native-review-participant.js")>("../services/native-runtime/native-review-participant.js")),
    getNativeReviewAssignment: mockNativeReviewAssignment,
  }));
  vi.doMock("../services/execution-projection.js", () => mockExecutionProjection);
  vi.doMock("../routes/authz.js", async () =>
    vi.importActual("../routes/authz.js"),
  );

  vi.doMock("../services/agents.js", () => ({
    agentService: () => mockAgentService,
  }));

  vi.doMock("../services/heartbeat.js", () => ({
    heartbeatService: () => mockHeartbeatService,
  }));

  vi.doMock("../services/instance-settings.js", () => ({
    instanceSettingsService: () => mockInstanceSettingsService,
  }));

  vi.doMock("../services/issues.js", () => ({
    issueService: () => mockIssueService,
  }));

  vi.doMock("../services/run-secret-redaction.js", () => ({
    createRunSecretRedactionRegistry: () => mockRunSecretRedactionRegistry,
  }));

  vi.doMock("../services/provider-trace-store.js", () => ({
    providerTraceStore: () => mockProviderTraceStore,
  }));

  vi.doMock("../services/provider-trace-workspace-diff-reprojection.js", () => ({
    projectCodexWorkspaceDiffsFromTrace: mockWorkspaceDiffReprojection.project,
    persistReprojectedWorkspaceDiffs: mockWorkspaceDiffReprojection.persist,
  }));

  vi.doMock("../realtime/runner-prp-ws.js", async () => {
    const actual = await vi.importActual<typeof import("../realtime/runner-prp-ws.js")>(
      "../realtime/runner-prp-ws.js",
    );
    return {
      ...actual,
      queueRunnerPrpRuntimeRequestResolution: mockQueueRuntimeRequestResolution,
    };
  });

  vi.doMock("../services/index.js", () => ({
    agentService: () => mockAgentService,
    agentInstructionsService: () => ({}),
    accessService: () => mockAccessService,
    approvalService: () => ({}),
    builtInAgentService: () => ({ ensureCompanyDefaultAgentGrants: vi.fn() }),
    companySkillService: () => ({ listRuntimeSkillEntries: vi.fn() }),
    budgetService: () => ({}),
    heartbeatService: () => mockHeartbeatService,
    issueApprovalService: () => ({}),
    issueService: () => mockIssueService,
    logActivity: mockLogActivity,
    secretService: () => ({}),
    syncInstructionsBundleConfigFromFilePath: vi.fn((_agent, config) => config),
    workspaceOperationService: () => mockWorkspaceOperationService,
  }));

  vi.doMock("../adapters/index.js", () => ({
    findServerAdapter: vi.fn(),
    listAdapterModels: vi.fn(),
    detectAdapterModel: vi.fn(),
    findActiveServerAdapter: vi.fn(),
    requireServerAdapter: vi.fn(),
  }));
}

let agentRoutes: typeof import("../routes/agents.js")["agentRoutes"];
let errorHandler: typeof import("../middleware/index.js")["errorHandler"];

async function createApp(
  db: Record<string, unknown> = {},
  actor: Record<string, unknown> = {
    type: "board",
    userId: "local-board",
    companyIds: ["company-1"],
    source: "local_implicit",
    isInstanceAdmin: false,
  },
  options: { chatRunRetries?: typeof mockChatRunRetries } = {},
) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", agentRoutes(db as any, options));
  app.use(errorHandler);
  return app;
}

function createLiveRunsDbStub(rows: Array<Record<string, unknown>>) {
  const limit = vi.fn(async (value: number) => rows.slice(0, value));
  const orderedQuery = {
    limit,
    then: (resolve: (value: Array<Record<string, unknown>>) => unknown) =>
      Promise.resolve(rows).then(resolve),
  };
  const query = {
    from: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnValue(orderedQuery),
  };

  return {
    db: {
      select: vi.fn().mockReturnValue(query),
    },
    limit,
  };
}

function createRuntimeRequestDbStub(row: Record<string, unknown>) {
  const query = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn(async () => [row]),
  };
  return { select: vi.fn(() => query) };
}

function createFailedChatRetryDb(chatBound = true) {
  const predicates: ReturnType<PgDialect["sqlToQuery"]>[] = [];
  const order: string[] = [];
  const query = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn((condition: SQL) => {
      predicates.push(new PgDialect().sqlToQuery(condition));
      return query;
    }),
    limit: vi.fn(async () => (chatBound ? [{ id: "chat-conversation" }] : [])),
  };
  const tx = { transactionMarker: "exact-retry-transaction" };
  const db = {
    select: vi.fn(() => query),
    transaction: vi.fn(
      async (callback: (value: typeof tx) => Promise<unknown>) => {
        order.push("begin");
        try {
          const result = await callback(tx);
          order.push("commit");
          return result;
        } catch (error) {
          order.push("rollback");
          throw error;
        }
      },
    ),
  };
  return { db, tx, order, predicates };
}

async function requestApp(
  app: express.Express,
  buildRequest: (baseUrl: string) => request.Test,
) {
  const { createServer } =
    await vi.importActual<typeof import("node:http")>("node:http");
  const server = createServer(app);
  try {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected HTTP server to listen on a TCP port");
    }
    return await buildRequest(`http://127.0.0.1:${address.port}`);
  } finally {
    if (server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
  }
}

describe("agent live run routes", () => {
  it.each([
    ["", 200], ["?limit=10&agentId=agent-1&summary=true", 10],
    ["?limit=99999", 1000], ["?limit=invalid", 200], ["?limit=-10", 1],
  ])("bounds company history reads for %s", async (query, limit) => {
    const app = await createApp({});
    const response = await requestApp(app, baseUrl => request(baseUrl).get(`/api/companies/company-1/heartbeat-runs${query}`));
    expect(response.status).toBe(200);
    expect(mockHeartbeatService.list).toHaveBeenCalledWith("company-1", query.includes("agentId") ? "agent-1" : undefined,
      limit, { summary: query.includes("summary=true") });
    expect(mockRunSecretRedactionRegistry.redactForRuns).toHaveBeenCalled();
  });
  beforeEach(async () => {
    vi.resetModules();
    vi.doUnmock("../services/agents.js");
    vi.doUnmock("../services/heartbeat.js");
    vi.doUnmock("../services/index.js");
    vi.doUnmock("../services/instance-settings.js");
    vi.doUnmock("../services/issues.js");
    vi.doUnmock("../adapters/index.js");
    vi.doUnmock("../routes/agents.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    registerModuleMocks();
    vi.clearAllMocks();
    mockChatRunRetries.prepareFailedChatRunRetry.mockReset();
    mockChatRunRetries.processFailedChatRunRetry.mockReset();
    mockNativeReviewAssignment.mockReset().mockResolvedValue(null);
    mockRejectedModelRetryRefusal.mockReset().mockResolvedValue(null);
    mockAccessService.canUser.mockResolvedValue(true);
    mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
      allowed: true,
      action: input.action,
      reason: "allow_explicit_grant",
      explanation: "Allowed by test grant.",
    }));
    mockAccessService.hasPermission.mockResolvedValue(true);
    mockIssueService.getByIdentifier.mockResolvedValue({
      id: "issue-1",
      companyId: "company-1",
      executionRunId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      assigneeAgentId: "agent-1",
      status: "in_progress",
    });
    mockIssueService.getById.mockResolvedValue(null);
    mockAgentService.getById.mockResolvedValue({
      id: "agent-1",
      companyId: "company-1",
      name: "Builder",
      adapterType: "codex_local",
    });
    mockInstanceSettingsService.get.mockResolvedValue({
      id: "instance-settings-1",
      general: {
        censorUsernameInLogs: false,
        feedbackDataSharingPreference: "prompt",
      },
    });
    mockInstanceSettingsService.getExperimental.mockResolvedValue({});
    mockInstanceSettingsService.getGeneral.mockResolvedValue({
      censorUsernameInLogs: false,
      feedbackDataSharingPreference: "prompt",
    });
    mockInstanceSettingsService.listCompanyIds.mockResolvedValue(["company-1"]);
    mockHeartbeatService.buildRunOutputSilence.mockResolvedValue(null);
    mockHeartbeatService.getRetryExhaustedReason.mockResolvedValue(null);
    mockHeartbeatService.list.mockResolvedValue([]);
    mockHeartbeatService.buildRunOutputSilences.mockImplementation(async (runs: unknown[]) => runs.map(() => null));
    mockHeartbeatService.decorateActiveRunStatus.mockImplementation((run) => ({
      ...run,
      currentStatusMessage: null,
      currentStatusUpdatedAt: null,
    }));
    mockHeartbeatService.getRunIssueSummary.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      status: "running",
      invocationSource: "on_demand",
      triggerDetail: "manual",
      contextCommentId: "comment-1",
      contextWakeCommentId: "comment-1",
      startedAt: new Date("2026-04-10T09:30:00.000Z"),
      finishedAt: null,
      createdAt: new Date("2026-04-10T09:29:59.000Z"),
      agentId: "agent-1",
      issueId: "issue-1",
    });
    mockHeartbeatService.getActiveRunIssueSummaryForAgent.mockResolvedValue(
      null,
    );
    mockHeartbeatService.buildRunOutputSilence.mockResolvedValue(null);
    mockHeartbeatService.getRunReadAccess.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      scopeKind: "company",
      issueId: null,
    });
    mockHeartbeatService.getRunLogAccess.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      scopeKind: "company",
      issueId: null,
      logStore: "local_file",
      logRef: "logs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.ndjson",
    });
    mockHeartbeatService.getRunWorkspaceAccess.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", companyId: "company-1", scopeKind: "company", issueId: null,
      executionWorkspaceId: null,
    });
    mockHeartbeatService.readLog.mockResolvedValue({
      runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      store: "local_file",
      logRef: "logs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.ndjson",
      content: "chunk",
      nextOffset: 5,
    });
    mockHeartbeatService.wakeup.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      agentId: "agent-1",
      status: "queued",
      invocationSource: "on_demand",
      triggerDetail: "manual",
    });
    mockHeartbeatService.getRun.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      agentId: "agent-1",
      status: "succeeded",
    });
    mockHeartbeatService.listEvents.mockResolvedValue([]);
    mockWorkspaceOperationService.getById.mockResolvedValue({
      id: "operation-1",
      companyId: "company-1",
      runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
    mockQueueRuntimeRequestResolution.mockReturnValue({
      commandId: "command-resolution-1",
    });
    mockProviderTraceStore.inspect.mockResolvedValue({
      trace: null,
      entries: [],
    });
    mockProviderTraceStore.getByRun.mockResolvedValue(null);
    mockProviderTraceStore.readExactEntries.mockResolvedValue([]);
    mockWorkspaceDiffReprojection.project.mockReturnValue({ turns: [], skipReasons: [] });
    mockWorkspaceDiffReprojection.persist.mockResolvedValue({
      created: 0,
      skipped: 0,
      skipReasons: [],
    });

    // Module loading is fixture setup; each behavioral case keeps its own timeout.
    // Vitest tracks factory-mock resolution in one shared call stack. Importing
    // these graphs concurrently can drop the services/index factory mock and
    // accidentally run real DB-backed activity logging against this test stub.
    ({ agentRoutes } = await vi.importActual<
      typeof import("../routes/agents.js")
    >("../routes/agents.js"));
    ({ errorHandler } = await vi.importActual<
      typeof import("../middleware/index.js")
    >("../middleware/index.js"));
  });

  describe("heartbeat run ID validation", () => {
    const routes = [
      ["get", ""],
      ["post", "/cancel"],
      ["post", "/runtime-requests/approval-1/resolve"],
      ["post", "/watchdog-decisions"],
      ["get", "/provider-trace"],
      ["post", "/provider-trace/reproject-workspace-diffs"],
      ["post", "/provider-trace/frames/1/reveal"],
      ["get", "/provider-trace/download"],
      ["delete", "/provider-trace"],
      ["get", "/events"],
      ["get", "/log"],
      ["get", "/workspace-operations"],
    ] as const;

    it.each(["undefined", "null", "not-a-uuid", " aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa "])(
      "rejects malformed run ID %j before any run lookup",
      async (runId) => {
        const app = await createApp();
        for (const [method, suffix] of routes) {
          const response = await requestApp(app, (url) =>
            request(url)[method](`/api/heartbeat-runs/${encodeURIComponent(runId)}${suffix}`).send({}),
          );
          expect(response.status, `${method} ${suffix}: ${JSON.stringify(response.body)}`).toBe(400);
          expect(response.body).toEqual({ error: "Invalid heartbeat run ID" });
        }
        expect(mockHeartbeatService.getRun).not.toHaveBeenCalled();
        expect(mockHeartbeatService.getRunReadAccess).not.toHaveBeenCalled();
        expect(mockHeartbeatService.getRunLogAccess).not.toHaveBeenCalled();
        expect(mockHeartbeatService.readLog).not.toHaveBeenCalled();
        expect(mockProviderTraceStore.inspect).not.toHaveBeenCalled();
        expect(mockLogActivity).not.toHaveBeenCalled();
      },
    );

    it("accepts uppercase UUIDs without changing the lookup value", async () => {
      const runId = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
      const response = await requestApp(await createApp(), (url) =>
        request(url).get(`/api/heartbeat-runs/${runId}/log`),
      );
      expect(response.status).toBe(200);
      expect(mockHeartbeatService.getRunLogAccess).toHaveBeenCalledWith(runId);
    });

    it.each(["get", "log", "events"])("keeps missing and cross-company %s lookups indistinguishable", async (kind) => {
      const lookup = kind === "events"
        ? mockHeartbeatService.getRunReadAccess
        : kind === "log" ? mockHeartbeatService.getRunLogAccess : mockHeartbeatService.getRun;
      const suffix = kind === "get" ? "" : `/${kind}`;
      const app = await createApp({}, {
        type: "board", userId: "test-user", source: "session", companyIds: ["company-1"],
      });
      for (const result of [null, { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", companyId: "company-2" }]) {
        lookup.mockResolvedValueOnce(result);
        const response = await requestApp(app, (url) =>
          request(url).get(`/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa${suffix}`),
        );
        expect(response.status).toBe(404);
        expect(response.body).toEqual({ error: "Heartbeat run not found" });
      }
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(mockHeartbeatService.readLog).not.toHaveBeenCalled();
    });

    it("keeps board and instance-admin checks ahead of malformed-ID validation", async () => {
      const app = await createApp({}, { type: "agent", companyId: "company-1", agentId: routeAgentId });
      for (const [method, suffix] of routes.filter(([, suffix]) =>
        suffix === "/cancel" || suffix === "/runtime-requests/approval-1/resolve" || suffix.startsWith("/provider-trace"),
      )) {
        const response = await requestApp(app, (url) =>
          request(url)[method](`/api/heartbeat-runs/undefined${suffix}`).send({}),
        );
        expect(response.status, `${method} ${suffix}`).toBe(403);
      }
      expect(mockHeartbeatService.getRun).not.toHaveBeenCalled();
    });
  });

  it("returns a compact active run payload for issue polling", async () => {
    const res = await requestApp(await createApp(), (baseUrl) =>
      request(baseUrl).get("/api/issues/pc1a2-1295/active-run"),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockIssueService.getByIdentifier).toHaveBeenCalledWith("PC1A2-1295");
    expect(mockHeartbeatService.getRunIssueSummary).toHaveBeenCalledWith(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );
    expect(res.body).toMatchObject({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      status: "running",
      invocationSource: "on_demand",
      triggerDetail: "manual",
      contextCommentId: "comment-1",
      contextWakeCommentId: "comment-1",
      startedAt: "2026-04-10T09:30:00.000Z",
      finishedAt: null,
      createdAt: "2026-04-10T09:29:59.000Z",
      agentId: "agent-1",
      issueId: "issue-1",
      agentName: "Builder",
      adapterType: "codex_local",
      outputSilence: null,
      currentStatusMessage: null,
      currentStatusUpdatedAt: null,
    });
    expect(res.body).not.toHaveProperty("resultJson");
    expect(res.body).not.toHaveProperty("contextSnapshot");
    expect(res.body).not.toHaveProperty("logRef");
  });

  it("ignores a stale execution run from another issue and falls back to the assignee's matching run", async () => {
    mockHeartbeatService.getRunIssueSummary.mockResolvedValue({
      id: "run-foreign",
      status: "running",
      invocationSource: "assignment",
      triggerDetail: "callback",
      startedAt: new Date("2026-04-10T10:00:00.000Z"),
      finishedAt: null,
      createdAt: new Date("2026-04-10T09:59:00.000Z"),
      agentId: "agent-1",
      issueId: "issue-2",
    });
    mockHeartbeatService.getActiveRunIssueSummaryForAgent.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      status: "running",
      invocationSource: "on_demand",
      triggerDetail: "manual",
      startedAt: new Date("2026-04-10T09:30:00.000Z"),
      finishedAt: null,
      createdAt: new Date("2026-04-10T09:29:59.000Z"),
      agentId: "agent-1",
      issueId: "issue-1",
    });

    const res = await requestApp(await createApp(), (baseUrl) =>
      request(baseUrl).get("/api/issues/PC1A2-1295/active-run"),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockHeartbeatService.getRunIssueSummary).toHaveBeenCalledWith(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );
    expect(
      mockHeartbeatService.getActiveRunIssueSummaryForAgent,
    ).toHaveBeenCalledWith("agent-1");
    expect(res.body).toMatchObject({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      issueId: "issue-1",
      agentId: "agent-1",
      agentName: "Builder",
      adapterType: "codex_local",
    });
  });

  it("includes ephemeral current status fields on active run polling", async () => {
    mockHeartbeatService.decorateActiveRunStatus.mockImplementation((run) => ({
      ...run,
      currentStatusMessage: "Syncing workspace to environment",
      currentStatusUpdatedAt: new Date("2026-04-10T09:30:05.000Z"),
      currentToolName: "bash",
      lastAssistantSnippet: "Inspecting files",
      lastEventAt: new Date("2026-04-10T09:30:06.000Z"),
    }));

    const res = await requestApp(await createApp(), (baseUrl) =>
      request(baseUrl).get("/api/issues/PC1A2-1295/active-run"),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockHeartbeatService.decorateActiveRunStatus).toHaveBeenCalledWith(
      expect.objectContaining({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", issueId: "issue-1" }),
      { companyId: "company-1", issueId: "issue-1" },
    );
    expect(mockExecutionProjection.executionProjectionForRun).toHaveBeenCalledWith(
      expect.anything(), "company-1", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );
    expect(res.body).toMatchObject({
      execution: null,
      currentStatusMessage: "Syncing workspace to environment",
      currentStatusUpdatedAt: "2026-04-10T09:30:05.000Z",
      currentToolName: "bash",
      lastAssistantSnippet: "Inspecting files",
      lastEventAt: "2026-04-10T09:30:06.000Z",
    });
  });

  it.each([false, true])("uses narrow run log metadata lookups (aligned tail: %s)", async (aligned) => {
    const res = await requestApp(await createApp(), (baseUrl) =>
      request(baseUrl).get(
        `/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/log?offset=12&limitBytes=64${aligned ? "&alignStartToRecord=true" : ""}`,
      ),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockHeartbeatService.getRunLogAccess).toHaveBeenCalledWith("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(mockHeartbeatService.readLog).toHaveBeenCalledWith(
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        companyId: "company-1",
      scopeKind: "company",
      issueId: null,
        logStore: "local_file",
        logRef: "logs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.ndjson",
      },
      {
        offset: 12,
        limitBytes: 64,
        signal: expect.any(AbortSignal),
        ...(aligned ? { alignStartToRecord: true } : {}),
      },
    );
    expect(res.body).toEqual({
      runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      store: "local_file",
      logRef: "logs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.ndjson",
      content: "chunk",
      nextOffset: 5,
    });
  });

  it.each(["board", "agent"])("does not return a historical DB URL to a %s reader", async (actorType) => {
    const basePath = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-redacted-api-log-"));
    try {
      const store = createDurableRunLogStore({ basePath });
      const handle = await store.begin({ companyId: "company-1", agentId: routeAgentId, runId: "run-1" });
      await store.append(handle, {
        stream: "stdout",
        chunk: "ps --dbname=postgresql://etl_user:p%40ssword@db.example.test/app?sslpassword=synthetic-query-secret complete",
        ts: "test-time",
      });
      await store.append(handle, {
        stream: "stdout",
        chunk: "postgres://worker:p%40ss\n[paperclip truncated run log chunk: omitted 100 chars]\nword@db.example.test/app diagnostic tail",
        ts: "test-time",
      });
      await store.append(handle, {
        stream: "stdout",
        chunk: "postgres://worker:paࠠss@db.example.test/app?token=syntheticࠠquery complete",
        ts: "test-time",
      });
      mockHeartbeatService.readLog.mockImplementation(async (_run, options) => ({
        runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        store: handle.store,
        logRef: handle.logRef,
        ...await store.read(handle, { ...options, redactPostgresCredentials: true }),
      }));
      const actor = actorType === "board"
        ? { type: "board", userId: "test-user", companyIds: ["company-1"], source: "session" }
        : { type: "agent", agentId: routeAgentId, companyId: "company-1", source: "agent_key" };
      const app = await createApp({}, actor);
      const full = await requestApp(app, (url) => request(url).get(
        "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/log?offset=0&limitBytes=1024",
      ));
      expect(full.status).toBe(200);
      expect(full.body.content).toMatch(/postgresql:\/\/\*+@db\.example\.test\/app/);
      expect(full.body.content).toMatch(/postgres:\/\/\*+@db\.example\.test\/app\?\*+ complete/);
      expect(full.body.content).toContain("complete");
      expect(full.body.content).not.toContain("etl_user");
      expect(full.body.content).not.toContain("p%40ssword");
      expect(full.body.content).not.toContain("synthetic-query-secret");
      expect(full.body.content).not.toContain("worker");
      expect(full.body.content).not.toContain("p%40ss");
      expect(full.body.content).toContain("diagnostic tail");
      expect(full.body.content).not.toContain("word@db.example.test");
      expect(full.body.content).not.toContain("paࠠss");
      expect(full.body.content).not.toContain("syntheticࠠquery");

      const raw = await store.read(handle);
      const passwordOffset = raw.content.indexOf("p%40ssword");
      expect(passwordOffset).toBeGreaterThan(0);
      const page = await requestApp(app, (url) => request(url).get(
        `/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/log?offset=${passwordOffset + 2}&limitBytes=5`,
      ));
      expect(page.status).toBe(200);
      expect(page.body.content).toBe("*****");
      expect(page.body.nextOffset).toBe(passwordOffset + 7);
      const queryOffset = raw.content.indexOf("synthetic-query-secret");
      expect(queryOffset).toBeGreaterThan(0);
      const queryPage = await requestApp(app, (url) => request(url).get(
        `/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/log?offset=${queryOffset + 2}&limitBytes=5`,
      ));
      expect(queryPage.status).toBe(200);
      expect(queryPage.body.content).toBe("*****");
      expect(queryPage.body.nextOffset).toBe(queryOffset + 7);
    } finally {
      await fs.rm(basePath, { recursive: true, force: true });
    }
  }, 45_000);

  it("masks historical PostgreSQL credentials in a terminal run cancel response", async () => {
    const run = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      agentId: routeAgentId,
      scopeKind: "company",
      issueId: null,
      status: "succeeded",
      stdoutExcerpt: "ps postgres://worker:synthetic-password@db.example.test/app done",
      stderrExcerpt: "postgresql://etl:p%40ss@db.example.test/app failed",
      resultJson: { summary: "postgres://worker:synthetic@db.example.test/app?sslpassword=synthetic-query-secret" },
    };
    mockHeartbeatService.getRun.mockResolvedValue(run);
    // A terminal run returns its existing row without changing its result.
    mockHeartbeatService.cancelRun.mockResolvedValue(run);

    const response = await requestApp(await createApp(), (url) => request(url).post(
      "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/cancel",
    ).send({}));
    expect(response.status).toBe(200);
    expect(mockHeartbeatService.cancelRun).toHaveBeenCalledTimes(1);
    expect(response.body).toMatchObject({
      status: "succeeded",
      stdoutExcerpt: "ps postgres://***REDACTED***@db.example.test/app done",
      stderrExcerpt: "postgresql://***REDACTED***@db.example.test/app failed",
      resultJson: { summary: "postgres://***REDACTED***@db.example.test/app?***REDACTED***" },
    });
    expect(JSON.stringify(response.body)).not.toMatch(/synthetic-password|p%40ss|synthetic-query-secret|worker|etl:/);
  }, 45_000);

  it.each(["board", "agent"])("masks truncated historical run excerpts for a %s reader", async (actorType) => {
    const password = "q".repeat(33_000);
    const output = `postgres://worker:${password}@db.example.test/app finished`;
    const excerpt = Buffer.from(output).subarray(-32 * 1024).toString("utf8");
    mockHeartbeatService.getRun.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      agentId: routeAgentId,
      scopeKind: "company",
      issueId: null,
      status: "succeeded",
      stdoutExcerpt: excerpt,
    });
    const actor = actorType === "board"
      ? { type: "board", userId: "test-user", companyIds: ["company-1"], source: "session" }
      : { type: "agent", agentId: routeAgentId, companyId: "company-1", source: "agent_key" };
    const identityQuery = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn(async () => []),
    };
    const res = await requestApp(await createApp({ select: vi.fn(() => identityQuery) }, actor), (url) => request(url).get(
      "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    ));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.stdoutExcerpt).toBe("***REDACTED*** finished");
    expect(res.body.stdoutExcerpt).not.toContain(password.slice(0, 32));

    const querySecret = "q".repeat(33_000);
    const queryOutput = `postgres://worker:synthetic@db.example.test/app?token=${querySecret}@synthetic-tail finished`;
    const queryExcerpt = Buffer.from(queryOutput).subarray(-32 * 1024).toString("utf8");
    mockHeartbeatService.getRun.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      agentId: routeAgentId,
      scopeKind: "company",
      issueId: null,
      status: "succeeded",
      stdoutExcerpt: queryExcerpt,
    });
    const queryRes = await requestApp(await createApp({ select: vi.fn(() => identityQuery) }, actor), (url) => request(url).get(
      "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    ));
    expect(queryRes.status, JSON.stringify(queryRes.body)).toBe(200);
    expect(queryRes.body.stdoutExcerpt).toBe("***REDACTED*** finished");
    expect(queryRes.body.stdoutExcerpt).not.toContain("synthetic-tail");
  }, 45_000);

  it("masks a shortened run-list URL before registered-secret replacement changes its length", async () => {
    const registered = "postgres://worker:synthetic-password@db.example.test/app?sslpassword=synthetic-query-secret";
    const partialUrl = "postgres://worker:fragment";
    const summary = `${registered}${"x".repeat(500 - registered.length - partialUrl.length)}${partialUrl}`;
    mockHeartbeatService.list.mockResolvedValueOnce([{
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      agentId: routeAgentId,
      scopeKind: "company",
      issueId: null,
      status: "succeeded",
      resultJson: { summary },
    }]);
    mockRunSecretRedactionRegistry.redactForRuns.mockImplementationOnce(async (_companyId, rows) =>
      rows.map((entry) => {
        const row = entry as { resultJson: { summary: string } };
        return { ...row, resultJson: { summary: row.resultJson.summary.replace(registered, "***REDACTED***") } };
      }),
    );

    const res = await requestApp(await createApp(), (url) => request(url).get(
      "/api/companies/company-1/heartbeat-runs?summary=true",
    ));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body[0].resultJson.summary).toContain("postgres://***REDACTED***");
    expect(res.body[0].resultJson.summary).not.toContain("worker");
    expect(res.body[0].resultJson.summary).not.toContain("fragment");
    expect(res.body[0].resultJson.summary).not.toContain("synthetic-query-secret");
    expect(res.body[0].resultJson.summary).toMatch(/^\*\*\*REDACTED\*\*\*/);
  }, 45_000);

  it("replaces a registered full URL in live-run metadata before masking other URLs", async () => {
    const registered = "postgres://worker:synthetic-password@db.example.test/app?sslpassword=synthetic-query-secret";
    const rows = [{
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      agentId: routeAgentId,
      scopeKind: "company",
      issueId: null,
      status: "running",
      stdoutExcerpt: registered,
      stderrExcerpt: "postgres://other:synthetic@db.example.test/app",
    }];
    const { db } = createLiveRunsDbStub(rows);
    mockRunSecretRedactionRegistry.redactForRuns.mockImplementationOnce(async (_companyId, values) =>
      values.map((entry) => {
        const value = entry as { stdoutExcerpt: string };
        return { ...value, stdoutExcerpt: value.stdoutExcerpt.replace(registered, "***REDACTED***") };
      }),
    );

    const res = await requestApp(await createApp(db), (url) => request(url).get(
      "/api/companies/company-1/live-runs?minCount=0",
    ));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body[0].stdoutExcerpt).toBe("***REDACTED***");
    expect(res.body[0].stderrExcerpt).toBe("postgres://***REDACTED***@db.example.test/app");
  }, 45_000);

  it("replaces a registered full URL in run detail before masking other URLs", async () => {
    const registered = "postgres://worker:synthetic-password@db.example.test/app?sslpassword=synthetic-query-secret";
    mockHeartbeatService.getRun.mockResolvedValueOnce({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      agentId: routeAgentId,
      scopeKind: "company",
      issueId: null,
      status: "succeeded",
      stdoutExcerpt: registered,
      stderrExcerpt: "postgres://other:synthetic@db.example.test/app",
    });
    mockRunSecretRedactionRegistry.redactForRun.mockImplementationOnce(async (_companyId, _runId, value) => {
      const run = value as { stdoutExcerpt: string };
      return { ...run, stdoutExcerpt: run.stdoutExcerpt.replace(registered, "***REDACTED***") };
    });
    const identityQuery = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn(async () => []),
    };

    const res = await requestApp(await createApp({ select: vi.fn(() => identityQuery) }), (url) => request(url).get(
      "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    ));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.stdoutExcerpt).toBe("***REDACTED***");
    expect(res.body.stderrExcerpt).toBe("postgres://***REDACTED***@db.example.test/app");
  }, 45_000);

  it("masks a capped excerpt before registered-secret replacement changes its byte length", async () => {
    const registered = "r".repeat(300);
    const password = "q".repeat(33_000);
    const output = `postgres://worker:${password}@db.example.test/app ${registered}`;
    const excerpt = Buffer.from(output).subarray(-32 * 1024).toString("utf8");
    expect(excerpt.startsWith("q")).toBe(true);
    mockHeartbeatService.getRun.mockResolvedValueOnce({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      agentId: routeAgentId,
      scopeKind: "company",
      issueId: null,
      status: "succeeded",
      stdoutExcerpt: excerpt,
    });
    mockRunSecretRedactionRegistry.redactForRun.mockImplementationOnce(async (_companyId, _runId, value) => {
      const run = value as { stdoutExcerpt: string };
      return { ...run, stdoutExcerpt: run.stdoutExcerpt.replace(registered, "***REDACTED***") };
    });
    const identityQuery = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn(async () => []),
    };

    const res = await requestApp(await createApp({ select: vi.fn(() => identityQuery) }), (url) => request(url).get(
      "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    ));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.stdoutExcerpt).toBe("***REDACTED*** ***REDACTED***");
    expect(res.body.stdoutExcerpt).not.toContain(password.slice(0, 32));
    expect(res.body.stdoutExcerpt).toContain("***REDACTED***");
  }, 45_000);

  it.each(["board", "agent"])("masks truncated historical event userinfo for a %s reader", async (actorType) => {
    const marker = "synthetic-event-credential";
    const historicalOutput = `started postgres://worker:${marker}${"q".repeat(16 * 1024)}\n[truncated 40 chars]`;
    mockHeartbeatService.getRun.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      agentId: routeAgentId,
      scopeKind: "company",
      issueId: null,
      status: "succeeded",
    });
    mockHeartbeatService.listEvents.mockResolvedValue([
      { seq: 1, eventType: "adapter", message: "historical postgres://worker:synthetic-partial", payload: { output: historicalOutput } },
      { seq: 2, eventType: "adapter", message: "complete event", payload: { output: "postgresql://worker:synthetic-full@db.example.test/app ready" } },
      { seq: 3, eventType: "adapter", message: "host only", payload: { output: "postgres://db.example.test/app" } },
    ]);
    const actor = actorType === "board"
      ? { type: "board", userId: "test-user", companyIds: ["company-1"], source: "session" }
      : { type: "agent", agentId: routeAgentId, companyId: "company-1", source: "agent_key" };
    const res = await requestApp(await createApp({}, actor), (url) => request(url).get(
      "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/events",
    ));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body[0].message).toBe("historical postgres://***REDACTED***");
    expect(res.body[0].payload.output).toContain("started postgres://***REDACTED***");
    expect(res.body[0].payload.output).not.toContain(marker);
    expect(res.body[0].payload.output).not.toContain("worker");
    expect(res.body[1].payload.output).toBe("postgresql://***REDACTED***@db.example.test/app ready");
    expect(res.body[2].payload.output).toBe("postgres://db.example.test/app");
  }, 45_000);

  it.each(["board", "agent"])("masks historical event payload keys for a %s reader", async (actorType) => {
    const urlKey = "postgres://worker:synthetic-password@db.example.test/app?sslpassword=synthetic-query-secret";
    mockHeartbeatService.getRun.mockResolvedValueOnce({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      agentId: routeAgentId,
      scopeKind: "company",
      issueId: null,
      status: "succeeded",
    });
    mockHeartbeatService.listEvents.mockResolvedValueOnce([
      { seq: 1, eventType: "adapter", payload: { normal: "ready", [urlKey]: "diagnostic" } },
    ]);
    const actor = actorType === "board"
      ? { type: "board", userId: "test-user", companyIds: ["company-1"], source: "session" }
      : { type: "agent", agentId: routeAgentId, companyId: "company-1", source: "agent_key" };
    const res = await requestApp(await createApp({}, actor), (url) => request(url).get(
      "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/events",
    ));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body[0].payload).toMatchObject({ normal: "ready" });
    expect(res.body[0].payload).toHaveProperty("postgres://***REDACTED***@db.example.test/app?***REDACTED***", "diagnostic");
    expect(JSON.stringify(res.body)).not.toMatch(/worker|synthetic-password|synthetic-query-secret/);
  }, 45_000);

  it("replaces a registered full URL before sanitizing historical events", async () => {
    const registered = "postgres://worker:synthetic-password@db.example.test/app?sslpassword=synthetic-query-secret";
    mockHeartbeatService.getRun.mockResolvedValueOnce({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      agentId: routeAgentId,
      scopeKind: "company",
      issueId: null,
      status: "succeeded",
    });
    mockHeartbeatService.listEvents.mockResolvedValueOnce([
      { seq: 1, eventType: "adapter", message: registered, payload: { output: registered, [registered]: "diagnostic" } },
    ]);
    mockRunSecretRedactionRegistry.redactForRun.mockImplementationOnce(async (_companyId, _runId, value) =>
      (value as Array<{ message: string; payload: Record<string, string> }>).map((event) => ({
        ...event,
        message: event.message.replace(registered, "***REDACTED***"),
        payload: Object.fromEntries(Object.entries(event.payload).map(([key, entry]) => [
          key.replace(registered, "***REDACTED***"),
          entry.replace(registered, "***REDACTED***"),
        ])),
      })),
    );

    const res = await requestApp(await createApp(), (url) => request(url).get(
      "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/events",
    ));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body[0].message).toBe("***REDACTED***");
    expect(res.body[0].payload.output).toBe("***REDACTED***");
    expect(res.body[0].payload["***REDACTED***"]).toBe("diagnostic");
  }, 45_000);
  it.each([
    ["was never written", async () => { throw Object.assign(Error("missing"), { name: "NoSuchKey" }); }, 404],
    ["cannot be read from storage", async () => { throw Error("storage offline"); }, 500],
  ] as const)("answers an object run log that %s", async (_case, getObject, status) => {
    const { createObjectRunLogStore } = await vi.importActual<typeof import("../services/object-run-log-store.js")>("../services/object-run-log-store.js");
    const store = createObjectRunLogStore({
      provider: {
        id: "s3",
        getObject,
        putObject: async () => { throw Error("unused"); },
        putObjectConditional: async () => { throw Error("unused"); },
        headObject: async () => ({ exists: false }),
        deleteObject: async () => undefined,
        listObjects: async () => ({ keys: [] }),
      },
      keyPrefix: "logs",
      assertWriterAuthority: async () => undefined,
    });
    const handle = { store: "s3_segments" as const, logRef: "company-1/agent-1/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
    mockHeartbeatService.getRunLogAccess.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", companyId: "company-1", scopeKind: "company", issueId: null,
      logStore: handle.store, logRef: handle.logRef,
    });
    mockHeartbeatService.readLog.mockImplementation(async () => store.read(handle));

    const res = await requestApp(await createApp(), (baseUrl) =>
      request(baseUrl).get("/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/log"),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(status);
    if (status === 404) expect(res.body).toEqual({ error: "Run log not found" });
  });

  it("does not read an object run log for another company", async () => {
    const res = await requestApp(await createApp({}, {
      type: "board", userId: "board-user", companyIds: ["company-2"], source: "session", isInstanceAdmin: false,
    }), (baseUrl) => request(baseUrl).get("/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/log"));

    expect(res.status).toBe(404);
    expect(mockHeartbeatService.readLog).not.toHaveBeenCalled();
  });

  it.each(["skill_test", "task_bridge"])(
    "denies %s keys from company-wide run and workspace logs",
    async (kind) => {
      mockAccessService.decide.mockImplementation(async (input: { action?: string }) => ({
        allowed: input.action !== "company_scope:read",
        action: input.action,
        reason: input.action === "company_scope:read" ? "deny_key_scope" : "allow_explicit_grant",
        explanation: input.action === "company_scope:read"
          ? "Restricted keys cannot read company-wide run telemetry."
          : "Allowed by test grant.",
      }));
      const actor = {
        type: "agent",
        agentId: routeAgentId,
        companyId: "company-1",
        source: "agent_key",
        keyScope: kind === "skill_test"
          ? { kind, issueId: "issue-1" }
          : { kind, parentIssueId: "issue-1" },
      };
      const app = await createApp({}, actor);
      const paths = [
        "/api/companies/company-1/heartbeat-runs",
        "/api/companies/company-1/live-runs",
        "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/events",
        "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/events?view=plugin-panels",
        "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/log",
        "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/workspace-operations",
        "/api/workspace-operations/operation-1/log",
      ];

      for (const path of paths) {
        const res = await requestApp(app, (baseUrl) => request(baseUrl).get(path));
        expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(403);
        expect(res.body.error).toContain("Run telemetry");
      }

      expect(mockHeartbeatService.readLog).not.toHaveBeenCalled();
      expect(mockWorkspaceOperationService.readLog).not.toHaveBeenCalled();
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
        action: "company_scope:read",
        resource: { type: "company", companyId: "company-1" },
      }));
    },
  );

  it("reads persisted plugin activation only after normal run-read authorization", async () => {
    const limit = vi.fn(async () => [{ payload: { namespace: "example.runtime", activityKey: "desktop.used" }, pluginKey: "example.live-view",
      manifest: { ui: { slots: [{ id: "screen", type: "detailTab", entityTypes: ["agent"], taskSidePanel: { availabilityPath: "/agents/:entityId/ready", activation: { namespace: "example.runtime", activityKey: "desktop.used" } } }] } } }]);
    const query = { from: vi.fn().mockReturnThis(), innerJoin: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(), limit };
    const db = { selectDistinct: vi.fn(() => query) };
    const response = await requestApp(await createApp(db), url => request(url).get(
      "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/events?view=plugin-panels"));
    expect(response.status).toBe(200);
    expect(response.body).toEqual([{ pluginKey: "example.live-view", slotId: "screen" }]);
    expect(limit).toHaveBeenCalledWith(128);
    expect(mockRunSecretRedactionRegistry.redactForRun).toHaveBeenCalledWith("company-1", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", [{ pluginKey: "example.live-view", slotId: "screen" }]);
    mockHeartbeatService.getRunReadAccess.mockResolvedValue(null);
    const denied = await requestApp(await createApp(db), url => request(url).get(
      "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/events?view=plugin-panels"));
    expect(denied.status).toBe(404); expect(limit).toHaveBeenCalledTimes(1);
  });

  it("lists workspace operations using narrow current run access", async () => {
    mockHeartbeatService.getRunWorkspaceAccess.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", companyId: "company-1", scopeKind: "company", issueId: null,
      executionWorkspaceId: " workspace-one ",
    });
    mockWorkspaceOperationService.listForRun.mockResolvedValue([]);
    const response = await requestApp(await createApp(), baseUrl => request(baseUrl)
      .get("/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/workspace-operations"));
    expect(response.status).toBe(200);
    expect(response.body).toEqual([]);
    expect(mockHeartbeatService.getRunWorkspaceAccess).toHaveBeenCalledWith("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(mockHeartbeatService.getRun).not.toHaveBeenCalled();
    expect(mockWorkspaceOperationService.listForRun).toHaveBeenCalledWith("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "workspace-one");
  });

  it("lets a board operator read the assigned-work invariant for their company only", async () => {
    mockHeartbeatService.reportAssignedWorkInvariant.mockResolvedValue({ checked: 3, violationCount: 1, violations: { no_pending_path: 1 } });
    const board = await request(await createApp()).get("/api/companies/company-1/assigned-work-invariant");
    expect(board.status).toBe(200);
    expect(board.body).toMatchObject({ checked: 3, violationCount: 1 });
    expect(mockHeartbeatService.reportAssignedWorkInvariant).toHaveBeenCalledWith("company-1", { readCondition: expect.anything() });

    mockHeartbeatService.reportAssignedWorkInvariant.mockClear();
    const member = { type: "board", userId: "member-1", companyIds: ["company-1"], source: "session", isInstanceAdmin: false };
    const otherCompany = await request(await createApp({}, member)).get("/api/companies/company-2/assigned-work-invariant");
    expect(otherCompany.status).toBe(403);
    const agent = await request(await createApp({}, { type: "agent", agentId: routeAgentId, companyId: "company-1" }))
      .get("/api/companies/company-1/assigned-work-invariant");
    expect(agent.status).toBe(403);
    expect(mockHeartbeatService.reportAssignedWorkInvariant).not.toHaveBeenCalled();
  });

  it("caps company live run polling by default", async () => {
    const rows = Array.from({ length: 75 }, (_, index) => ({
      id: `run-${index}`,
      companyId: "company-1",
      status: "running",
      invocationSource: "on_demand",
      triggerDetail: "manual",
      startedAt: new Date("2026-04-10T09:30:00.000Z"),
      finishedAt: null,
      createdAt: new Date(
        `2026-04-10T09:${String(index % 60).padStart(2, "0")}:00.000Z`,
      ),
      agentId: "agent-1",
      agentName: "Builder",
      adapterType: "codex_local",
      logBytes: 0,
      livenessState: "healthy",
      livenessReason: null,
      continuationAttempt: 0,
      lastUsefulActionAt: null,
      nextAction: null,
      lastOutputAt: null,
      lastOutputSeq: null,
      lastOutputStream: null,
      lastOutputBytes: 0,
      processStartedAt: null,
      scopeKind: "company",
      issueId: null,
    }));
    const { db, limit } = createLiveRunsDbStub(rows);

    const res = await requestApp(await createApp(db), (baseUrl) =>
      request(baseUrl).get("/api/companies/company-1/live-runs"),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(limit).toHaveBeenCalledWith(50);
    expect(res.body).toHaveLength(50);
    expect(mockRunSecretRedactionRegistry.redactForRuns).toHaveBeenCalledTimes(1);
    expect(mockRunSecretRedactionRegistry.redactForRun).not.toHaveBeenCalled();
    expect(mockHeartbeatService.buildRunOutputSilence).not.toHaveBeenCalled();
    expect(mockHeartbeatService.buildRunOutputSilences).toHaveBeenCalledTimes(1);
    expect(mockHeartbeatService.buildRunOutputSilences.mock.calls[0]![0]).toHaveLength(50);
  });

  it("treats explicit zero or invalid live run limit as the capped default", async () => {
    const rows = Array.from({ length: 75 }, (_, index) => ({
      id: `run-${index}`,
      companyId: "company-1",
      status: "running",
      invocationSource: "on_demand",
      triggerDetail: "manual",
      startedAt: new Date("2026-04-10T09:30:00.000Z"),
      finishedAt: null,
      createdAt: new Date(
        `2026-04-10T09:${String(index % 60).padStart(2, "0")}:00.000Z`,
      ),
      agentId: "agent-1",
      agentName: "Builder",
      adapterType: "codex_local",
      logBytes: 0,
      livenessState: "healthy",
      livenessReason: null,
      continuationAttempt: 0,
      lastUsefulActionAt: null,
      nextAction: null,
      lastOutputAt: null,
      lastOutputSeq: null,
      lastOutputStream: null,
      lastOutputBytes: 0,
      processStartedAt: null,
      scopeKind: "company",
      issueId: null,
    }));
    const { db, limit } = createLiveRunsDbStub(rows);

    const res = await requestApp(await createApp(db), (baseUrl) =>
      request(baseUrl).get(
        "/api/companies/company-1/live-runs?limit=0&minCount=0",
      ),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(limit).toHaveBeenCalledWith(50);
    expect(res.body).toHaveLength(50);
    expect(mockRunSecretRedactionRegistry.redactForRuns).toHaveBeenCalledTimes(1);
    expect(mockRunSecretRedactionRegistry.redactForRun).not.toHaveBeenCalled();
  });

  it("does not pad with recent runs when no minCount is requested", async () => {
    const liveRows = Array.from({ length: 8 }, (_, index) => ({
      id: `run-live-${index}`,
      companyId: "company-1",
      status: "running",
      invocationSource: "on_demand",
      triggerDetail: "manual",
      startedAt: new Date("2026-04-10T09:30:00.000Z"),
      finishedAt: null,
      createdAt: new Date(
        `2026-04-10T09:${String(index % 60).padStart(2, "0")}:00.000Z`,
      ),
      agentId: "agent-1",
      agentName: "Builder",
      adapterType: "codex_local",
      logBytes: 0,
      livenessState: "healthy",
      livenessReason: null,
      continuationAttempt: 0,
      lastUsefulActionAt: null,
      nextAction: null,
      lastOutputAt: null,
      lastOutputSeq: null,
      lastOutputStream: null,
      lastOutputBytes: 0,
      processStartedAt: null,
      scopeKind: "company",
      issueId: null,
    }));

    const selectCalls: Array<ReturnType<typeof vi.fn>> = [];
    const db = {
      select: vi.fn().mockImplementation(() => {
        const limitFn = vi.fn(async (value: number) =>
          liveRows.slice(0, value),
        );
        const orderedQuery = {
          limit: limitFn,
          then: (resolve: (value: typeof liveRows) => unknown) =>
            Promise.resolve(liveRows).then(resolve),
        };
        const query = {
          from: vi.fn().mockReturnThis(),
          innerJoin: vi.fn().mockReturnThis(),
          where: vi.fn().mockReturnThis(),
          orderBy: vi.fn().mockReturnValue(orderedQuery),
        };
        selectCalls.push(limitFn);
        return query;
      }),
    };

    const res = await requestApp(await createApp(db), (baseUrl) =>
      request(baseUrl).get("/api/companies/company-1/live-runs"),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toHaveLength(8);
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it("pads with recent runs when minCount is explicitly requested", async () => {
    const liveRows = Array.from({ length: 2 }, (_, index) => ({
      id: `run-live-${index}`,
      companyId: "company-1",
      status: "running",
      invocationSource: "on_demand",
      triggerDetail: "manual",
      startedAt: new Date("2026-04-10T09:30:00.000Z"),
      finishedAt: null,
      createdAt: new Date(
        `2026-04-10T09:${String(index % 60).padStart(2, "0")}:00.000Z`,
      ),
      agentId: "agent-1",
      agentName: "Builder",
      adapterType: "codex_local",
      logBytes: 0,
      livenessState: "healthy",
      livenessReason: null,
      continuationAttempt: 0,
      lastUsefulActionAt: null,
      nextAction: null,
      lastOutputAt: null,
      lastOutputSeq: null,
      lastOutputStream: null,
      lastOutputBytes: 0,
      processStartedAt: null,
      scopeKind: "company",
      issueId: null,
    }));
    const recentRows = Array.from({ length: 4 }, (_, index) => ({
      id: `run-recent-${index}`,
      companyId: "company-1",
      status: "succeeded",
      invocationSource: "on_demand",
      triggerDetail: "manual",
      startedAt: new Date("2026-04-09T09:30:00.000Z"),
      finishedAt: new Date("2026-04-09T09:35:00.000Z"),
      createdAt: new Date(
        `2026-04-09T09:${String(index % 60).padStart(2, "0")}:00.000Z`,
      ),
      agentId: "agent-1",
      agentName: "Builder",
      adapterType: "codex_local",
      logBytes: 0,
      livenessState: "healthy",
      livenessReason: null,
      continuationAttempt: 0,
      lastUsefulActionAt: null,
      nextAction: null,
      lastOutputAt: null,
      lastOutputSeq: null,
      lastOutputStream: null,
      lastOutputBytes: 0,
      processStartedAt: null,
      scopeKind: "company",
      issueId: null,
    }));

    let selectCallCount = 0;
    const db = {
      select: vi.fn().mockImplementation(() => {
        selectCallCount += 1;
        const rows = selectCallCount === 1 ? liveRows : recentRows;
        const limitFn = vi.fn(async (value: number) => rows.slice(0, value));
        const orderedQuery = {
          limit: limitFn,
          then: (resolve: (value: typeof rows) => unknown) =>
            Promise.resolve(rows).then(resolve),
        };
        return {
          from: vi.fn().mockReturnThis(),
          innerJoin: vi.fn().mockReturnThis(),
          where: vi.fn().mockReturnThis(),
          orderBy: vi.fn().mockReturnValue(orderedQuery),
        };
      }),
    };

    const res = await requestApp(await createApp(db), (baseUrl) =>
      request(baseUrl).get("/api/companies/company-1/live-runs?minCount=4"),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toHaveLength(4);
    expect(db.select).toHaveBeenCalledTimes(2);
  });

  it("passes scoped wake fields through the legacy heartbeat invoke route", async () => {
    const res = await requestApp(await createApp(), (baseUrl) =>
      request(baseUrl)
        .post(
          `/api/agents/${routeAgentId}/heartbeat/invoke?companyId=company-1`,
        )
        .send({
          reason: "issue_assigned",
          payload: {
            issueId: "issue-1",
            taskId: "issue-1",
            taskKey: "issue-1",
          },
          forceFreshSession: true,
        }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(202);
    // Optional wake fields retain their existing shape; execution identity
    // always comes from the authenticated caller.
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(routeAgentId, {
      manualUserWake: true,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "issue_assigned",
      payload: {
        issueId: "issue-1",
        taskId: "issue-1",
        taskKey: "issue-1",
      },
      requestedByActorType: "user",
      requestedByActorId: "local-board",
      contextSnapshot: {
        triggeredBy: "board",
        actorId: "local-board",
        responsibleUserId: "local-board",
        originIdentityContextId: null,
        forceFreshSession: true,
      },
    });
  });

  it("calls heartbeat.wakeup with the legacy minimal shape when the body is empty", async () => {
    const res = await requestApp(await createApp(), (baseUrl) =>
      request(baseUrl)
        .post(
          `/api/agents/${routeAgentId}/heartbeat/invoke?companyId=company-1`,
        )
        .send({}),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(routeAgentId, {
      manualUserWake: true,
      source: "on_demand",
      triggerDetail: "manual",
      requestedByActorType: "user",
      requestedByActorId: "local-board",
      contextSnapshot: {
        triggeredBy: "board",
        actorId: "local-board",
        responsibleUserId: "local-board",
        originIdentityContextId: null,
      },
    });
  });

  it.each(["wakeup", "heartbeat/invoke"])("lets an operator start an existing agent via %s without creating agents", async (endpoint) => {
    mockAccessService.decide.mockImplementation(async ({ action }) => ({
      allowed: action === "agent:wake", explanation: "Missing permission: agents:create",
    }));
    const res = await requestApp(await createApp(undefined, {
      type: "board", userId: "operator", source: "session", companyIds: ["company-1"],
    }), url => request(url).post(`/api/agents/${routeAgentId}/${endpoint}`).send({}));
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({ action: "agent:wake" }));
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(routeAgentId, expect.objectContaining({ manualUserWake: true }));
  });

  it.each([
    ["heartbeat.task_required", "task_required", "Paperclip Runner requires a task"],
    ["heartbeat.scheduling_suppressed", "wakeup_skipped", "Wakeup was skipped."],
  ])("reports %s skipped wakeup receipt accurately for a taskless Paperclip Runner agent", async (receiptReason, expectedReason, expectedMessage) => {
    mockAgentService.getById.mockResolvedValue({
      id: routeAgentId,
      companyId: "company-1",
      adapterType: "paperclip_runner",
      status: "active",
    });
    mockHeartbeatService.wakeup.mockImplementationOnce(async (_id: string, opts?: { onSkip?: (reason: string) => void }) => {
      opts?.onSkip?.(receiptReason);
      return null;
    });
    const res = await requestApp(await createApp(), url => request(url)
      .post(`/api/agents/${routeAgentId}/wakeup`)
      .send({ source: "on_demand", triggerDetail: "manual" }));
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body).toMatchObject({
      status: "skipped",
      reason: expectedReason,
      message: expect.stringContaining(expectedMessage),
    });
  });

  describe("exact native model-rejected review retry", () => {
    const reviewContext = {
      nativeReviewInteractionId: "55555555-5555-4555-8555-555555555555",
      nativeReviewDecisionId: "66666666-6666-4666-8666-666666666666",
    };
    const selectedRun = {
      id: failedChatRunId, companyId: "company-1", agentId: routeAgentId,
      status: "failed", runtimeMode: "native", errorCode: "native_provider_model_rejected",
      nativeIssueId: failedChatIssueId,
      contextSnapshot: { issueId: failedChatIssueId, ...reviewContext },
    };
    const selectedIssue = { id: failedChatIssueId, companyId: "company-1", status: "in_review", assigneeAgentId: "worker", assigneeUserId: null };
    const retryBody = { failedRunId: failedChatRunId, reason: "retry_failed_run" };
    beforeEach(() => {
      mockAgentService.getById.mockResolvedValue({ id: routeAgentId, companyId: "company-1" });
      mockHeartbeatService.getRun.mockResolvedValue(selectedRun);
      mockIssueService.getById.mockResolvedValue(selectedIssue);
      mockNativeReviewAssignment.mockResolvedValue({ interaction: { status: "pending" } });
    });

    it("permits the Board to retry the exact pending review using only saved context", async () => {
      const fixture = createFailedChatRetryDb(false);
      const res = await requestApp(await createApp(fixture.db), url => request(url).post(`/api/agents/${routeAgentId}/wakeup`).send({
        ...retryBody, payload: { issueId: "forged", nativeReviewInteractionId: "forged", nativeReviewDecisionId: "forged" },
      }));
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      expect(mockNativeReviewAssignment).toHaveBeenCalledExactlyOnceWith(fixture.db, {
        companyId: "company-1", issueId: failedChatIssueId, agentId: routeAgentId, contextSnapshot: reviewContext,
      });
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledExactlyOnceWith(routeAgentId, expect.objectContaining({
        failedRunId: failedChatRunId, reason: "retry_failed_run", payload: { issueId: failedChatIssueId },
        requestedByActorType: "user", contextSnapshot: expect.objectContaining(reviewContext),
      }));
      expect(JSON.stringify(mockHeartbeatService.wakeup.mock.calls)).not.toContain("forged");
    });

    it("refuses a retry while the rejected model is still selected and starts no run", async () => {
      const fixture = createFailedChatRetryDb(false);
      mockRejectedModelRetryRefusal.mockResolvedValue({ message: 'The provider rejected the model "bad/model", and it is still selected.',
        details: { code: "native_provider_model_still_unavailable", setting: "agent_model", rejectedModel: "bad/model", agentId: routeAgentId, issueId: failedChatIssueId } });
      const res = await requestApp(await createApp(fixture.db), url => request(url).post(`/api/agents/${routeAgentId}/wakeup`).send(retryBody));
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body).toMatchObject({ error: expect.stringContaining("still selected"),
        details: { code: "native_provider_model_still_unavailable", setting: "agent_model", rejectedModel: "bad/model" } });
      expect(mockRejectedModelRetryRefusal).toHaveBeenCalledExactlyOnceWith(fixture.db, expect.objectContaining({
        failedRun: expect.objectContaining({ id: failedChatRunId }), issue: expect.objectContaining({ id: failedChatIssueId }) }));
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    });

    it.each(["agent-caller", "denied-task", "foreign-company", "foreign-agent", "foreign-issue", "legacy", "unknown-error", "missing-context", "stale", "resolved", "changed-reviewer"])(
      "rejects an ineligible exact review retry (%s)", async scenario => {
        let actor: Record<string, unknown> | undefined;
        if (scenario === "agent-caller") actor = { type: "agent", agentId: routeAgentId, companyId: "company-1" };
        if (scenario === "denied-task") mockAccessService.decide.mockImplementation(async ({ action }) => ({ allowed: action !== "issue:comment", explanation: "Denied" }));
        if (scenario === "foreign-company") mockHeartbeatService.getRun.mockResolvedValue({ ...selectedRun, companyId: "company-2" });
        if (scenario === "foreign-agent") mockHeartbeatService.getRun.mockResolvedValue({ ...selectedRun, agentId: "other-reviewer" });
        if (scenario === "foreign-issue") mockHeartbeatService.getRun.mockResolvedValue({ ...selectedRun, nativeIssueId: "other-task" });
        if (scenario === "legacy") mockHeartbeatService.getRun.mockResolvedValue({ ...selectedRun, runtimeMode: "legacy" });
        if (scenario === "unknown-error") mockHeartbeatService.getRun.mockResolvedValue({ ...selectedRun, errorCode: "adapter_failed" });
        if (scenario === "missing-context") mockHeartbeatService.getRun.mockResolvedValue({ ...selectedRun, contextSnapshot: { issueId: failedChatIssueId } });
        if (scenario === "stale" || scenario === "changed-reviewer") mockNativeReviewAssignment.mockResolvedValue(null);
        if (scenario === "resolved") mockNativeReviewAssignment.mockResolvedValue({ interaction: { status: "accepted" } });
        const fixture = createFailedChatRetryDb(false);
        const res = await requestApp(await createApp(fixture.db, actor), url => request(url).post(`/api/agents/${routeAgentId}/wakeup`).send({
          ...retryBody, payload: { ...reviewContext },
        }));
        expect(res.status).toBe(["agent-caller", "denied-task"].includes(scenario) ? 403 : ["foreign-company", "foreign-agent"].includes(scenario) ? 404 : 409);
        expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
        if (["agent-caller", "denied-task", "foreign-company", "foreign-agent", "foreign-issue", "legacy", "unknown-error", "missing-context"].includes(scenario)) {
          expect(mockNativeReviewAssignment).not.toHaveBeenCalled();
        }
      },
    );
  });

  describe("exact failed chat run retry", () => {
    const retryBody = {
      failedRunId: failedChatRunId,
      reason: "retry_failed_run",
    };
    const selectedRun = {
      id: failedChatRunId,
      companyId: "company-1",
      agentId: routeAgentId,
      status: "failed",
      contextSnapshot: {
        issueId: failedChatIssueId,
        taskId: failedChatIssueId,
        taskKey: "PAP-FAILED-CHAT",
        source: "chat:slack",
        wakeCommentId: "original-comment",
      },
    };

    beforeEach(() => {
      mockAgentService.getById.mockResolvedValue({
        id: routeAgentId,
        companyId: "company-1",
      });
      mockHeartbeatService.getRun.mockResolvedValue(selectedRun);
      mockIssueService.getById.mockResolvedValue({
        id: failedChatIssueId, companyId: "company-1", assigneeAgentId: routeAgentId,
        assigneeUserId: null, projectId: null, parentId: null, status: "blocked",
      });
      mockChatRunRetries.prepareFailedChatRunRetry.mockResolvedValue({
        actionId: retryActionId,
        issueId: failedChatIssueId,
      });
      mockChatRunRetries.processFailedChatRunRetry.mockResolvedValue({
        actionId: retryActionId,
        issueId: failedChatIssueId,
        runId: null,
        status: "deferred",
      });
    });

    it("refuses a quarantined native retry before queuing another failed attempt", async () => {
      const fixture = createFailedChatRetryDb(false);
      mockHeartbeatService.getRun.mockResolvedValue({ ...selectedRun,
        runtimeMode: "native", errorCode: "native_session_cleanup_quarantined" });
      const res = await requestApp(await createApp(fixture.db, {
        type: "board", userId: "operator", source: "session", companyIds: ["company-1"],
      }), url => request(url).post(`/api/agents/${routeAgentId}/wakeup`).send(retryBody));
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: expect.stringContaining("still shutting down") });
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      expect(mockChatRunRetries.prepareFailedChatRunRetry).not.toHaveBeenCalled();
    });

    it("retries a task for an operator without agent-creation permission", async () => {
      const fixture = createFailedChatRetryDb(false);
      mockHeartbeatService.getRun.mockResolvedValue({ ...selectedRun, contextSnapshot: {
        issueId: failedChatIssueId,
      } });
      mockAccessService.decide.mockImplementation(async ({ action }) => ({
        allowed: action === "issue:comment" || action === "agent:wake", explanation: "Missing permission: agents:create",
      }));
      const res = await requestApp(await createApp(fixture.db, {
        type: "board", userId: "operator", source: "session", companyIds: ["company-1"],
      }), url => request(url).post(`/api/agents/${routeAgentId}/wakeup`).send(retryBody));
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
        action: "issue:comment", resource: expect.objectContaining({
          type: "issue", companyId: "company-1", issueId: failedChatIssueId,
        }),
      }));
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(routeAgentId, expect.objectContaining({
        requestedByActorType: "user", requestedByActorId: "operator", failedRunId: failedChatRunId,
        payload: { issueId: failedChatIssueId },
      }));
    });

    it.each([0, 3])("preserves an Agent Chat request and generation %s using only the selected run's context", async (generation) => {
      const fixture = createFailedChatRetryDb(false);
      mockHeartbeatService.getRun.mockResolvedValue({ ...selectedRun, contextSnapshot: {
        issueId: failedChatIssueId,
        wakeCommentIds: ["first-comment", "original-comment"],
        wakeCommentId: "original-comment",
        ...(generation > 0 ? { conversationSessionGeneration: generation } : {}),
      } });
      mockIssueService.getById.mockResolvedValue({
        id: failedChatIssueId, companyId: "company-1", assigneeAgentId: routeAgentId,
        conversationAgentId: routeAgentId, conversationUserId: "local-board",
        status: "in_review", conversationState: "waiting", conversationSessionGeneration: generation,
      });
      const res = await requestApp(await createApp(fixture.db), url =>
        request(url).post(`/api/agents/${routeAgentId}/wakeup`).send({
          ...retryBody, payload: { commentId: "forged-comment", wakeCommentIds: ["forged-comment"], conversationSessionGeneration: 999 },
        }));
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(routeAgentId, expect.objectContaining({
        payload: { issueId: failedChatIssueId },
        contextSnapshot: expect.objectContaining({
          wakeCommentIds: ["first-comment", "original-comment"],
          wakeCommentId: "original-comment",
          conversationSessionGeneration: generation,
        }),
      }));
      expect(mockChatRunRetries.prepareFailedChatRunRetry).not.toHaveBeenCalled();
    });

    it.each([undefined, 0, 2])("rejects pre-reset Agent Chat retries from generation %s", async (generation) => {
      const fixture = createFailedChatRetryDb(false);
      mockHeartbeatService.getRun.mockResolvedValue({ ...selectedRun, contextSnapshot: {
        issueId: failedChatIssueId, wakeCommentId: "original-comment",
        ...(generation === undefined ? {} : { conversationSessionGeneration: generation }),
      } });
      mockIssueService.getById.mockResolvedValue({
        id: failedChatIssueId, companyId: "company-1", assigneeAgentId: routeAgentId,
        conversationAgentId: routeAgentId, conversationUserId: "local-board",
        conversationSessionGeneration: 3,
      });
      const res = await requestApp(await createApp(fixture.db), url =>
        request(url).post(`/api/agents/${routeAgentId}/wakeup`).send(retryBody));
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.error).toContain("Conversation session changed");
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      expect(mockChatRunRetries.prepareFailedChatRunRetry).not.toHaveBeenCalled();
    });

    it.each(["viewer", "missing", "other-company", "reassigned", "other-chat-owner"])(
      "rejects a %s task retry without dispatching or requiring agent creation", async (fault) => {
        const fixture = createFailedChatRetryDb(false);
        mockHeartbeatService.getRun.mockResolvedValue({ ...selectedRun, contextSnapshot: { issueId: failedChatIssueId } });
        if (fault === "viewer") mockAccessService.decide.mockResolvedValue({
          allowed: false, explanation: "Viewer membership does not grant issue:comment.",
        });
        else mockIssueService.getById.mockResolvedValue(fault === "missing" ? null : {
          id: failedChatIssueId, companyId: fault === "other-company" ? "elsewhere" : "company-1",
          assigneeAgentId: "other-agent", assigneeUserId: null, projectId: null, parentId: null, status: "blocked",
          ...(fault === "other-chat-owner" ? { conversationAgentId: routeAgentId, conversationUserId: "someone-else" } : {}),
        });
        const res = await requestApp(await createApp(fixture.db), url =>
          request(url).post(`/api/agents/${routeAgentId}/wakeup`).send(retryBody));
        expect(res.status).toBe(fault === "viewer" || fault === "other-chat-owner" ? 403 : fault === "reassigned" ? 409 : 404);
        expect(mockAccessService.decide.mock.calls.every(([input]) => input.action !== "agents:create")).toBe(true);
        expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
        expect(mockChatRunRetries.prepareFailedChatRunRetry).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["failed", "deferred", null],
      ["timed_out", "running", "55555555-5555-4555-8555-555555555555"],
    ])(
      "stages the exact %s run before dispatch and returns its %s receipt",
      async (runStatus, status, runId) => {
        const fixture = createFailedChatRetryDb();
        mockHeartbeatService.getRun.mockResolvedValue({
          ...selectedRun,
          status: runStatus,
        });
        mockChatRunRetries.prepareFailedChatRunRetry.mockImplementation(
          async () => {
            fixture.order.push("stage");
            return { actionId: retryActionId, issueId: failedChatIssueId };
          },
        );
        const receipt = {
          actionId: retryActionId,
          issueId: failedChatIssueId,
          runId,
          status,
        };
        mockChatRunRetries.processFailedChatRunRetry.mockImplementation(
          async () => {
            fixture.order.push("dispatch");
            return receipt;
          },
        );
        const res = await requestApp(
          await createApp(fixture.db, undefined, {
            chatRunRetries: mockChatRunRetries,
          }),
          (url) =>
            request(url)
              .post(`/api/agents/${routeAgentId}/wakeup`)
              .send({
                ...retryBody,
                payload: {
                  issueId: "forged-issue",
                  taskKey: "forged-task",
                  wakeCommentIds: ["forged-comment"],
                  retryOfRunId: "forged-run",
                },
                idempotencyKey: "untrusted-idempotency-key",
              }),
        );

        expect(res.status, JSON.stringify(res.body)).toBe(202);
        expect(res.body).toEqual(receipt);
        expect(mockHeartbeatService.getRun).toHaveBeenCalledWith(
          failedChatRunId, { includeExecutionEvidence: true },
        );
        expect(
          mockChatRunRetries.prepareFailedChatRunRetry,
        ).toHaveBeenCalledExactlyOnceWith(fixture.tx, {
          companyId: "company-1",
          issueId: failedChatIssueId,
          agentId: routeAgentId,
          failedRunId: failedChatRunId,
          initiatedByUserId: "local-board",
        });
        expect(
          mockChatRunRetries.processFailedChatRunRetry,
        ).toHaveBeenCalledExactlyOnceWith(retryActionId);
        expect(fixture.order).toEqual(["begin", "stage", "commit", "dispatch"]);
        expect(fixture.predicates).toEqual([
          {
            sql: '("chat_conversations"."company_id" = $1 and "chat_conversations"."issue_id" = $2)',
            params: ["company-1", failedChatIssueId],
            typings: ["uuid", "uuid"],
          },
        ]);
        expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      },
    );

    it.each([
      { reason: "issue_assigned" },
      { source: "automation" },
      { triggerDetail: "system" },
      { forceFreshSession: true },
      { debug: { providerTrace: "raw" } },
    ])(
      "rejects execution-context overrides before staging: %j",
      async (override) => {
        const fixture = createFailedChatRetryDb();
        const res = await requestApp(
          await createApp(fixture.db, undefined, {
            chatRunRetries: mockChatRunRetries,
          }),
          (url) =>
            request(url)
              .post(`/api/agents/${routeAgentId}/wakeup`)
              .send({ ...retryBody, ...override }),
        );
        expect(res.status, JSON.stringify(res.body)).toBe(400);
        expect(
          mockChatRunRetries.prepareFailedChatRunRetry,
        ).not.toHaveBeenCalled();
        expect(
          mockChatRunRetries.processFailedChatRunRetry,
        ).not.toHaveBeenCalled();
        expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      },
    );

    it.each([
      null,
      { ...selectedRun, companyId: "other-company" },
      { ...selectedRun, agentId: "other-agent" },
    ])(
      "does not retry a missing or wrong-scope selected run: %j",
      async (run) => {
        mockHeartbeatService.getRun.mockResolvedValue(run);
        const fixture = createFailedChatRetryDb();
        const res = await requestApp(
          await createApp(fixture.db, undefined, {
            chatRunRetries: mockChatRunRetries,
          }),
          (url) =>
            request(url)
              .post(`/api/agents/${routeAgentId}/wakeup`)
              .send(retryBody),
        );
        expect(res.status, JSON.stringify(res.body)).toBe(404);
        expect(fixture.db.select).not.toHaveBeenCalled();
        expect(
          mockChatRunRetries.prepareFailedChatRunRetry,
        ).not.toHaveBeenCalled();
        expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      },
    );

    it.each(["running", "queued", "succeeded", "cancelled"])(
      "rejects selected %s runs",
      async (status) => {
        mockHeartbeatService.getRun.mockResolvedValue({
          ...selectedRun,
          status,
        });
        const fixture = createFailedChatRetryDb();
        const res = await requestApp(
          await createApp(fixture.db, undefined, {
            chatRunRetries: mockChatRunRetries,
          }),
          (url) =>
            request(url)
              .post(`/api/agents/${routeAgentId}/wakeup`)
              .send(retryBody),
        );
        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(
          mockChatRunRetries.prepareFailedChatRunRetry,
        ).not.toHaveBeenCalled();
        expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      },
    );

    it.each(["agent", "company", "permission"])(
      "denies %s authority before retry admission",
      async (denial) => {
        const fixture = createFailedChatRetryDb();
        const actor =
          denial === "agent"
            ? {
                type: "agent",
                agentId: routeAgentId,
                companyId: "company-1",
                source: "agent_key",
              }
            : {
                type: "board",
                userId: "member",
                companyIds: denial === "company" ? [] : ["company-1"],
                source: "session",
              };
        if (denial === "permission")
          mockAccessService.decide.mockResolvedValue({
            allowed: false,
            explanation: "Invocation denied",
          });
        const res = await requestApp(
          await createApp(fixture.db, actor, {
            chatRunRetries: mockChatRunRetries,
          }),
          (url) =>
            request(url)
              .post(`/api/agents/${routeAgentId}/wakeup`)
              .send(retryBody),
        );
        expect([403, 404]).toContain(res.status);
        expect(mockHeartbeatService.getRun).not.toHaveBeenCalled();
        expect(
          mockChatRunRetries.prepareFailedChatRunRetry,
        ).not.toHaveBeenCalled();
        expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      },
    );

    it("keeps an unconfigured chat retry fail-closed", async () => {
      const fixture = createFailedChatRetryDb();
      const res = await requestApp(await createApp(fixture.db), (url) =>
        request(url).post(`/api/agents/${routeAgentId}/wakeup`).send(retryBody),
      );
      expect(res.status).toBe(409);
      expect(res.body.details?.code).toBe(
        "chat_failed_run_retry_requires_authorized_context",
      );
      expect(fixture.db.transaction).not.toHaveBeenCalled();
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    });

    it("rolls back staging denial without falling back to a generic wake", async () => {
      const fixture = createFailedChatRetryDb();
      const { HttpError } =
        await vi.importActual<typeof import("../errors.js")>("../errors.js");
      mockChatRunRetries.prepareFailedChatRunRetry.mockRejectedValue(
        new HttpError(409, "The original chat generation is retired", {
          code: "chat_retry_source_denied",
        }),
      );
      const res = await requestApp(
        await createApp(fixture.db, undefined, {
          chatRunRetries: mockChatRunRetries,
        }),
        (url) =>
          request(url)
            .post(`/api/agents/${routeAgentId}/wakeup`)
            .send(retryBody),
      );
      expect(res.status).toBe(409);
      expect(res.body.details?.code).toBe("chat_retry_source_denied");
      expect(fixture.order).toEqual(["begin", "rollback"]);
      expect(
        mockChatRunRetries.processFailedChatRunRetry,
      ).not.toHaveBeenCalled();
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      expect(mockLogActivity).not.toHaveBeenCalled();
    });

    it("does not use generic retry when the selected chat run lost its binding", async () => {
      const fixture = createFailedChatRetryDb(false);
      const res = await requestApp(
        await createApp(fixture.db, undefined, {
          chatRunRetries: mockChatRunRetries,
        }),
        (url) =>
          request(url)
            .post(`/api/agents/${routeAgentId}/wakeup`)
            .send(retryBody),
      );
      expect(res.status).toBe(409);
      expect(res.body.details?.code).toBe(
        "chat_failed_run_retry_requires_authorized_context",
      );
      expect(
        mockChatRunRetries.prepareFailedChatRunRetry,
      ).not.toHaveBeenCalled();
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    });

    it("returns the committed intent when immediate retry dispatch rejects", async () => {
      const fixture = createFailedChatRetryDb();
      mockChatRunRetries.processFailedChatRunRetry.mockImplementation(
        async () => {
          fixture.order.push("dispatch");
          throw new Error("PRIVATE immediate dispatch failure");
        },
      );
      const res = await requestApp(
        await createApp(fixture.db, undefined, {
          chatRunRetries: mockChatRunRetries,
        }),
        (url) =>
          request(url)
            .post(`/api/agents/${routeAgentId}/wakeup`)
            .send(retryBody),
      );
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      expect(res.body).toEqual({
        actionId: retryActionId,
        issueId: failedChatIssueId,
        runId: null,
        status: "queued",
      });
      expect(fixture.order).toEqual(["begin", "commit", "dispatch"]);
      expect(
        mockChatRunRetries.prepareFailedChatRunRetry,
      ).toHaveBeenCalledTimes(1);
      expect(
        mockChatRunRetries.processFailedChatRunRetry,
      ).toHaveBeenCalledExactlyOnceWith(retryActionId);
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      expect(res.text).not.toContain("PRIVATE");
    });

    it("rejects exact selectors on legacy invoke instead of starting a generic run", async () => {
      const fixture = createFailedChatRetryDb();
      const res = await requestApp(
        await createApp(fixture.db, undefined, {
          chatRunRetries: mockChatRunRetries,
        }),
        (url) =>
          request(url)
            .post(`/api/agents/${routeAgentId}/heartbeat/invoke`)
            .send(retryBody),
      );
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(
        mockChatRunRetries.prepareFailedChatRunRetry,
      ).not.toHaveBeenCalled();
      expect(
        mockChatRunRetries.processFailedChatRunRetry,
      ).not.toHaveBeenCalled();
      expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
      expect(fixture.db.transaction).not.toHaveBeenCalled();
    });

    it("preserves non-chat retry using only the selected run's server task fields", async () => {
      const fixture = createFailedChatRetryDb(false);
      mockHeartbeatService.getRun.mockResolvedValue({
        ...selectedRun,
        contextSnapshot: { ...selectedRun.contextSnapshot, source: "board" },
      });
      const res = await requestApp(
        await createApp(fixture.db, undefined, {
          chatRunRetries: mockChatRunRetries,
        }),
        (url) =>
          request(url)
            .post(`/api/agents/${routeAgentId}/wakeup`)
            .send({
              ...retryBody,
              payload: {
                issueId: "forged",
                taskKey: "forged",
                wakeCommentId: "forged",
              },
            }),
      );
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledExactlyOnceWith(
        routeAgentId,
        expect.objectContaining({
          reason: "retry_failed_run",
          payload: {
            issueId: failedChatIssueId,
            taskId: failedChatIssueId,
            taskKey: "PAP-FAILED-CHAT",
          },
        }),
      );
      expect(
        mockChatRunRetries.prepareFailedChatRunRetry,
      ).not.toHaveBeenCalled();
    });
  });

  it("allows implicit local administrators to opt one manual run into raw provider tracing", async () => {
    const res = await requestApp(await createApp(), (baseUrl) =>
      request(baseUrl)
        .post(
          `/api/agents/${routeAgentId}/heartbeat/invoke?companyId=company-1`,
        )
        .send({ debug: { providerTrace: "raw" } }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      routeAgentId,
      expect.objectContaining({
        contextSnapshot: expect.objectContaining({
          debug: { providerTrace: "raw" },
          providerTraceRequestedBy: "local-board",
        }),
      }),
    );
  });

  it("marks traced re-runs as explicit resumes so terminal issue context can execute", async () => {
    const issueId = "22222222-2222-4222-8222-222222222222";
    const res = await requestApp(await createApp(), (baseUrl) =>
      request(baseUrl)
        .post(`/api/agents/${routeAgentId}/wakeup?companyId=company-1`)
        .send({
          source: "on_demand",
          triggerDetail: "manual",
          reason: "rerun_with_provider_trace",
          payload: { issueId, taskId: issueId, taskKey: issueId },
          debug: { providerTrace: "raw" },
        }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      routeAgentId,
      expect.objectContaining({
        contextSnapshot: expect.objectContaining({
          resumeIntent: true,
          debug: { providerTrace: "raw" },
        }),
      }),
    );
  });

  it("rejects raw provider tracing for ordinary board members", async () => {
    const res = await requestApp(
      await createApp(
        {},
        {
          type: "board",
          userId: "member-user",
          companyIds: ["company-1"],
          source: "session",
          isInstanceAdmin: false,
        },
      ),
      (baseUrl) =>
        request(baseUrl)
          .post(
            `/api/agents/${routeAgentId}/heartbeat/invoke?companyId=company-1`,
          )
          .send({ debug: { providerTrace: "raw" } }),
    );

    expect(res.status).toBe(403);
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("does not let an ordinary member downgrade a persisted approval into a question", async () => {
    mockHeartbeatService.getRun.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      agentId: "agent-1",
      status: "running",
      runtimeMode: "native",
    });
    const db = createRuntimeRequestDbStub({
      eventType: "runtime_request.created",
      payload: {
        prpEvent: {
          schema: "paperclip.prp.event.v1",
          eventType: "runtime_request.created",
          sourceKind: "runner",
          runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          turnId: "canonical-turn",
          payload: {
            request: {
              requestId: "approval-1",
              requestKind: "command_approval",
              turnId: "canonical-turn",
              status: "pending",
            },
          },
        },
      },
    });
    const app = await createApp(db, {
      type: "board",
      userId: "ordinary-member",
      companyIds: ["company-1"],
      source: "session",
      isInstanceAdmin: false,
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post("/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/runtime-requests/approval-1/resolve")
      .send({
        requestKind: "runtime",
        turnId: "attacker-turn",
        resolution: { action: "accept" },
      }));

    expect(res.status).toBe(403);
    expect(mockQueueRuntimeRequestResolution).not.toHaveBeenCalled();
  });

  it("queues an admin resolution with canonical request and actor bindings", async () => {
    mockHeartbeatService.getRun.mockResolvedValue({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      companyId: "company-1",
      agentId: "agent-1",
      status: "running",
      runtimeMode: "native",
    });
    const db = createRuntimeRequestDbStub({
      eventType: "runtime_request.created",
      payload: {
        prpEvent: {
          schema: "paperclip.prp.event.v1",
          eventType: "runtime_request.created",
          sourceKind: "runner",
          runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          turnId: "canonical-turn",
          payload: {
            request: {
              requestId: "approval-1",
              requestKind: "permission_approval",
              turnId: "canonical-turn",
              status: "pending",
            },
          },
        },
      },
    });
    const app = await createApp(db, {
      type: "board",
      userId: "instance-admin",
      companyIds: ["company-1"],
      source: "session",
      isInstanceAdmin: true,
    });

    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post("/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/runtime-requests/approval-1/resolve")
      .send({
        requestKind: "user_input",
        turnId: "attacker-turn",
        resolution: { action: "accept" },
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(mockQueueRuntimeRequestResolution).toHaveBeenCalledWith({
      companyId: "company-1",
      runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      pendingRequest: {
        companyId: "company-1",
        runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        requestId: "approval-1",
        requestKind: "permission_approval",
        turnId: "canonical-turn",
        resolverPolicy: "instance_admin",
      },
      actor: {
        type: "user",
        userId: "instance-admin",
        isInstanceAdmin: true,
      },
      resolution: { action: "accept" },
    });
  });

  it.each([
    ["get", "/api/companies/company-1/provider-traces?runIds=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
    ["get", "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/provider-trace"],
    ["post", "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/provider-trace/frames/1/reveal"],
    ["get", "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/provider-trace/download"],
    ["delete", "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/provider-trace"],
  ] as const)(
    "requires instance administration to %s %s",
    async (method, path) => {
      const app = await createApp(
        {},
        {
          type: "board",
          userId: "member-user",
          companyIds: ["company-1"],
          source: "session",
          isInstanceAdmin: false,
        },
      );
      const res = await requestApp(app, (baseUrl) =>
        request(baseUrl)[method](path),
      );

      expect(res.status).toBe(403);
      expect(mockHeartbeatService.getRun).not.toHaveBeenCalled();
    },
  );

  it("lists trace status metadata without exposing payload contents", async () => {
    mockProviderTraceStore.listMetadataForRuns.mockResolvedValueOnce([
      {
        schema: "paperclip.provider_trace_metadata.v1",
        id: "trace-1",
        runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        companyId: "company-1",
        status: "complete",
        provider: "codex",
        frameCount: 70,
        byteCount: 4096,
        digest: `sha256:${"a".repeat(64)}`,
        reason: null,
        requestedBy: "local-board",
        createdAt: new Date("2026-08-22T12:00:00.000Z"),
        expiresAt: new Date("2026-08-23T12:00:00.000Z"),
        deletedAt: null,
      },
    ]);

    const res = await requestApp(await createApp(), (baseUrl) =>
      request(baseUrl).get(
        "/api/companies/company-1/provider-traces?runIds=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      ),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockProviderTraceStore.listMetadataForRuns).toHaveBeenCalledWith(
      "company-1",
      ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
    );
    expect(res.body[0]).not.toHaveProperty("rawBase64");
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "provider_trace.metadata_listed",
        details: expect.objectContaining({ payloadLogged: false }),
      }),
    );
  });

  it("returns only the redacted inspection view and audits the access", async () => {
    mockProviderTraceStore.inspect.mockResolvedValue({
      trace: { id: "trace-1", status: "complete" },
      entries: [
        {
          kind: "frame",
          frameId: 1,
          parsed: { token: "[withheld]" },
          withheldPaths: ["token"],
        },
      ],
    });
    const res = await requestApp(await createApp(), (baseUrl) =>
      request(baseUrl).get("/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/provider-trace"),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.entries[0]).not.toHaveProperty("rawBase64");
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "provider_trace.redacted_viewed",
        details: { traceId: "trace-1", rawPayloadRevealed: false },
      }),
    );
  });

  it("lets a board member reproject only retained workspace diffs", async () => {
    mockProviderTraceStore.getByRun.mockResolvedValue({
      id: "trace-1",
      status: "complete",
      deletedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    });
    mockProviderTraceStore.readExactEntries.mockResolvedValue([
      { kind: "frame", frameId: 1 },
    ]);
    const projection = { turns: [{ turnId: "turn-1" }], skipReasons: [] };
    mockWorkspaceDiffReprojection.project.mockReturnValue(projection);
    mockWorkspaceDiffReprojection.persist.mockResolvedValue({
      created: 1,
      skipped: 0,
      skipReasons: [],
    });

    const res = await requestApp(await createApp(), (baseUrl) =>
      request(baseUrl).post(
        "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/provider-trace/reproject-workspace-diffs",
      ),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ created: 1, skipped: 0, skipReasons: [] });
    expect(mockWorkspaceDiffReprojection.persist).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        traceId: "trace-1",
        runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        companyId: "company-1",
        agentId: "agent-1",
        projection,
      }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "provider_trace.workspace_diffs_reprojected",
        details: expect.objectContaining({ providerActionsReplayed: 0 }),
      }),
    );
  });

  it("returns a retryable busy response for workspace-diff repair and permits a later retry", async () => {
    const app = await createApp();
    const { ObjectJournalBusyError } = await import("../services/object-byte-journal.js");
    mockProviderTraceStore.getByRun.mockResolvedValue({
      id: "trace-1", status: "complete", deletedAt: null,
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    });
    mockProviderTraceStore.readExactEntries.mockRejectedValueOnce(new ObjectJournalBusyError());
    const route = "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/provider-trace/reproject-workspace-diffs";
    const busy = await requestApp(app, baseUrl => request(baseUrl).post(route));
    expect(busy.status).toBe(503);
    expect(busy.headers["retry-after"]).toBe("2");
    expect(busy.body.code).toBe("object_journal_io_busy");
    expect(mockWorkspaceDiffReprojection.project).not.toHaveBeenCalled();
    expect(mockWorkspaceDiffReprojection.persist).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();

    const retried = await requestApp(app, baseUrl => request(baseUrl).post(route));
    expect(retried.status).toBe(200);
    expect(mockWorkspaceDiffReprojection.persist).toHaveBeenCalledOnce();
  });

  it.each([
    ["unavailable", null, "trace_unavailable"],
    [
      "expired",
      {
        id: "trace-1",
        status: "complete",
        deletedAt: null,
        expiresAt: new Date(Date.now() - 60_000),
      },
      "trace_expired",
    ],
    [
      "incomplete",
      {
        id: "trace-1",
        status: "incomplete",
        deletedAt: null,
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      },
      "trace_incomplete",
    ],
  ] as const)(
    "does not write when a retained trace is %s",
    async (_label, trace, reason) => {
      mockProviderTraceStore.getByRun.mockResolvedValue(trace);

      const res = await requestApp(await createApp(), (baseUrl) =>
        request(baseUrl).post(
          "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/provider-trace/reproject-workspace-diffs",
        ),
      );

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({
        created: 0,
        skipped: 1,
        skipReasons: [{ reason }],
      });
      expect(mockProviderTraceStore.readExactEntries).not.toHaveBeenCalled();
      expect(mockWorkspaceDiffReprojection.persist).not.toHaveBeenCalled();
    },
  );

  it("rejects workspace-diff reprojection from an agent actor", async () => {
    const res = await requestApp(
      await createApp(
        {},
        {
          type: "agent",
          agentId: "agent-1",
          companyId: "company-1",
          runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          source: "agent_key",
        },
      ),
      (baseUrl) =>
        request(baseUrl).post(
          "/api/heartbeat-runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/provider-trace/reproject-workspace-diffs",
        ),
    );

    expect(res.status).toBe(403);
    expect(mockHeartbeatService.getRun).not.toHaveBeenCalled();
    expect(mockWorkspaceDiffReprojection.persist).not.toHaveBeenCalled();
  });
});

vi.mock("../services/agent-lifecycle.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/agent-lifecycle.js")>();
  return { ...actual, createAgentLifecycle: () => ({
  }) };
});

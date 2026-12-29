import express from "express";
import request from "supertest";
import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  readPreloadedHeartbeatRunReadDecisions,
  setPreloadedHeartbeatRunReadDecision,
  setPreloadedHeartbeatRunRedaction,
} from "../services/heartbeat/run-list-preloaded.js";
import { createHeartbeatRunState } from "../services/heartbeat/run-state.js";

const mockHeartbeatService = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockRunSecretRedactionRegistry = vi.hoisted(() => ({
  prepareRedactorForRuns: vi.fn(),
  redactForRuns: vi.fn(),
  redactForRun: vi.fn(async (_companyId: string, _runId: string, value: unknown) => value),
  redactorForRun: vi.fn(async () => <T>(value: T) => value),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  decide: vi.fn(),
  decideReads: vi.fn(),
  hasPermission: vi.fn(),
}));

const mockGetHeartbeatRunReadDecisions = vi.hoisted(() => vi.fn());
const mockRunsHiddenFromSupportSession = vi.hoisted(() => vi.fn());
const mockIssueReadSqlCondition = vi.hoisted(() => vi.fn());

vi.mock("../services/heartbeat-run-privacy.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat-run-privacy.js")>();
  return {
    ...actual,
    getHeartbeatRunReadDecisions: mockGetHeartbeatRunReadDecisions,
  };
});

vi.mock("../services/cloud-support-session.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/cloud-support-session.js")>();
  return {
    ...actual,
    runsHiddenFromSupportSession: mockRunsHiddenFromSupportSession,
  };
});

vi.mock("../services/authorization.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/authorization.js")>();
  return {
    ...actual,
    issueReadSqlCondition: mockIssueReadSqlCondition,
  };
});

vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: () => mockHeartbeatService,
}));

vi.mock("../services/run-secret-redaction.js", () => ({
  createRunSecretRedactionRegistry: () => mockRunSecretRedactionRegistry,
}));

vi.mock("../services/index.js", () => ({
  agentService: () => ({}),
  agentInstructionsService: () => ({}),
  accessService: () => mockAccessService,
  approvalService: () => ({}),
  builtInAgentService: () => ({ ensureCompanyDefaultAgentGrants: vi.fn() }),
  companySkillService: () => ({ listRuntimeSkillEntries: vi.fn() }),
  budgetService: () => ({}),
  heartbeatService: () => mockHeartbeatService,
  issueApprovalService: () => ({}),
  issueService: () => ({ getById: vi.fn(), getByIdentifier: vi.fn() }),
  logActivity: vi.fn(),
  secretService: () => ({}),
  syncInstructionsBundleConfigFromFilePath: vi.fn((_agent, config) => config),
  workspaceOperationService: () => ({}),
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
const agentId = "22222222-2222-4222-8222-222222222222";
const runIdA = "33333333-3333-4333-8333-333333333333";
const runIdB = "44444444-4444-4444-8444-444444444444";
const issueIdA = "55555555-5555-4555-8555-555555555555";
const issueIdB = "66666666-6666-4666-8666-666666666666";

function makeSummaryRun(overrides: Record<string, unknown> = {}) {
  return {
    id: runIdA,
    companyId,
    agentId,
    scopeKind: "issue" as const,
    issueId: issueIdA,
    invocationSource: "on_demand",
    triggerDetail: "manual",
    status: "succeeded",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:05.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:05.000Z",
    error: null,
    contextSnapshot: { issueId: issueIdA, wakeReason: "issue_assigned" },
    resultJson: { summary: "Completed summary task" },
    usageJson: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    ...overrides,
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
          fail(new Error(`Concurrency barrier timed out: ${arrived}/${expectedCount}`));
        }, timeoutMs);
      }
      if (arrived >= expectedCount) {
        if (timer) clearTimeout(timer);
        release();
      }
      await gate;
      return value;
    },
  };
}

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

function createApp(actor: Express.Request["actor"], db: unknown = { select: vi.fn() }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", agentRoutes(db as never));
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

const agentActor = {
  type: "agent" as const,
  agentId,
  companyId,
  source: "agent_key" as const,
};

describe("GET /companies/:companyId/heartbeat-runs summary perf", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAccessService.decide.mockResolvedValue({ allowed: true });
    mockIssueReadSqlCondition.mockResolvedValue(sql<boolean>`true`);
    mockGetHeartbeatRunReadDecisions.mockResolvedValue([true]);
    mockRunsHiddenFromSupportSession.mockResolvedValue(new Set());
    mockRunSecretRedactionRegistry.prepareRedactorForRuns.mockResolvedValue(
      <T>(runs: T[]) => runs,
    );
    mockRunSecretRedactionRegistry.redactForRuns.mockImplementation(
      async (_companyId: string, runs: unknown[]) => runs,
    );
  });

  it("overlaps read decisions, support-session checks, and redactor preparation in one wave", async () => {
    const barrier = createBarrier(3);
    const run = makeSummaryRun({
      error: "leaked super-secret-key in error",
      resultJson: { summary: "Summary containing super-secret-key" },
    });
    mockHeartbeatService.list.mockResolvedValue([run]);
    mockGetHeartbeatRunReadDecisions.mockImplementation(() => barrier.arrive([true]));
    mockRunsHiddenFromSupportSession.mockImplementation(() => barrier.arrive(new Set<string>()));
    mockRunSecretRedactionRegistry.prepareRedactorForRuns.mockImplementation(() =>
      barrier.arrive(makeMaskingRedactor("super-secret-key")),
    );

    const res = await request(createApp(agentActor))
      .get(`/api/companies/${companyId}/heartbeat-runs?summary=true&limit=200`)
      .expect(200);

    expect(res.body).toHaveLength(1);
    expect(res.body[0].error).toBe("leaked [REDACTED] in error");
    expect(res.body[0].resultJson).toEqual({ summary: "Summary containing [REDACTED]" });
    expect(mockRunSecretRedactionRegistry.prepareRedactorForRuns).toHaveBeenCalledTimes(1);
    expect(mockRunSecretRedactionRegistry.redactForRuns).not.toHaveBeenCalled();
  });

  it("overlaps company_scope:read with issueReadSqlCondition and skips getHeartbeatRunReadDecisions when preloaded", async () => {
    const barrier = createBarrier(2);
    const readCondition = sql<boolean>`true`;
    mockAccessService.decide.mockImplementation(() => barrier.arrive({ allowed: true }));
    mockIssueReadSqlCondition.mockImplementation(() => barrier.arrive(readCondition));

    const allowedRun = makeSummaryRun({
      id: runIdA,
      issueId: issueIdA,
      resultJson: { summary: "Allowed summary with secret-alpha" },
    });
    const deniedRun = makeSummaryRun({
      id: runIdB,
      issueId: issueIdB,
      error: "private failure detail",
      resultJson: { summary: "Private summary must be stripped" },
    });
    setPreloadedHeartbeatRunReadDecision(allowedRun, true);
    setPreloadedHeartbeatRunReadDecision(deniedRun, false);
    setPreloadedHeartbeatRunRedaction(allowedRun, {
      contextSnapshot: { paperclipSecretRedactions: null },
      credentialConnectionName: null,
    });
    setPreloadedHeartbeatRunRedaction(deniedRun, {
      contextSnapshot: { paperclipSecretRedactions: null },
      credentialConnectionName: null,
    });
    mockHeartbeatService.list.mockResolvedValue([allowedRun, deniedRun]);
    mockRunSecretRedactionRegistry.prepareRedactorForRuns.mockResolvedValue(
      makeMaskingRedactor("secret-alpha"),
    );

    const res = await request(createApp(boardActor))
      .get(`/api/companies/${companyId}/heartbeat-runs?summary=true&limit=200`)
      .expect(200);

    expect(mockHeartbeatService.list).toHaveBeenCalledWith(
      companyId,
      undefined,
      200,
      expect.objectContaining({ summary: true, boardReadCondition: readCondition }),
    );
    expect(mockGetHeartbeatRunReadDecisions).not.toHaveBeenCalled();
    expect(mockRunSecretRedactionRegistry.prepareRedactorForRuns).toHaveBeenCalledWith(
      companyId,
      [runIdA, runIdB],
      "user-1",
      expect.objectContaining({ preloadedRegistries: expect.any(Map) }),
    );
    expect(res.body).toHaveLength(2);
    expect(res.body[0].resultJson).toEqual({ summary: "Allowed summary with [REDACTED]" });
    expect(res.body[1].id).toBe(runIdB);
    expect(res.body[1].resultJson).toBeUndefined();
    expect(res.body[1].error).toBeUndefined();
  });

  it("short-circuits empty run lists without invoking read decisions, support checks, or redactor preparation", async () => {
    mockHeartbeatService.list.mockResolvedValue([]);

    const res = await request(createApp(boardActor))
      .get(`/api/companies/${companyId}/heartbeat-runs?summary=true&limit=200`)
      .expect(200);

    expect(res.body).toEqual([]);
    expect(mockGetHeartbeatRunReadDecisions).not.toHaveBeenCalled();
    expect(mockRunsHiddenFromSupportSession).not.toHaveBeenCalled();
    expect(mockRunSecretRedactionRegistry.prepareRedactorForRuns).not.toHaveBeenCalled();
    expect(mockRunSecretRedactionRegistry.redactForRuns).toHaveBeenCalledWith(companyId, [], "user-1");
  });

  it("falls back to getHeartbeatRunReadDecisions when issueReadSqlCondition rejects", async () => {
    mockIssueReadSqlCondition.mockRejectedValue(new Error("transient db disconnect"));
    const allowedRun = makeSummaryRun({
      id: runIdA,
      issueId: issueIdA,
      resultJson: { summary: "Allowed fallback summary" },
    });
    const deniedRun = makeSummaryRun({
      id: runIdB,
      issueId: issueIdB,
      error: "private fallback error",
      resultJson: { summary: "Private fallback summary" },
    });
    mockHeartbeatService.list.mockResolvedValue([allowedRun, deniedRun]);
    mockGetHeartbeatRunReadDecisions.mockResolvedValue([true, false]);

    const res = await request(createApp(boardActor))
      .get(`/api/companies/${companyId}/heartbeat-runs?summary=true&limit=200`)
      .expect(200);

    expect(mockHeartbeatService.list).toHaveBeenCalledWith(
      companyId,
      undefined,
      200,
      expect.not.objectContaining({ boardReadCondition: expect.anything() }),
    );
    expect(mockGetHeartbeatRunReadDecisions).toHaveBeenCalledTimes(1);
    expect(res.body).toHaveLength(2);
    expect(res.body[0].resultJson).toEqual({ summary: "Allowed fallback summary" });
    expect(res.body[1].id).toBe(runIdB);
    expect(res.body[1].redacted).toBe(true);
    expect(res.body[1].error).toBeUndefined();
    expect(res.body[1].resultJson).toBeUndefined();
  });

  it("fails closed on 403 company_scope:read before listing runs or preparing redaction", async () => {
    mockAccessService.decide.mockResolvedValue({ allowed: false });

    await request(createApp(boardActor))
      .get(`/api/companies/${companyId}/heartbeat-runs?summary=true&limit=200`)
      .expect(403);

    expect(mockHeartbeatService.list).not.toHaveBeenCalled();
    expect(mockGetHeartbeatRunReadDecisions).not.toHaveBeenCalled();
    expect(mockRunsHiddenFromSupportSession).not.toHaveBeenCalled();
    expect(mockRunSecretRedactionRegistry.prepareRedactorForRuns).not.toHaveBeenCalled();
    expect(mockRunSecretRedactionRegistry.redactForRuns).not.toHaveBeenCalled();
  });

  it("redacts runs hidden from support sessions even when read decisions allow them", async () => {
    const visibleRun = makeSummaryRun({
      id: runIdA,
      resultJson: { summary: "Visible run summary" },
    });
    const hiddenRun = makeSummaryRun({
      id: runIdB,
      error: "Google doc error detail",
      resultJson: { summary: "Google workspace summary" },
    });
    mockHeartbeatService.list.mockResolvedValue([visibleRun, hiddenRun]);
    mockGetHeartbeatRunReadDecisions.mockResolvedValue([true, true]);
    mockRunsHiddenFromSupportSession.mockResolvedValue(new Set([runIdB]));

    const res = await request(createApp(supportActor))
      .get(`/api/companies/${companyId}/heartbeat-runs?summary=true&limit=200`)
      .expect(200);

    expect(res.body).toHaveLength(2);
    expect(res.body[0].resultJson).toEqual({ summary: "Visible run summary" });
    expect(res.body[1].id).toBe(runIdB);
    expect(res.body[1].error).toBeUndefined();
    expect(res.body[1].resultJson).toBeUndefined();
  });

  it("strips _canRead from listRuns summary output and records preloaded read decisions", async () => {
    const mockDb = {
      execute: vi.fn(async () => [{ server_encoding: "UTF8" }]),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            orderBy: vi.fn(() => ({
              limit: vi.fn(async () => [
                {
                  id: runIdA,
                  companyId,
                  agentId,
                  scopeKind: "issue",
                  issueId: issueIdA,
                  status: "succeeded",
                  error: null,
                  contextSecretRedactions: null,
                  _canRead: true,
                },
                {
                  id: runIdB,
                  companyId,
                  agentId,
                  scopeKind: "issue",
                  issueId: issueIdB,
                  status: "succeeded",
                  error: null,
                  contextSecretRedactions: null,
                  _canRead: false,
                },
              ]),
            })),
          })),
        })),
      })),
    };

    const state = createHeartbeatRunState(mockDb as never);
    const rows = await state.listRuns(companyId, undefined, 200, {
      summary: true,
      boardReadCondition: sql<boolean>`true`,
    });

    expect(rows).toHaveLength(2);
    expect("_canRead" in rows[0]!).toBe(false);
    expect("_canRead" in rows[1]!).toBe(false);
    expect(readPreloadedHeartbeatRunReadDecisions(rows)).toEqual([true, false]);
  });
});

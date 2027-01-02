import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockActivityService = vi.hoisted(() => ({
  list: vi.fn(),
  listWithActorNames: vi.fn(),
  forIssue: vi.fn(),
  inputFactsForIssue: vi.fn(),
  runsForIssue: vi.fn(),
  issuesForRun: vi.fn(),
  create: vi.fn(),
  withActorNames: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  getRun: vi.fn(),
  getRunReadAccess: vi.fn(),
}));

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  getByIdentifier: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  decide: vi.fn(),
  canUser: vi.fn(),
}));

const mockAgentActionAuditService = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockIssueContextUsage = vi.hoisted(() => vi.fn());
const mockContextCompactionAvailability = vi.hoisted(() => vi.fn());

vi.mock("../services/activity.js", async (importOriginal) => ({
  normalizeIssueHistoryLimit: (await importOriginal<typeof import("../services/activity.js")>()).normalizeIssueHistoryLimit,
  activityService: () => mockActivityService,
  normalizeActivityLimit: (limit: number | undefined) => {
    if (!Number.isFinite(limit)) return 100;
    return Math.max(1, Math.min(500, Math.floor(limit ?? 100)));
  },
}));

vi.mock("../services/index.js", () => ({
  accessService: () => mockAccessService,
  issueService: () => mockIssueService,
  heartbeatService: () => mockHeartbeatService,
}));

vi.mock("../services/authorization.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/authorization.js")>();
  return {
    ...actual,
    issueReadSqlCondition: vi.fn(async () => ({}) as any),
  };
});

vi.mock("../services/agent-action-audit.js", () => ({
  agentActionAuditService: () => mockAgentActionAuditService,
}));

vi.mock("../services/issue-context-usage.js", () => ({
  issueContextUsage: (...args: unknown[]) => mockIssueContextUsage(...args),
}));

vi.mock("../services/context-compaction.js", () => ({
  contextCompactionService: () => ({
    availability: (...args: unknown[]) => mockContextCompactionAvailability(...args),
  }),
}));

async function createApp(
  actor: Record<string, unknown> = {
    type: "board",
    userId: "user-1",
    companyIds: ["company-1"],
    source: "session",
    isInstanceAdmin: false,
  },
  database: unknown = {},
) {
  vi.resetModules();
  const [{ errorHandler }, { activityRoutes }] = await Promise.all([
    import("../middleware/index.js") as Promise<typeof import("../middleware/index.js")>,
    import("../routes/activity.js") as Promise<typeof import("../routes/activity.js")>,
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      ...actor,
      companyIds: Array.isArray(actor.companyIds) ? [...actor.companyIds] : actor.companyIds,
    };
    next();
  });
  app.use("/api", activityRoutes(database as any));
  app.use(errorHandler);
  return app;
}

async function requestApp(
  app: express.Express,
  buildRequest: (baseUrl: string) => request.Test,
) {
  const { createServer } = await vi.importActual<typeof import("node:http")>("node:http");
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

describe("activity routes", () => {
  beforeEach(() => {
    for (const mock of Object.values(mockActivityService)) mock.mockReset();
    mockActivityService.withActorNames.mockImplementation(async (rows: unknown[]) => rows);
    for (const mock of Object.values(mockHeartbeatService)) mock.mockReset();
    mockHeartbeatService.getRun.mockImplementation(() => {
      throw new Error("Run issue links must use the narrow authorization read");
    });
    for (const mock of Object.values(mockIssueService)) mock.mockReset();
    mockAccessService.decide.mockReset();
    mockAccessService.canUser.mockReset();
    mockAgentActionAuditService.list.mockReset();
    mockIssueContextUsage.mockReset();
    mockContextCompactionAvailability.mockReset();
    mockAccessService.decide.mockResolvedValue({
      allowed: true,
      action: "company_scope:read",
      reason: "allow_test",
      explanation: "Allowed by test mock.",
    });
    mockAccessService.canUser.mockResolvedValue(false);
  });

  it("lets an agent read activity for an authorized issue", async () => {
    mockIssueService.getByIdentifier.mockResolvedValue({
      id: "issue-1", companyId: "company-1", projectId: null, parentId: null,
      assigneeAgentId: "agent-1", assigneeUserId: null, status: "done",
    });
    mockActivityService.forIssue.mockResolvedValue([{ action: "issue.recovery_action_resolved", actorType: "system" }]);
    const app = await createApp({ type: "agent", companyId: "company-1", agentId: "agent-1" });
    const res = await requestApp(app, baseUrl => request(baseUrl).get("/api/issues/TEST-1/activity"));
    expect(res.status).toBe(200);
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
      action: "issue:read", resource: expect.objectContaining({ companyId: "company-1", issueId: "issue-1" }),
    }));
    expect(mockActivityService.forIssue).toHaveBeenCalledWith("issue-1", { limit: 50, before: undefined }, "company-1");
    expect(res.body).toEqual([{ action: "issue.recovery_action_resolved", actorType: "system" }]);
  });

  it("reads bounded input facts with the same issue access checks", async () => {
    const commentId = "11111111-1111-4111-8111-111111111111";
    mockIssueService.getByIdentifier.mockResolvedValue({ id: "issue-1", companyId: "company-1" });
    mockActivityService.inputFactsForIssue.mockResolvedValue([{ action: "issue.queued_comment_steered" }]);
    const app = await createApp({ type: "agent", companyId: "company-1", agentId: "agent-1" });
    const res = await requestApp(app, baseUrl => request(baseUrl).get(`/api/issues/TEST-1/activity?view=comment-inputs&commentIds=${commentId}`));
    expect(res.status).toBe(200);
    expect(mockActivityService.inputFactsForIssue).toHaveBeenCalledWith("company-1", "issue-1", [commentId]);
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({ action: "issue:read" }));
    const invalid = await requestApp(app, baseUrl => request(baseUrl).get("/api/issues/TEST-1/activity?view=comment-inputs&commentIds=invalid"));
    expect(invalid.status).toBe(400);
    const oversized = await requestApp(app, baseUrl => request(baseUrl).get(`/api/issues/TEST-1/activity?view=comment-inputs&commentIds=${Array(101).fill(commentId).join(",")}`));
    expect(oversized.status).toBe(400);
    expect(mockActivityService.inputFactsForIssue).toHaveBeenCalledTimes(1);
  });

  it.each(["boundary", "company"])("denies agent activity reads outside the %s scope", async (kind) => {
    const issue = { id: "issue-1", companyId: kind === "company" ? "company-2" : "company-1" };
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.getByIdentifier.mockResolvedValue(issue);
    mockAccessService.decide.mockResolvedValue({ allowed: false });
    const app = await createApp({ type: "agent", companyId: "company-1", agentId: "agent-1" });
    const res = await requestApp(app, baseUrl => request(baseUrl).get("/api/issues/issue-1/activity"));
    expect(res.status).toBe(kind === "company" ? 404 : 403);
    expect(mockActivityService.forIssue).not.toHaveBeenCalled();
    const inputs = await requestApp(app, baseUrl => request(baseUrl).get("/api/issues/issue-1/activity?view=comment-inputs"));
    expect(inputs.status).toBe(kind === "company" ? 404 : 403);
    expect(mockActivityService.inputFactsForIssue).not.toHaveBeenCalled();
  });

  it("returns redacted all-actors rows to a basic company reader", async () => {
    mockAgentActionAuditService.list.mockResolvedValue({
      items: [{
        id: "activity-1",
        companyId: "company-1",
        actorType: "plugin",
        actorId: "plugin-1",
        action: "plugin.synced",
        entityType: "company",
        entityId: "company-1",
        agentId: "agent-1",
        runId: "run-1",
        responsibleUserId: "user-2",
        details: { privateAttribution: true },
        createdAt: "2026-08-04T00:00:00.000Z",
        entity: { issue: null, comment: null, document: null },
      }],
      nextCursor: null,
    });

    const app = await createApp();
    const res = await request(app)
      .get("/api/companies/company-1/audit/agent-actions?actorScope=all");

    expect(res.status).toBe(200);
    expect(mockAgentActionAuditService.list).toHaveBeenCalledWith({
      companyId: "company-1",
      dashboardUserId: "user-1",
      actorScope: "all",
      limit: 50,
    });
    expect(res.body.items[0]).toMatchObject({
      actorType: "plugin",
      actorId: "plugin-1",
      action: "plugin.synced",
      entityType: "company",
      entityId: "company-1",
      createdAt: "2026-08-04T00:00:00.000Z",
      agentId: null,
      runId: null,
      responsibleUserId: null,
      details: null,
    });
    expect(res.body.accessTier).toBe("basic");
  });

  it("rejects attribution filters for a basic all-actors reader", async () => {
    const app = await createApp();
    const res = await request(app)
      .get("/api/companies/company-1/audit/agent-actions?actorScope=all&runId=00000000-0000-4000-8000-000000000001");

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("audit:view_agent_actions");
    expect(mockAgentActionAuditService.list).not.toHaveBeenCalled();
  });

  it("keeps attribution for a permitted all-actors reader", async () => {
    mockAccessService.canUser.mockResolvedValue(true);
    mockAgentActionAuditService.list.mockResolvedValue({
      items: [{
        id: "activity-1",
        agentId: "agent-1",
        runId: "run-1",
        responsibleUserId: "user-2",
        details: { attribution: true },
      }],
      nextCursor: null,
    });

    const app = await createApp();
    const res = await request(app)
      .get("/api/companies/company-1/audit/agent-actions?actorScope=all&actorType=system");

    expect(res.status).toBe(200);
    expect(mockAgentActionAuditService.list).toHaveBeenCalledWith({
      companyId: "company-1",
      dashboardUserId: "user-1",
      actorScope: "all",
      actorType: "system",
      limit: 50,
    });
    expect(res.body.items[0]).toMatchObject({
      agentId: "agent-1",
      runId: "run-1",
      responsibleUserId: "user-2",
      details: { attribution: true },
    });
    expect(res.body.accessTier).toBe("full");
  });

  it("limits company activity lists by default", async () => {
    mockActivityService.listWithActorNames.mockResolvedValue([]);

    const app = await createApp();
    const res = await requestApp(app, (baseUrl) => request(baseUrl).get("/api/companies/company-1/activity"));

    expect(res.status).toBe(200);
    expect(mockActivityService.listWithActorNames).toHaveBeenCalledWith({
      companyId: "company-1",
      dashboardUserId: "user-1",
      agentId: undefined,
      entityType: undefined,
      entityId: undefined,
      limit: 100,
      readCondition: expect.anything(),
      skillCondition: expect.anything(),
    });
  });

  it("rejects malformed agentId filters on company activity lists", async () => {
    mockActivityService.listWithActorNames.mockResolvedValue([]);

    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl).get("/api/companies/company-1/activity?agentId=dc04285a-"),
    );

    expect(res.status).toBe(400);
    expect(mockActivityService.listWithActorNames).not.toHaveBeenCalled();
  });

  it("passes valid agentId filters to company activity lists", async () => {
    mockActivityService.listWithActorNames.mockResolvedValue([]);
    const agentId = "dc04285a-1b2c-4d3e-8f90-123456789abc";

    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl).get(`/api/companies/company-1/activity?agentId=${agentId}`),
    );

    expect(res.status).toBe(200);
    expect(mockActivityService.listWithActorNames).toHaveBeenCalledWith(expect.objectContaining({ agentId }));
  });

  it("caps requested company activity list limits", async () => {
    mockActivityService.listWithActorNames.mockResolvedValue([]);

    const app = await createApp();
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl).get("/api/companies/company-1/activity?limit=5000&entityType=issue"),
    );

    expect(res.status).toBe(200);
    expect(mockActivityService.listWithActorNames).toHaveBeenCalledWith({
      companyId: "company-1",
      dashboardUserId: "user-1",
      agentId: undefined,
      entityType: "issue",
      entityId: undefined,
      limit: 500,
      readCondition: expect.anything(),
      skillCondition: expect.anything(),
    });
  });

  it("denies unauthorized company_scope:read before computing issueReadSqlCondition or listing activity", async () => {
    mockAccessService.decide.mockResolvedValue({
      allowed: false,
      action: "company_scope:read",
      reason: "deny_test",
      explanation: "Denied by test mock.",
    });
    const app = await createApp();
    const { issueReadSqlCondition } = await import("../services/authorization.js");
    vi.mocked(issueReadSqlCondition).mockClear();

    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl).get("/api/companies/company-1/activity?limit=10"),
    );

    expect(res.status).toBe(403);
    expect(issueReadSqlCondition).not.toHaveBeenCalled();
    expect(mockActivityService.listWithActorNames).not.toHaveBeenCalled();
  });

  it("uses listWithActorNames and preserves actorName through record redaction without calling withActorNames", async () => {
    mockActivityService.listWithActorNames.mockResolvedValue([
      {
        id: "activity-1",
        companyId: "company-1",
        actorType: "agent",
        actorId: "11111111-1111-4111-8111-111111111111",
        actorName: "Morgan",
        action: "record.updated",
        entityType: "record",
        entityId: "22222222-2222-4222-8222-222222222222",
        agentId: null,
        runId: null,
        details: { secretField: "private", sourceIssueId: "33333333-3333-4333-8333-333333333333" },
        createdAt: "2026-08-04T00:00:00.000Z",
      },
    ]);

    const app = await createApp({
      type: "agent",
      companyId: "company-1",
      agentId: "agent-1",
      keyScope: { kind: "task_bridge" },
    });
    const res = await requestApp(app, (baseUrl) =>
      request(baseUrl).get("/api/companies/company-1/activity?limit=10"),
    );

    expect(res.status).toBe(200);
    expect(mockActivityService.listWithActorNames).toHaveBeenCalledWith(expect.objectContaining({
      companyId: "company-1",
      limit: 10,
    }));
    expect(mockActivityService.list).not.toHaveBeenCalled();
    expect(mockActivityService.withActorNames).not.toHaveBeenCalled();
    expect(res.body).toEqual([
      expect.objectContaining({
        id: "activity-1",
        actorName: "Morgan",
        details: { sourceIssueId: "33333333-3333-4333-8333-333333333333", redacted: true },
      }),
    ]);
  });

  it("resolves alphanumeric issue identifiers before loading runs", async () => {
    mockIssueService.getByIdentifier.mockResolvedValue({
      id: "issue-uuid-1",
      companyId: "company-1",
    });
    mockActivityService.runsForIssue.mockResolvedValue([
      {
        runId: "run-1",
        adapterType: "codex_local",
      },
    ]);

    const app = await createApp();
    const res = await requestApp(app, (baseUrl) => request(baseUrl).get("/api/issues/pc1a2-475/runs"));

    expect(res.status).toBe(200);
    expect(mockIssueService.getByIdentifier).toHaveBeenCalledWith("PC1A2-475");
    expect(mockIssueService.getById).not.toHaveBeenCalled();
    expect(mockActivityService.runsForIssue).toHaveBeenCalledWith("company-1", "issue-uuid-1", "user-1", { limit: undefined, before: undefined }, undefined, { skipLivenessBackfill: false });
    expect(res.body).toEqual([{ runId: "run-1", adapterType: "codex_local" }]);
  });

  it("validates bounded run IDs before using the authorized issue projection", async () => {
    const runId = "10000000-0000-4000-8000-000000000001";
    mockIssueService.getByIdentifier.mockResolvedValue({ id: "issue-uuid-1", companyId: "company-1" });
    mockActivityService.runsForIssue.mockResolvedValue([{ runId }]);
    const app = await createApp();
    const response = await requestApp(app, base => request(base).get(`/api/issues/PAP-1/runs?runIds=${runId}`));
    expect(response.status).toBe(200);
    expect(mockActivityService.runsForIssue).toHaveBeenCalledWith(
      "company-1",
      "issue-uuid-1",
      "user-1",
      undefined,
      [runId],
      { skipLivenessBackfill: true },
    );
    for (const ids of ["", "not-a-uuid", Array.from({ length: 101 }, () => runId).join(",")]) {
      const denied = await requestApp(app, base => request(base).get("/api/issues/PAP-1/runs").query({ runIds: ids }));
      expect(denied.status).toBe(400);
    }
  });

  it("passes bounded issue history query options while preserving the array response", async () => {
    mockIssueService.getByIdentifier.mockResolvedValue({ id: "issue-uuid-1", companyId: "company-1" });
    mockActivityService.forIssue.mockResolvedValue([{ id: "activity-1" }]);
    const cursor = "a4a0e55c-3865-43ed-a97c-f832210cc377";
    const app = await createApp();
    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .get(`/api/issues/pc1a2-475/activity?limit=1000&before=${cursor}`));

    expect(res.status).toBe(200);
    expect(mockActivityService.forIssue).toHaveBeenCalledWith("issue-uuid-1", { limit: 100, before: cursor }, "company-1");
    expect(Array.isArray(res.body)).toBe(true);
  });

  it("requires company access before creating activity events", async () => {
    const app = await createApp();
    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post("/api/companies/company-2/activity")
      .send({
        actorId: "user-1",
        action: "test.event",
        entityType: "issue",
        entityId: "issue-1",
      }));

    expect(res.status).toBe(403);
    expect(mockActivityService.create).not.toHaveBeenCalled();
  });

  it.each([
    { action: "plugin.enabled", entityType: "plugin" },
    { action: "plugin.disabled", entityType: "plugin" },
    { action: "PLUGIN.ENABLED", entityType: "issue" },
    { action: "custom.event", entityType: "PLUGIN" },
  ])("rejects direct board submission of reserved plugin activity ($action / $entityType)", async ({ action, entityType }) => {
    const app = await createApp();
    const res = await requestApp(app, (baseUrl) => request(baseUrl)
      .post("/api/companies/company-1/activity")
      .send({
        actorId: "user-1",
        action,
        entityType,
        entityId: "plugin-1",
      }));

    expect(res.status).toBe(403);
    expect(mockActivityService.create).not.toHaveBeenCalled();
  });

  it.each([null, { id: "issue-uuid-1", companyId: "company-2" }])(
    "does not start run reads or retries for a missing or cross-company task", async (issue) => {
      mockIssueService.getByIdentifier.mockResolvedValue(issue);
      const app = await createApp();
      const res = await request(app).get("/api/issues/TEST-1/runs");
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "Issue not found" });
      expect(mockActivityService.runsForIssue).not.toHaveBeenCalled();
    },
  );

  it("does not start run reads or retries when task read authorization is denied", async () => {
    mockIssueService.getByIdentifier.mockResolvedValue({ id: "issue-uuid-1", companyId: "company-1" });
    mockAccessService.decide.mockResolvedValue({ allowed: false, reason: "denied", explanation: "Denied by test policy." });
    const app = await createApp();
    const res = await request(app).get("/api/issues/TEST-1/runs");
    expect(res.status).toBe(403);
    expect(mockActivityService.runsForIssue).not.toHaveBeenCalled();
  });

  it("passes task read filtering when listing links for a readable company run", async () => {
    mockHeartbeatService.getRunReadAccess.mockResolvedValue({
      id: "run-1", companyId: "company-1", scopeKind: "company", issueId: null,
    });
    mockActivityService.issuesForRun.mockResolvedValue([{ issueId: "public-issue", title: "Visible task" }]);
    const app = await createApp({ type: "agent", companyId: "company-1", agentId: "agent-1" });
    const res = await requestApp(app, baseUrl => request(baseUrl).get("/api/heartbeat-runs/run-1/issues"));
    expect(res.status).toBe(200);
    expect(mockHeartbeatService.getRunReadAccess).toHaveBeenCalledWith("run-1");
    expect(mockHeartbeatService.getRun).not.toHaveBeenCalled();
    const { issueReadSqlCondition } = await import("../services/authorization.js");
    expect(issueReadSqlCondition).toHaveBeenCalledWith({}, expect.objectContaining({
      type: "agent", companyId: "company-1", agentId: "agent-1",
    }));
    expect(mockActivityService.issuesForRun).toHaveBeenCalledWith("run-1", {}, { companyId: "company-1", issueId: null });
    expect(res.body).toEqual([{ issueId: "public-issue", title: "Visible task" }]);
  });

  it("returns 200 [] (not 404) when listing issues for another company's run, preserving API contract and the cross-tenant oracle", async () => {
    mockHeartbeatService.getRunReadAccess.mockResolvedValue({
      id: "run-2",
      companyId: "company-2",
    });

    const app = await createApp();
    const res = await requestApp(app, (baseUrl) => request(baseUrl).get("/api/heartbeat-runs/run-2/issues"));

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    expect(mockActivityService.issuesForRun).not.toHaveBeenCalled();
  });

  it("returns 200 [] (not 404) for a non-existent heartbeat run, matching the cross-tenant response", async () => {
    mockHeartbeatService.getRunReadAccess.mockResolvedValue(null);

    const app = await createApp();
    const res = await requestApp(app, (baseUrl) => request(baseUrl).get("/api/heartbeat-runs/missing-run/issues"));

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    expect(mockActivityService.issuesForRun).not.toHaveBeenCalled();
  });

  it("rejects anonymous heartbeat run issue lookups before run existence checks", async () => {
    const app = await createApp({ type: "none", source: "none" });
    const res = await requestApp(app, (baseUrl) => request(baseUrl).get("/api/heartbeat-runs/missing-run/issues"));

    expect(res.status).toBe(401);
    expect(mockHeartbeatService.getRun).not.toHaveBeenCalled();
    expect(mockHeartbeatService.getRunReadAccess).not.toHaveBeenCalled();
    expect(mockActivityService.issuesForRun).not.toHaveBeenCalled();
  });

  it.each([true, false])("preserves issue-scoped run authorization when read permission is %s", async (allowed) => {
    mockHeartbeatService.getRunReadAccess.mockResolvedValue({
      id: "run-1", companyId: "company-1", scopeKind: "issue", issueId: "issue-private",
    });
    mockAccessService.decide.mockImplementation(async ({ action }) => ({
      allowed: action === "issue:read" ? allowed : true,
    }));
    mockActivityService.issuesForRun.mockResolvedValue([{ issueId: "visible-issue" }]);
    const db = {
      select: () => ({ from: () => ({ where: async () => [{ id: "issue-private" }] }) }),
    };
    const app = await createApp({ type: "agent", companyId: "company-1", agentId: "agent-1" }, db);
    const res = await requestApp(app, baseUrl => request(baseUrl).get("/api/heartbeat-runs/run-1/issues"));
    expect(res.status).toBe(200);
    expect(res.body).toEqual(allowed ? [{ issueId: "visible-issue" }] : []);
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
      action: "issue:read", resource: expect.objectContaining({ companyId: "company-1", issueId: "issue-private" }),
    }));
    expect(mockHeartbeatService.getRunReadAccess).toHaveBeenCalledWith("run-1");
    expect(mockHeartbeatService.getRun).not.toHaveBeenCalled();
    expect(mockActivityService.issuesForRun).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });

  it("does not read issue links for a run without a trusted issue binding", async () => {
    mockHeartbeatService.getRunReadAccess.mockResolvedValue({
      id: "run-1", companyId: "company-1", scopeKind: "issue", issueId: null,
    });
    const app = await createApp();
    const res = await requestApp(app, baseUrl => request(baseUrl).get("/api/heartbeat-runs/run-1/issues"));
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    expect(mockActivityService.issuesForRun).not.toHaveBeenCalled();
    expect(mockHeartbeatService.getRun).not.toHaveBeenCalled();
  });

  it("overlaps context usage and compaction availability reads for assigned issues", async () => {
    mockIssueService.getByIdentifier.mockResolvedValue({
      id: "issue-uuid-1",
      companyId: "company-1",
      assigneeAgentId: "agent-1",
      status: "in_progress",
    });

    let resolveUsage!: (value: unknown) => void;
    let resolveCompaction!: (value: unknown) => void;
    const events: string[] = [];

    mockIssueContextUsage.mockImplementation(() => {
      events.push("usage:start");
      return new Promise((resolve) => {
        resolveUsage = resolve;
      });
    });
    mockContextCompactionAvailability.mockImplementation(() => {
      events.push("compaction:start");
      return new Promise((resolve) => {
        resolveCompaction = resolve;
      });
    });

    const app = await createApp();
    const reqPromise = requestApp(app, (baseUrl) => request(baseUrl).get("/api/issues/TEST-1/context-usage"));

    await vi.waitFor(() => {
      expect(events).toEqual(["usage:start", "compaction:start"]);
    });

    const usagePayload = {
      runId: "run-1",
      agentId: "agent-1",
      sessionId: "session-1",
      usedTokens: 12_000,
      windowTokens: 200_000,
      observedAt: "2026-11-05T10:00:00.000Z",
      totals: { inputTokens: 10_000, cachedInputTokens: 2_000, outputTokens: 500 },
      costUsd: null,
      compactions: 0,
    };
    const compactionPayload = { status: "available", reasonCode: null, reason: null };
    resolveUsage(usagePayload);
    resolveCompaction(compactionPayload);

    const res = await reqPromise;
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ...usagePayload, compaction: compactionPayload });
  });

  it("returns null without querying usage or compaction when the issue is unassigned", async () => {
    mockIssueService.getByIdentifier.mockResolvedValue({
      id: "issue-uuid-1",
      companyId: "company-1",
      assigneeAgentId: null,
      status: "todo",
    });

    const app = await createApp();
    const res = await requestApp(app, (baseUrl) => request(baseUrl).get("/api/issues/TEST-1/context-usage"));

    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
    expect(mockIssueContextUsage).not.toHaveBeenCalled();
    expect(mockContextCompactionAvailability).not.toHaveBeenCalled();
  });
});

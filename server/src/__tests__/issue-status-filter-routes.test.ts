import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";

const mockIssueService = vi.hoisted(() => ({
  list: vi.fn(),
  count: vi.fn(),
  clearExecutionRunIfTerminal: vi.fn(),
  clearCheckoutRunIfTerminal: vi.fn(),
  addStopRelayCommentIfNeeded: vi.fn(),
  archiveInbox: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  decide: vi.fn(),
  canUser: vi.fn(),
  hasPermission: vi.fn(),
}));

const mockInstanceSettingsService = vi.hoisted(() => ({
  get: vi.fn(async () => ({
    id: "instance-settings-1",
    general: { censorUsernameInLogs: false, feedbackDataSharingPreference: "prompt" },
  })),
  listCompanyIds: vi.fn(async () => ["company-1"]),
}));

const mockDb = vi.hoisted(() => {
  const q: any = {};
  q.select = vi.fn(() => q);
  q.from = vi.fn(() => q);
  q.innerJoin = vi.fn(() => q);
  q.leftJoin = vi.fn(() => q);
  q.where = vi.fn(() => q);
  q.orderBy = vi.fn(() => q);
  q.limit = vi.fn(() => q);
  q.offset = vi.fn(() => q);
  q.then = (resolve: (rows: unknown[]) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve([]).then(resolve, reject);
  q.execute = vi.fn(async () => []);
  q.transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn(q));
  return q;
});

vi.mock("../services/index.js", async (importActual) => {
  const actual = await importActual<typeof import("../services/index.js")>();
  return {
    ...actual,
    issueService: () => mockIssueService,
    companyService: () => ({ getById: vi.fn(async () => ({ id: "company-1", name: "Test" })) }),
    accessService: () => mockAccessService,
    agentService: () => ({ getById: vi.fn() }),
    heartbeatService: () => ({
      wakeup: vi.fn(async () => undefined),
      reportRunActivity: vi.fn(async () => undefined),
      cancelRun: vi.fn(async () => undefined),
    }),
    instanceSettingsService: () => mockInstanceSettingsService,
    issueApprovalService: () => ({}),
    issueRecoveryActionService: () => ({
      listActiveForIssues: vi.fn(async () => new Map()),
    }),
    issueReferenceService: () => ({
      syncIssue: vi.fn(async () => undefined),
      syncComment: vi.fn(async () => undefined),
      syncDocument: vi.fn(async () => undefined),
      emptySummary: vi.fn(() => ({ outbound: [], inbound: [] })),
      listIssueReferenceSummary: vi.fn(async () => ({ outbound: [], inbound: [] })),
      deleteDocumentSource: vi.fn(async () => undefined),
      diffIssueReferenceSummary: vi.fn(() => ({
        addedReferencedIssues: [],
        removedReferencedIssues: [],
        currentReferencedIssues: [],
      })),
    }),
    issueThreadInteractionService: () => ({}),
    inboxAgentPolicyService: () => ({}),
    documentService: () => ({
      getIssueDocumentPayload: vi.fn(async () => ({})),
      getIssueDocumentByKey: vi.fn(async () => null),
    }),
    documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
    goalService: () => ({ getById: vi.fn(), getDefaultCompanyGoal: vi.fn() }),
    projectService: () => ({ getById: vi.fn(), listByIds: vi.fn(async () => []) }),
    workProductService: () => ({ listForIssue: vi.fn(async () => []) }),
    feedbackService: () => ({
      listIssueVotesForUser: vi.fn(async () => []),
      saveIssueVote: vi.fn(async () => ({ vote: null })),
    }),
    environmentService: () => ({}),
    executionWorkspaceService: () => ({ getById: vi.fn() }),
    routineService: () => ({ syncRunStatusForIssue: vi.fn(async () => undefined) }),
    companySkillService: () => ({ completeTestRunForIssue: vi.fn(async () => null) }),
    logActivity: vi.fn(async () => undefined),
    publishActivity: vi.fn(async () => undefined),
  };
});

const createApp = () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      userId: "local-board",
      companyIds: ["company-1"],
      source: "local_implicit",
      isInstanceAdmin: true,
    };
    next();
  });
  app.use("/api", issueRoutes(mockDb as any, {} as any));
  app.use(errorHandler);
  return app;
};

const app = createApp();

beforeEach(() => {
  vi.clearAllMocks();
  mockAccessService.decide.mockResolvedValue({
    allowed: true,
    action: "company_scope:read",
    reason: "allow_test",
    explanation: "Allowed by test mock.",
  });
  mockIssueService.count.mockResolvedValue(0);
  mockIssueService.list.mockResolvedValue([]);
});

const endpoints = [
  {
    name: "count",
    path: "/api/companies/company-1/issues/count",
    baseQuery: { attention: "blocked" },
    service: mockIssueService.count,
  },
  {
    name: "list",
    path: "/api/companies/company-1/issues",
    baseQuery: {},
    service: mockIssueService.list,
  },
] as const;

const invalidQueries = [
  ["an unknown status", { status: "not_a_real_status" }],
  ["an unknown status in an array", { status: ["todo", "xyzzy"] }],
  ["an unknown status in a CSV string", { status: "done,not_real" }],
  ["monitoring as a status", { status: "monitoring" }],
  ["an unknown display status", { displayStatus: "bogus" }],
  ["an unknown display status next to monitoring", { displayStatus: ["monitoring", "bogus"] }],
] as const;

const validQueries = [
  ["statuses in an array and CSV", { status: ["todo", "done,in_review"] }],
  ["display status monitoring", { displayStatus: "monitoring" }],
  ["display status monitoring with a status", { status: "todo", displayStatus: "monitoring" }],
] as const;

describe.each(endpoints)("GET $path – status filters", ({ path, baseQuery, service }) => {
  const get = (query: Record<string, string | readonly string[]>) =>
    request(app).get(path).query({ ...baseQuery, ...query });

  const capturedFilters = () => service.mock.calls[0]?.[1] as Record<string, unknown> | undefined;

  it.each(invalidQueries)("returns 400 for %s", async (_case, query) => {
    const res = await get(query);
    expect(res.status).toBe(400);
  });

  it.each(invalidQueries)("does not call the service for %s", async (_case, query) => {
    await get(query);
    expect(service).not.toHaveBeenCalled();
  });

  it.each(validQueries)("returns 200 for %s", async (_case, query) => {
    const res = await get(query);
    expect(res.status).toBe(200);
  });

  it("passes valid statuses to the service as a parsed array", async () => {
    await get({ status: ["todo", "done,in_review"] });
    expect(capturedFilters()?.status).toEqual(["todo", "done", "in_review"]);
  });

  it("passes valid display statuses to the service as a parsed array", async () => {
    await get({ status: "todo", displayStatus: "monitoring,blocked" });
    expect(capturedFilters()?.displayStatus).toEqual(["monitoring", "blocked"]);
  });
});

import express from "express";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const parentUuid = "11111111-1111-4111-8111-111111111111";
const parentIdentifier = "PAP-4382";

const mockIssueService = vi.hoisted(() => ({
  list: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
  count: vi.fn(async () => 0),
  getByIdentifier: vi.fn(async () => null),
}));

const mockAccessDecide = vi.hoisted(() => vi.fn(async (_input?: unknown) => ({ allowed: true }) as { allowed: boolean; reason?: string }));

vi.mock("../services/index.js", () => ({
  accessService: () => ({
    canUser: vi.fn(async () => true),
    decide: mockAccessDecide,
    hasPermission: vi.fn(async () => true),
  }),
  agentService: () => ({ getById: vi.fn(async () => null) }),
  companyService: () => ({
    getById: vi.fn(async () => ({ id: "company-1", attachmentMaxBytes: 10 * 1024 * 1024 })),
  }),
  companySkillService: () => ({
    completeTestRunForIssue: vi.fn(async () => null),
    markTestRunRunning: vi.fn(async () => undefined),
  }),
  documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
  documentService: () => ({ getIssueDocumentPayload: vi.fn(async () => ({})) }),
  executionWorkspaceService: () => ({ getById: vi.fn(async () => null) }),
  feedbackService: () => ({ listIssueVotesForUser: vi.fn(async () => []) }),
  goalService: () => ({
    getById: vi.fn(async () => null),
    getDefaultCompanyGoal: vi.fn(async () => null),
  }),
  heartbeatService: () => ({
    wakeup: vi.fn(async () => undefined),
    reportRunActivity: vi.fn(async () => undefined),
  }),
  getIssueContinuationSummaryDocument: vi.fn(async () => null),
  instanceSettingsService: () => ({
    get: vi.fn(async () => ({
      id: "instance-settings-1",
      general: { censorUsernameInLogs: false, feedbackDataSharingPreference: "prompt" },
    })),
    listCompanyIds: vi.fn(async () => ["company-1"]),
  }),
  issueApprovalService: () => ({}),
  issueRecoveryActionService: () => ({
    getActiveForIssue: vi.fn(async () => null),
    listActiveForIssues: vi.fn(async () => new Map()),
  }),
  issueReferenceService: () => ({
    deleteDocumentSource: async () => undefined,
    diffIssueReferenceSummary: () => ({
      addedReferencedIssues: [],
      removedReferencedIssues: [],
      currentReferencedIssues: [],
    }),
    emptySummary: () => ({ outbound: [], inbound: [] }),
    listIssueReferenceSummary: async () => ({ outbound: [], inbound: [] }),
    syncComment: async () => undefined,
    syncDocument: async () => undefined,
    syncIssue: async () => undefined,
  }),
  issueThreadInteractionService: () => ({
    listForIssue: vi.fn(async () => []),
    expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
    expireStaleRequestConfirmationsForIssueDocument: vi.fn(async () => []),
  }),
  issueService: () => mockIssueService,
  logActivity: vi.fn(async () => undefined),
  projectService: () => ({
    getById: vi.fn(async () => null),
    listByIds: vi.fn(async () => []),
  }),
  routineService: () => ({ syncRunStatusForIssue: vi.fn(async () => undefined) }),
  workProductService: () => ({ listForIssue: vi.fn(async () => []) }),
  ISSUE_LIST_DEFAULT_LIMIT: 50,
  ISSUE_LIST_MAX_LIMIT: 200,
  clampIssueListLimit: (n: number) => Math.min(Math.max(n, 1), 200),
}));

async function createApp() {
  const { issueRoutes } = await vi.importActual<typeof import("../routes/issues.js")>("../routes/issues.js");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { actor: Record<string, unknown> }).actor = {
      type: "board",
      userId: "local-board",
      companyIds: ["company-1"],
      source: "local_implicit",
      isInstanceAdmin: false,
    };
    next();
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app.use("/api", issueRoutes({} as any, {} as any));
  return app;
}

describe("GET /api/companies/:companyId/issues — parentId / descendantOf resolution", () => {
  // The route module graph is large: load it once so the first test does not
  // spend its timeout on the import.
  beforeAll(async () => {
    await vi.importActual("../routes/issues.js");
  }, 120_000);

  beforeEach(() => {
    vi.clearAllMocks();
    mockIssueService.list.mockResolvedValue([]);
    mockIssueService.count.mockResolvedValue(0);
    mockIssueService.getByIdentifier.mockResolvedValue(null);
    mockAccessDecide.mockResolvedValue({ allowed: true });
  });

  it("passes a UUID parentId straight to the service without consulting getByIdentifier", async () => {
    const app = await createApp();
    const res = await request(app)
      .get("/api/companies/company-1/issues")
      .query({ parentId: parentUuid });

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    expect(mockIssueService.getByIdentifier).not.toHaveBeenCalled();
    expect(mockIssueService.list.mock.calls[0]?.slice(0, 2)).toEqual([
      "company-1",
      expect.objectContaining({ parentId: parentUuid }),
    ]);
  });

  it("resolves an identifier parentId to a UUID before calling the service", async () => {
    mockIssueService.getByIdentifier.mockResolvedValueOnce(
      { id: parentUuid, identifier: parentIdentifier, companyId: "company-1" } as unknown as Awaited<
        ReturnType<(typeof mockIssueService)["getByIdentifier"]>
      >,
    );

    const app = await createApp();
    const res = await request(app)
      .get("/api/companies/company-1/issues")
      .query({ parentId: parentIdentifier });

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    expect(mockIssueService.getByIdentifier).toHaveBeenCalledWith(parentIdentifier);
    expect(mockIssueService.list.mock.calls[0]?.slice(0, 2)).toEqual([
      "company-1",
      expect.objectContaining({ parentId: parentUuid }),
    ]);
  });

  it("returns 404 with parent_not_found when an identifier parentId does not resolve", async () => {
    mockIssueService.getByIdentifier.mockResolvedValueOnce(null);

    const app = await createApp();
    const res = await request(app)
      .get("/api/companies/company-1/issues")
      .query({ parentId: "PAP-99999999" });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "parent_not_found", identifier: "PAP-99999999" });
    expect(mockIssueService.list).not.toHaveBeenCalled();
  });

  it("returns the same 404 for an identifier the caller cannot read", async () => {
    mockIssueService.getByIdentifier.mockResolvedValueOnce(
      { id: parentUuid, identifier: parentIdentifier, companyId: "company-1" } as unknown as Awaited<
        ReturnType<(typeof mockIssueService)["getByIdentifier"]>
      >,
    );
    mockAccessDecide.mockImplementation(async (input: unknown) =>
      (input as { action?: string }).action === "issue:read"
        && (input as { resource?: { issueId?: string } }).resource?.issueId === parentUuid
        ? { allowed: false, reason: "deny_issue_private" }
        : { allowed: true });

    const app = await createApp();
    const res = await request(app)
      .get("/api/companies/company-1/issues")
      .query({ parentId: parentIdentifier });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "parent_not_found", identifier: parentIdentifier });
    expect(mockIssueService.list).not.toHaveBeenCalled();
  });

  it("leaves a value that is neither a UUID nor an identifier to the UUID validation", async () => {
    const app = await createApp();
    const res = await request(app)
      .get("/api/companies/company-1/issues")
      .query({ parentId: "  not-a-uuid-or-identifier  " });

    expect(res.status).toBe(422);
    expect(res.body).toEqual({ error: "parentId must be a UUID" });
    expect(mockIssueService.getByIdentifier).not.toHaveBeenCalled();
    expect(mockIssueService.list).not.toHaveBeenCalled();
  });

  it("returns 404 when the identifier belongs to another company", async () => {
    mockIssueService.getByIdentifier.mockResolvedValueOnce(
      { id: parentUuid, identifier: parentIdentifier, companyId: "company-2" } as unknown as Awaited<
        ReturnType<(typeof mockIssueService)["getByIdentifier"]>
      >,
    );

    const app = await createApp();
    const res = await request(app)
      .get("/api/companies/company-1/issues")
      .query({ parentId: parentIdentifier });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "parent_not_found", identifier: parentIdentifier });
    expect(mockIssueService.list).not.toHaveBeenCalled();
  });

  it("resolves an identifier descendantOf to a UUID before calling the service", async () => {
    mockIssueService.getByIdentifier.mockResolvedValueOnce(
      { id: parentUuid, identifier: parentIdentifier, companyId: "company-1" } as unknown as Awaited<
        ReturnType<(typeof mockIssueService)["getByIdentifier"]>
      >,
    );

    const app = await createApp();
    const res = await request(app)
      .get("/api/companies/company-1/issues")
      .query({ descendantOf: parentIdentifier });

    expect(res.status).toBe(200);
    expect(mockIssueService.getByIdentifier).toHaveBeenCalledWith(parentIdentifier);
    expect(mockIssueService.list.mock.calls[0]?.slice(0, 2)).toEqual([
      "company-1",
      expect.objectContaining({ descendantOf: parentUuid }),
    ]);
  });

  it("returns 404 with descendant_not_found when an identifier descendantOf does not resolve", async () => {
    mockIssueService.getByIdentifier.mockResolvedValueOnce(null);

    const app = await createApp();
    const res = await request(app)
      .get("/api/companies/company-1/issues")
      .query({ descendantOf: "PAP-99999999" });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "descendant_not_found", identifier: "PAP-99999999" });
    expect(mockIssueService.list).not.toHaveBeenCalled();
  });

  it("applies the same resolution to GET /issues/count", async () => {
    mockIssueService.getByIdentifier.mockResolvedValueOnce(
      { id: parentUuid, identifier: parentIdentifier, companyId: "company-1" } as unknown as Awaited<
        ReturnType<(typeof mockIssueService)["getByIdentifier"]>
      >,
    );

    const app = await createApp();
    const res = await request(app)
      .get("/api/companies/company-1/issues/count")
      .query({ attention: "blocked", parentId: parentIdentifier });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ count: 0 });
    expect(mockIssueService.getByIdentifier).toHaveBeenCalledWith(parentIdentifier);
    expect(mockIssueService.count).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({ parentId: parentUuid }),
    );
  });

  it("resolves an identifier passed as parentIssueId", async () => {
    mockIssueService.getByIdentifier.mockResolvedValueOnce(
      { id: parentUuid, identifier: parentIdentifier, companyId: "company-1" } as unknown as Awaited<
        ReturnType<(typeof mockIssueService)["getByIdentifier"]>
      >,
    );

    const app = await createApp();
    const res = await request(app)
      .get("/api/companies/company-1/issues")
      .query({ parentIssueId: parentIdentifier });

    expect(res.status).toBe(200);
    expect(mockIssueService.list.mock.calls[0]?.slice(0, 2)).toEqual([
      "company-1",
      expect.objectContaining({ parentId: parentUuid }),
    ]);
  });
});

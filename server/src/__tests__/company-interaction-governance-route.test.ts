import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { companyRoutes } from "../routes/companies.js";

const mockCompanyService = vi.hoisted(() => ({
  list: vi.fn(),
  stats: vi.fn(),
  getById: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  archive: vi.fn(),
  remove: vi.fn(),
}));

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  ensureMembership: vi.fn(),
  getMembership: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  accessService: () => mockAccessService,
  agentService: () => mockAgentService,
  budgetService: () => ({ upsertPolicy: vi.fn() }),
  companyArtifactsService: () => ({ list: vi.fn() }),
  companyPortabilityService: () => ({
    exportBundle: vi.fn(),
    previewExport: vi.fn(),
    previewImport: vi.fn(),
    importBundle: vi.fn(),
  }),
  companyService: () => mockCompanyService,
  feedbackService: () => ({
    listIssueVotesForUser: vi.fn(),
    listFeedbackTraces: vi.fn(),
    getFeedbackTraceById: vi.fn(),
    saveIssueVote: vi.fn(),
  }),
  instanceSettingsService: () => ({
    getExperimental: vi.fn(),
  }),
  logActivity: mockLogActivity,
}));

function createCompany() {
  const now = new Date("2026-12-19T00:00:00.000Z");
  return {
    id: "company-1",
    name: "Paperclip",
    description: null,
    status: "active",
    issuePrefix: "PAP",
    issueCounter: 1,
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    defaultDecisionOwnerUserId: null,
    budgetOwnerUserId: null,
    requireBoardApprovalForNewAgents: false,
    interactionResolverGovernance: {},
    createdAt: now,
    updatedAt: now,
  };
}

function createApp(actor: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api/companies", companyRoutes({} as any));
  app.use(errorHandler);
  return app;
}

const BOARD = { type: "board", userId: "user-1", source: "local_implicit" };

describe("PATCH /api/companies/:companyId interactionResolverGovernance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCompanyService.getById.mockResolvedValue(createCompany());
  });

  it("saves connection_intent resolver cap without a 400 validation error", async () => {
    const governance = {
      connection_intent: { cap: "human_only" },
    };
    mockCompanyService.update.mockResolvedValue({
      ...createCompany(),
      interactionResolverGovernance: governance,
    });
    const app = createApp(BOARD);

    const res = await request(app)
      .patch("/api/companies/company-1")
      .send({ interactionResolverGovernance: governance });

    expect(res.status).toBe(200);
    expect(res.body.interactionResolverGovernance).toEqual(governance);
    expect(mockCompanyService.update).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({ interactionResolverGovernance: governance }),
      expect.objectContaining({ actorId: "user-1", actorType: "user" }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "company.updated",
        entityId: "company-1",
        details: { interactionResolverGovernance: governance },
      }),
    );
  });
});

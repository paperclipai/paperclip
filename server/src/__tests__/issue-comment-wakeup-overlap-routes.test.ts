import express from "express";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../services/claude-code-version-failure.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/claude-code-version-failure.js")>()),
  readTaskClaudeCodeRetryBlock: vi.fn(async () => undefined),
}));

const mockLogActivity = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../services/activity-log.js", () => ({
  logActivity: mockLogActivity,
  publishActivity: vi.fn(),
}));

vi.mock("../services/fast-responses.js", () => ({
  enqueueFastResponse: vi.fn(async () => undefined),
}));

const ASSIGNEE_AGENT_ID = "11111111-1111-4111-8111-111111111111";

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  getByIdentifier: vi.fn(),
  getByIdForUpdate: vi.fn(),
  update: vi.fn(),
  addComment: vi.fn(),
  findMentionedAgents: vi.fn(),
  getRelationSummaries: vi.fn(),
  getDependencyReadiness: vi.fn(),
  listWakeableBlockedDependents: vi.fn(),
  getWakeableParentAfterChildCompletion: vi.fn(),
  getCurrentScheduledRetry: vi.fn(),
  listReviewAttention: vi.fn(),
}));

const mockSyncComment = vi.hoisted(() => vi.fn<() => Promise<void>>(async () => undefined));
const mockExternalSyncComment = vi.hoisted(() => vi.fn<() => Promise<void>>(async () => undefined));
const mockPauseGate = vi.hoisted(() => vi.fn(async (): Promise<Record<string, unknown> | null> => null));
const mockExecutionBlocker = vi.hoisted(() => vi.fn(async (): Promise<Record<string, unknown> | null> => null));
vi.mock("../services/execution-blocker.js", () => ({ getExecutionBlocker: mockExecutionBlocker }));

const mockAccessDecide = vi.hoisted(() =>
  vi.fn(async (input: { action?: string }) => ({
    allowed: true,
    action: input.action,
    reason: "allow_explicit_grant",
    explanation: "Allowed by test grant.",
  })),
);

const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(async () => ({ id: "run-1" })),
  reportRunActivity: vi.fn(async () => undefined),
  getRun: vi.fn(async () => null),
  getActiveRunForAgent: vi.fn(async () => null),
  getQueuedAssignmentRunForIssue: vi.fn(async () => null),
  cancelRun: vi.fn(async () => null),
}));

const mockIssueThreadInteractionService = vi.hoisted(() => ({
  expirePendingInteractionsForTerminalIssue: vi.fn(async () => []),
  expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
  expireStaleRequestConfirmationsForIssueDocument: vi.fn(async () => []),
}));

const mockRunnerGoalService = vi.hoisted(() => ({
  projection: vi.fn(async () => null),
  act: vi.fn(),
}));

vi.mock("../services/runner-goals.js", () => ({
  runnerGoalService: () => mockRunnerGoalService,
  RunnerGoalActionError: class RunnerGoalActionError extends Error {},
  RunnerGoalConflictError: class RunnerGoalConflictError extends Error {},
}));

const createServicesMock = vi.hoisted(() => () => ({
  companyService: () => ({
    getById: vi.fn(async () => ({ id: "company-1" })),
  }),
  accessService: () => ({
    canUser: vi.fn(async () => true),
    decide: mockAccessDecide,
    hasPermission: vi.fn(async () => true),
  }),
  agentService: () => ({
    getById: vi.fn(async () => null),
    resolveByReference: vi.fn(async (_companyId: string, raw: string) => ({
      ambiguous: false,
      agent: { id: raw },
    })),
  }),
  companySkillService: () => ({
    completeTestRunForIssue: vi.fn(async () => null),
  }),
  documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
  documentService: () => ({}),
  executionWorkspaceService: () => ({}),
  feedbackService: () => ({
    listIssueVotesForUser: vi.fn(async () => []),
    saveIssueVote: vi.fn(async () => ({ vote: null, consentEnabledNow: false, sharingEnabled: false })),
  }),
  goalService: () => ({}),
  heartbeatService: () => mockHeartbeatService,
  instanceSettingsService: () => ({
    get: vi.fn(async () => ({
      id: "instance-settings-1",
      general: {
        censorUsernameInLogs: false,
        feedbackDataSharingPreference: "prompt",
      },
    })),
    listCompanyIds: vi.fn(async () => ["company-1"]),
  }),
  issueApprovalService: () => ({}),
  issueReferenceService: () => ({
    deleteDocumentSource: async () => undefined,
    diffIssueReferenceSummary: () => ({
      addedReferencedIssues: [],
      removedReferencedIssues: [],
      currentReferencedIssues: [],
    }),
    emptySummary: () => ({ outbound: [], inbound: [] }),
    listIssueReferenceSummary: async () => ({ outbound: [], inbound: [] }),
    syncComment: mockSyncComment,
    syncDocument: async () => undefined,
    syncIssue: async () => undefined,
  }),
  issueRecoveryActionService: () => ({
    getActiveForIssue: vi.fn(async () => null),
    listActiveForIssues: vi.fn(async () => new Map()),
  }),
  issueTreeControlService: () => ({ getActivePauseHoldGate: mockPauseGate }),
  issueService: () => mockIssueService,
  issueThreadInteractionService: () => mockIssueThreadInteractionService,
  logActivity: mockLogActivity,
  projectService: () => ({}),
  questionResponseDeliveryService: () => ({
    deliver: vi.fn(async () => undefined),
  }),
  routineService: () => ({
    syncRunStatusForIssue: vi.fn(async () => undefined),
  }),
  workProductService: () => ({}),
}));
vi.mock("../services/index.js", createServicesMock);

function registerModuleMocks() {
  vi.doMock("../services/external-objects.js", () => ({
    externalObjectService: () => ({
      syncCommentSafely: mockExternalSyncComment,
      syncIssueSafely: vi.fn(async () => undefined),
    }),
  }));
  vi.doMock("../services/index.js", createServicesMock);
}

async function loadAppModules() {
  return Promise.all([
    vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
    vi.importActual<typeof import("../routes/issues.js")>("../routes/issues.js"),
  ]);
}

async function createApp(
  actorCompanyIds: string[] = ["company-1"],
  actorSource: "local_implicit" | "session" = "local_implicit",
) {
  const [{ errorHandler }, { issueRoutes }] = await loadAppModules();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      userId: "local-board",
      companyIds: actorCompanyIds,
      source: actorSource,
      runId: null,
      isInstanceAdmin: false,
    };
    next();
  });
  app.use(
    "/api",
    issueRoutes(
      {
        transaction: async (callback: (tx: Record<string, never>) => Promise<unknown>) =>
          callback({
            select: () => ({
              from: () => ({
                where: () => Object.assign(Promise.resolve([]), { for: async () => [] }),
              }),
            }),
          } as any),
        select: () => ({ from: () => ({ where: async () => [] }) }),
      } as any,
      {} as any,
    ),
  );
  app.use(errorHandler);
  return app;
}

function makeIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    companyId: "company-1",
    status: "todo",
    priority: "medium",
    projectId: null,
    goalId: null,
    parentId: null,
    assigneeAgentId: ASSIGNEE_AGENT_ID,
    assigneeUserId: null,
    createdByUserId: "local-board",
    identifier: "TST-101",
    title: "Overlap test issue",
    executionPolicy: null,
    executionState: null,
    hiddenAt: null,
    ...overrides,
  };
}

describe("POST /issues/:id/comments post-commit wake overlap and durability", () => {
  beforeAll(async () => {
    vi.resetModules();
    vi.doUnmock("../routes/issues.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    registerModuleMocks();
    await loadAppModules();
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mockAccessDecide.mockImplementation(async (input) => ({
      allowed: true,
      action: input.action,
      reason: "allow_explicit_grant",
      explanation: "Allowed by test grant.",
    }));
    mockPauseGate.mockResolvedValue(null);
    mockExecutionBlocker.mockResolvedValue(null);
    mockIssueService.findMentionedAgents.mockResolvedValue([]);
    mockIssueService.getByIdentifier.mockResolvedValue(null);
    mockIssueService.getRelationSummaries.mockResolvedValue({ blockedBy: [], blocks: [] });
    mockIssueService.getDependencyReadiness.mockResolvedValue({ unresolvedBlockerCount: 0 });
    mockIssueService.listWakeableBlockedDependents.mockResolvedValue([]);
    mockIssueService.getWakeableParentAfterChildCompletion.mockResolvedValue(null);
    mockIssueService.getCurrentScheduledRetry.mockResolvedValue(null);
    mockIssueService.listReviewAttention.mockResolvedValue(new Map());
    mockIssueThreadInteractionService.expirePendingInteractionsForTerminalIssue.mockResolvedValue([]);
    mockIssueThreadInteractionService.expireRequestConfirmationsSupersededByComment.mockResolvedValue([]);
    mockRunnerGoalService.projection.mockResolvedValue(null);
    mockHeartbeatService.wakeup.mockResolvedValue({ id: "run-1" });
    mockHeartbeatService.getRun.mockResolvedValue(null);
    mockSyncComment.mockResolvedValue(undefined);
    mockExternalSyncComment.mockResolvedValue(undefined);
    mockLogActivity.mockResolvedValue(undefined);
  });

  it("fires heartbeat.wakeup before non-wake post-commit fan-out completes while holding HTTP 201 until fan-out is durable", async () => {
    const issue = makeIssue();
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-overlap-1",
      companyId: "company-1",
      issueId: issue.id,
      body: "Please run now",
      authorUserId: "local-board",
      authorAgentId: null,
      createdByRunId: null,
      createdAt: new Date("2026-08-18T18:00:00.000Z"),
    });

    let releaseRefSync!: () => void;
    let releaseExternalSync!: () => void;
    let refSyncFinished = false;
    let externalSyncFinished = false;
    mockSyncComment.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseRefSync = () => {
            refSyncFinished = true;
            resolve();
          };
        }),
    );
    mockExternalSyncComment.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseExternalSync = () => {
            externalSyncFinished = true;
            resolve();
          };
        }),
    );

    const app = await createApp();
    let responseSettled = false;
    const reqPromise = request(app)
      .post(`/api/issues/${issue.id}/comments`)
      .send({ body: "Please run now" })
      .then((res) => {
        responseSettled = true;
        return res;
      });

    // heartbeat.wakeup must fire even while syncComment and externalSync are still held open.
    await vi.waitFor(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledOnce());
    expect(refSyncFinished).toBe(false);
    expect(externalSyncFinished).toBe(false);
    // HTTP 201 must NOT return until durable post-commit fan-out completes.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(responseSettled).toBe(false);

    releaseRefSync();
    releaseExternalSync();
    const res = await reqPromise;
    expect(res.status).toBe(201);
    expect(res.body.id).toBe("comment-overlap-1");
    expect(refSyncFinished).toBe(true);
    expect(externalSyncFinished).toBe(true);
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.comment_added",
        entityId: issue.id,
      }),
    );
  });

  it("awaits in-flight post-commit fan-out settlement before returning 500 when a wake-critical step fails", async () => {
    const issue = makeIssue();
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-fail-1",
      companyId: "company-1",
      issueId: issue.id,
      body: "Trigger failure",
      authorUserId: "local-board",
      authorAgentId: null,
      createdByRunId: null,
      createdAt: new Date("2026-08-18T18:00:00.000Z"),
    });

    let releaseExternalSync!: () => void;
    let externalSyncSettled = false;
    mockExternalSyncComment.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseExternalSync = () => {
            externalSyncSettled = true;
            resolve();
          };
        }),
    );
    mockIssueThreadInteractionService.expireRequestConfirmationsSupersededByComment.mockRejectedValueOnce(
      new Error("interaction_expire_boom"),
    );

    const app = await createApp();
    let responseSettled = false;
    const reqPromise = request(app)
      .post(`/api/issues/${issue.id}/comments`)
      .send({ body: "Trigger failure" })
      .then((res) => {
        responseSettled = true;
        return res;
      });

    await vi.waitFor(() => expect(releaseExternalSync).toBeTypeOf("function"));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(responseSettled).toBe(false);
    expect(externalSyncSettled).toBe(false);

    releaseExternalSync();
    const res = await reqPromise;
    expect(res.status).toBe(500);
    expect(externalSyncSettled).toBe(true);
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("still logs activity for committed interaction expirations when a sibling wake-critical check fails", async () => {
    const issue = makeIssue();
    mockIssueService.getById.mockResolvedValue(issue);
    mockIssueService.addComment.mockResolvedValue({
      id: "comment-expire-sibling-fail-1",
      companyId: "company-1",
      issueId: issue.id,
      body: "Supersede confirmation",
      authorUserId: "local-board",
      authorAgentId: null,
      createdByRunId: "44444444-4444-4444-8444-444444444444",
      createdAt: new Date("2026-08-18T18:00:00.000Z"),
    });
    mockIssueThreadInteractionService.expireRequestConfirmationsSupersededByComment.mockResolvedValueOnce([
      {
        id: "interaction-expired-1",
        companyId: "company-1",
        issueId: issue.id,
        kind: "request_confirmation",
        status: "expired",
      } as never,
    ]);
    mockHeartbeatService.getRun.mockRejectedValueOnce(new Error("source_run_lookup_failed"));

    const app = await createApp();
    const res = await request(app)
      .post(`/api/issues/${issue.id}/comments`)
      .send({ body: "Supersede confirmation" });

    expect(res.status).toBe(500);
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "issue.thread_interaction_expired",
        entityId: issue.id,
        details: expect.objectContaining({
          interactionId: "interaction-expired-1",
        }),
      }),
    );
  });

  it("preserves company-scope authorization and never writes comments or wakes agents for unauthorized callers", async () => {
    const issue = makeIssue({ companyId: "company-other" });
    mockIssueService.getById.mockResolvedValue(issue);

    const app = await createApp(["company-1"], "session");
    const res = await request(app)
      .post(`/api/issues/${issue.id}/comments`)
      .send({ body: "Cross-company attempt" });

    expect([403, 404]).toContain(res.status);
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });
});

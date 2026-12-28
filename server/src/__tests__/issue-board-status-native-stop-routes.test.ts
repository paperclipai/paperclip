import express from "express";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../services/claude-code-version-failure.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/claude-code-version-failure.js")>(),
  readTaskClaudeCodeRetryBlock: vi.fn(async () => undefined),
}));

vi.mock("../services/activity-log.js", () => ({
  logActivity: vi.fn(async () => undefined),
  publishActivity: vi.fn(),
}));

vi.mock("../services/fast-responses.js", () => ({
  enqueueFastResponse: vi.fn(async () => undefined),
}));

const ASSIGNEE_AGENT_ID = "11111111-1111-4111-8111-111111111111";
const SOURCE_RUN_ID = "44444444-4444-4444-8444-444444444444";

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

const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(async () => undefined),
  reportRunActivity: vi.fn(async () => undefined),
  getRun: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
  getActiveRunForAgent: vi.fn(async () => null),
  getQueuedAssignmentRunForIssue: vi.fn(async () => null),
  cancelRun: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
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

vi.mock("../services/native-runtime/native-question-bridge.js", () => ({
  deliverNativeQuestionResponse: vi.fn(async () => "not_native"),
  nativeQuestionRunToCancel: vi.fn(async () => null),
  validateNativeQuestionResponseInput: vi.fn(),
}));

const createServicesMock = vi.hoisted(() => () => ({
  companyService: () => ({ getById: vi.fn(async () => ({ id: "company-1" })) }),
  accessService: () => ({
    canUser: vi.fn(async () => true),
    decide: vi.fn(async (input: { action?: string }) => ({
      allowed: true,
      action: input.action,
      reason: "allow_explicit_grant",
      explanation: "Allowed",
    })),
    hasPermission: vi.fn(async () => true),
  }),
  agentService: () => ({
    getById: vi.fn(async () => null),
    resolveByReference: vi.fn(async (_c: string, raw: string) => ({ ambiguous: false, agent: { id: raw } })),
  }),
  companySkillService: () => ({ completeTestRunForIssue: vi.fn(async () => null) }),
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
    get: vi.fn(async () => ({ id: "instance-settings-1", general: { censorUsernameInLogs: false }, experimental: {} })),
    listCompanyIds: vi.fn(async () => ["company-1"]),
  }),
  issueApprovalService: () => ({}),
  issueReferenceService: () => ({
    deleteDocumentSource: async () => undefined,
    diffIssueReferenceSummary: () => ({ addedReferencedIssues: [], removedReferencedIssues: [], currentReferencedIssues: [] }),
    emptySummary: () => ({ outbound: [], inbound: [] }),
    listIssueReferenceSummary: async () => ({ outbound: [], inbound: [] }),
    syncComment: async () => undefined,
    syncDocument: async () => undefined,
    syncIssue: async () => undefined,
  }),
  issueService: () => mockIssueService,
  projectService: () => ({ getById: vi.fn(async () => null) }),
  workProductService: () => ({
    createForIssue: vi.fn(),
    getById: vi.fn(),
    latestRunDiffSummary: vi.fn(),
    listForIssue: vi.fn(async () => []),
    remove: vi.fn(),
    resolveCommitDiffSummary: vi.fn(),
    update: vi.fn(),
  }),
  externalObjectService: () => ({ syncCommentSafely: vi.fn(async () => undefined), syncIssueSafely: vi.fn(async () => undefined) }),
  issueRecoveryActionService: () => ({ getActiveForIssue: vi.fn(async () => null), listActiveForIssues: vi.fn(async () => new Map()) }),
  issueTreeControlService: () => ({ getActivePauseHoldGate: vi.fn(async () => null) }),
  issueThreadInteractionService: () => ({
    expirePendingInteractionsForTerminalIssue: vi.fn(async () => []),
    expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
    expireStaleRequestConfirmationsForIssueDocument: vi.fn(async () => []),
  }),
  logActivity: vi.fn(async () => undefined),
  questionResponseDeliveryService: () => ({ deliver: vi.fn(async () => undefined) }),
  routineService: () => ({ syncRunStatusForIssue: vi.fn(async () => undefined) }),
  pauseHoldService: () => ({ getActiveHoldForIssue: vi.fn(async () => null) }),
  taskWatchdogService: () => ({
    disableForIssue: vi.fn(async () => null),
    getActiveForIssue: vi.fn(async () => null),
    reconcileForIssueAndAncestors: vi.fn(async () => ({ checked: 0, triggered: 0, skipped: 0, watchdogIssueIds: [] })),
    revalidateMutationScope: vi.fn(async () => ({ allowed: true, classification: { state: "stopped", stopFingerprint: "test" } })),
    upsertForIssue: vi.fn(),
  }),
  agentTaskRunService: () => ({ completeForRun: vi.fn(), failForRun: vi.fn() }),
}));

vi.mock("../services/index.js", () => createServicesMock());
vi.mock("../services/index.ts", () => createServicesMock());

let issueRoutes: typeof import("../routes/issues.js").issueRoutes;
let errorHandler: typeof import("../middleware/index.js").errorHandler;

function makeIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    companyId: "company-1",
    identifier: "PAP-1",
    issueNumber: 1,
    title: "Issue",
    description: null,
    status: "in_progress",
    priority: "medium",
    assigneeAgentId: ASSIGNEE_AGENT_ID,
    assigneeUserId: null,
    executionRunId: SOURCE_RUN_ID,
    checkoutRunId: SOURCE_RUN_ID,
    projectId: null,
    goalId: null,
    parentId: null,
    scope: "board",
    visibility: "open",
    executionPolicy: null,
    executionState: null,
    workMode: "standard",
    createdByUserId: "local-board",
    responsibleUserId: "local-board",
    ...overrides,
  };
}

async function createApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = {
      type: "board",
      userId: "local-board",
      companyIds: ["company-1"],
      memberships: [{ companyId: "company-1", membershipRole: "admin", status: "active" }],
      source: "session",
      isInstanceAdmin: false,
    };
    next();
  });
  const chain = {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: async () => [],
  };
  const fakeDb: Record<string, unknown> = {
    select: () => chain,
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(fakeDb),
  };
  app.use("/api", issueRoutes(fakeDb as never, {} as never));
  app.use(errorHandler);
  return app;
}

describe("board status changes stop active native runs before releasing ownership", () => {
  beforeAll(async () => {
    vi.resetModules();
    vi.doUnmock("../routes/issues.js");
    vi.doUnmock("../middleware/index.js");
    ({ issueRoutes } = await import("../routes/issues.js"));
    ({ errorHandler } = await import("../middleware/index.js"));
  }, 60_000);

  beforeEach(() => {
    vi.clearAllMocks();
    mockRunnerGoalService.projection.mockResolvedValue(null);
    mockHeartbeatService.getRun.mockResolvedValue({
      id: SOURCE_RUN_ID,
      companyId: "company-1",
      agentId: ASSIGNEE_AGENT_ID,
      runtimeMode: "native",
      status: "running",
      nativeIssueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      contextSnapshot: { issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    });
  });

  it.each(["in_review", "todo", "backlog"])(
    "stops an active native run before a board moves an in_progress task to %s",
    async (status) => {
      const existing = makeIssue();
      mockIssueService.getById.mockResolvedValue(existing);
      const effects: string[] = [];
      mockHeartbeatService.cancelRun.mockImplementation(async () => {
        effects.push("stop");
        return { id: SOURCE_RUN_ID, companyId: existing.companyId, status: "cancelled" };
      });
      mockIssueService.update.mockImplementation(async () => {
        effects.push("update");
        return { ...existing, status, executionRunId: null };
      });

      const res = await request(await createApp()).patch(`/api/issues/${existing.id}`).send({ status });

      expect(res.status).toBe(200);
      expect(effects).toEqual(["stop", "update"]);
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalledOnce();
      expect(mockHeartbeatService.cancelRun).toHaveBeenCalledWith(
        SOURCE_RUN_ID,
        "Cancelled before issue status change",
        expect.objectContaining({
          errorCode: "operator_cancelled",
          resultJson: expect.objectContaining({
            statusChangeStopConfirmed: true,
            cancelledByActorType: "user",
            cancelledByUserId: "local-board",
          }),
          eventPayload: { issueId: existing.id, status },
        }),
      );
      expect(res.body).toMatchObject({ status, executionRunId: null });
    },
  );

  it("keeps the task open when a board move to in_review cannot confirm the native run stop", async () => {
    const existing = makeIssue();
    mockIssueService.getById.mockResolvedValue(existing);
    mockHeartbeatService.cancelRun.mockResolvedValue(null);
    mockIssueService.update.mockResolvedValue({ ...existing, status: "in_review", executionRunId: null });

    const res = await request(await createApp()).patch(`/api/issues/${existing.id}`).send({ status: "in_review" });

    expect(res.status).toBe(409);
    expect(res.body.code ?? res.body.details?.code).toBe("runner_status_change_stop_unconfirmed");
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });
});

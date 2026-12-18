import { sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { executionWorkspaceRoutes } from "../routes/execution-workspaces.js";

const mockAuthz = vi.hoisted(() => ({
  executionWorkspaceReadSqlCondition: vi.fn(),
  canActorReadExecutionWorkspace: vi.fn(async () => true),
}));

vi.mock("../services/authorization.js", async (importActual) => ({
  ...await importActual<typeof import("../services/authorization.js")>(),
  executionWorkspaceReadSqlCondition: mockAuthz.executionWorkspaceReadSqlCondition,
  canActorReadExecutionWorkspace: mockAuthz.canActorReadExecutionWorkspace,
}));

const mockExecutionWorkspaceService = vi.hoisted(() => ({
  list: vi.fn(),
  listOverview: vi.fn(),
  listSummaries: vi.fn(),
  getById: vi.fn(),
  getCloseReadiness: vi.fn(),
  archiveWorkspaceUnderLifecycleLock: vi.fn(),
  fenceClosedWorkspaceDestruction: vi.fn(),
  reconcileExecutionWorkspaceBranch: vi.fn(),
  update: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  decide: vi.fn(),
}));

const mockRuntimeReadModel = vi.hoisted(() => ({
  listCurrentRuntimeServicesForExecutionWorkspaces: vi.fn(),
  listCurrentRuntimeServicesForProjectWorkspaces: vi.fn(),
}));

vi.mock("../services/workspace-runtime-read-model.js", async (importActual) => {
  const actual = await importActual<typeof import("../services/workspace-runtime-read-model.js")>();
  return {
    ...actual,
    listCurrentRuntimeServicesForExecutionWorkspaces:
      mockRuntimeReadModel.listCurrentRuntimeServicesForExecutionWorkspaces,
    listCurrentRuntimeServicesForProjectWorkspaces:
      mockRuntimeReadModel.listCurrentRuntimeServicesForProjectWorkspaces,
  };
});

vi.mock("../services/index.js", () => ({
  accessService: () => mockAccessService,
  executionWorkspaceService: () => mockExecutionWorkspaceService,
  heartbeatService: () => ({ wakeup: vi.fn(async () => null) }),
  logActivity: vi.fn(async () => undefined),
  workspaceOperationService: () => ({
    listForExecutionWorkspace: vi.fn(async () => []),
    createRecorder: vi.fn(),
    assertRuntimeControlAvailable: vi.fn(async () => undefined),
  }),
  workspaceRuntimeLeaseService: () => ({
    claim: vi.fn(),
    release: vi.fn(),
    get: vi.fn(async () => null),
  }),
  LEASED_WORKSPACE_RUNTIME_ACTIONS: ["start", "stop", "restart", "repair"],
}));

vi.mock("../services/environment-runtime.js", () => ({
  environmentRuntimeService: () => ({
    destroyRemoteWorkspaceLease: vi.fn(async () => undefined),
    destroyReusableSandboxLeases: vi.fn(async () => undefined),
  }),
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({
    getExperimental: async () => ({ enableManagedSandboxOnly: false }),
  }),
}));

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      userId: "user-1",
      companyIds: ["company-1"],
      source: "session",
      isInstanceAdmin: false,
    };
    next();
  });
  app.use("/api", executionWorkspaceRoutes({} as any));
  app.use(errorHandler);
  return app;
}

describe("execution-workspaces list route parallel ACL", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecutionWorkspaceService.list.mockResolvedValue([]);
    mockExecutionWorkspaceService.listSummaries.mockResolvedValue([]);
    mockExecutionWorkspaceService.listOverview.mockResolvedValue({
      items: [],
      total: 0,
      limit: 50,
      offset: 0,
      hasMore: false,
      nextOffset: null,
    });
  });

  it("runs access.decide and executionWorkspaceReadSqlCondition concurrently on GET /execution-workspaces", async () => {
    const decideDeferred = createDeferred<{ allowed: boolean; action: string; reason: string; explanation: string }>();
    const readConditionDeferred = createDeferred<ReturnType<typeof sql<boolean>>>();

    mockAccessService.decide.mockReturnValueOnce(decideDeferred.promise);
    mockAuthz.executionWorkspaceReadSqlCondition.mockReturnValueOnce(readConditionDeferred.promise);

    const reqPromise = request(createApp())
      .get("/api/companies/company-1/execution-workspaces?projectId=project-1")
      .then((res) => res);

    await vi.waitFor(() => {
      expect(mockAccessService.decide).toHaveBeenCalledTimes(1);
    });
    // Both ACL queries must be started concurrently before access.decide resolves.
    expect(mockAuthz.executionWorkspaceReadSqlCondition).toHaveBeenCalledTimes(1);
    expect(mockExecutionWorkspaceService.list).not.toHaveBeenCalled();

    decideDeferred.resolve({
      allowed: true,
      action: "company_scope:read",
      reason: "allow_test",
      explanation: "Allowed.",
    });
    readConditionDeferred.resolve(sql<boolean>`true`);

    const res = await reqPromise;
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    expect(mockExecutionWorkspaceService.list).toHaveBeenCalledTimes(1);
  });

  it("fails closed with 403 before calling svc.list when denied, even if readCondition rejects", async () => {
    mockAccessService.decide.mockResolvedValueOnce({
      allowed: false,
      action: "company_scope:read",
      reason: "deny_test",
      explanation: "Denied.",
    });
    mockAuthz.executionWorkspaceReadSqlCondition.mockRejectedValueOnce(new Error("read condition failed"));

    const res = await request(createApp()).get("/api/companies/company-1/execution-workspaces?projectId=project-1");

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      error: "Execution workspaces are outside this actor's authorization boundary",
    });
    expect(mockExecutionWorkspaceService.list).not.toHaveBeenCalled();
    expect(mockExecutionWorkspaceService.listSummaries).not.toHaveBeenCalled();
  });

  it("runs access.decide and executionWorkspaceReadSqlCondition concurrently on GET /workspace-overview", async () => {
    const decideDeferred = createDeferred<{ allowed: boolean; action: string; reason: string; explanation: string }>();
    const readConditionDeferred = createDeferred<ReturnType<typeof sql<boolean>>>();

    mockAccessService.decide.mockReturnValueOnce(decideDeferred.promise);
    mockAuthz.executionWorkspaceReadSqlCondition.mockReturnValueOnce(readConditionDeferred.promise);

    const reqPromise = request(createApp())
      .get("/api/companies/company-1/workspace-overview?limit=10")
      .then((res) => res);

    await vi.waitFor(() => {
      expect(mockAccessService.decide).toHaveBeenCalledTimes(1);
    });
    expect(mockAuthz.executionWorkspaceReadSqlCondition).toHaveBeenCalledTimes(1);
    expect(mockExecutionWorkspaceService.listOverview).not.toHaveBeenCalled();

    decideDeferred.resolve({
      allowed: true,
      action: "company_scope:read",
      reason: "allow_test",
      explanation: "Allowed.",
    });
    readConditionDeferred.resolve(sql<boolean>`true`);

    const res = await reqPromise;
    expect(res.status).toBe(200);
    expect(mockExecutionWorkspaceService.listOverview).toHaveBeenCalledTimes(1);
  });
});

describe("executionWorkspaceService.list empty-array runtime short-circuits", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRuntimeReadModel.listCurrentRuntimeServicesForExecutionWorkspaces.mockResolvedValue(new Map());
    mockRuntimeReadModel.listCurrentRuntimeServicesForProjectWorkspaces.mockResolvedValue(new Map());
  });

  function createListDb(rows: Array<Record<string, unknown>>) {
    const select = vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          orderBy: vi.fn(async () => rows),
        })),
      })),
    }));
    return { select } as any;
  }

  it("skips runtime-service lookups entirely when list() returns zero execution workspaces", async () => {
    const { executionWorkspaceService } = await import("../services/execution-workspaces.js");
    const db = createListDb([]);
    const svc = executionWorkspaceService(db);

    const result = await svc.list("company-1", { projectId: "project-1" });

    expect(result).toEqual([]);
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(mockRuntimeReadModel.listCurrentRuntimeServicesForExecutionWorkspaces).not.toHaveBeenCalled();
    expect(mockRuntimeReadModel.listCurrentRuntimeServicesForProjectWorkspaces).not.toHaveBeenCalled();
  });

  it("skips project-workspace runtime lookups when rows have no inherited project runtime services", async () => {
    const { executionWorkspaceService } = await import("../services/execution-workspaces.js");
    const now = new Date("2026-04-01T00:00:00.000Z");
    const db = createListDb([
      {
        id: "exec-ws-1",
        companyId: "company-1",
        projectId: "project-1",
        projectWorkspaceId: "proj-ws-1",
        sourceIssueId: null,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "isolated-1",
        status: "active",
        cwd: "/tmp/ws-1",
        repoUrl: null,
        baseRef: null,
        branchName: "feat/ws-1",
        providerType: "local_fs",
        providerRef: null,
        derivedFromExecutionWorkspaceId: null,
        lastUsedAt: now,
        openedAt: now,
        closedAt: null,
        cleanupEligibleAt: null,
        cleanupReason: null,
        metadata: null,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    const svc = executionWorkspaceService(db);

    const result = await svc.list("company-1", { projectId: "project-1" });

    expect(result).toHaveLength(1);
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(mockRuntimeReadModel.listCurrentRuntimeServicesForExecutionWorkspaces).toHaveBeenCalledTimes(1);
    expect(mockRuntimeReadModel.listCurrentRuntimeServicesForProjectWorkspaces).not.toHaveBeenCalled();
  });
});

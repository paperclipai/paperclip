import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deriveProjectUrlKey } from "@paperclipai/shared";
import { projectService, resolveProjectNameForUniqueShortname } from "../services/projects.ts";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const OPEN_PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const PRIVATE_PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const SECOND_VISIBLE_PROJECT_ID = "44444444-4444-4444-8444-444444444444";

describe("resolveProjectNameForUniqueShortname", () => {
  it("keeps name when shortname is not used", () => {
    const resolved = resolveProjectNameForUniqueShortname("Platform", [
      { id: "p1", name: "Growth" },
    ]);
    expect(resolved).toBe("Platform");
  });

  it("appends numeric suffix when shortname collides", () => {
    const resolved = resolveProjectNameForUniqueShortname("Growth Team", [
      { id: "p1", name: "growth-team" },
    ]);
    expect(resolved).toBe("Growth Team 2");
  });

  it("increments suffix until unique", () => {
    const resolved = resolveProjectNameForUniqueShortname("Growth Team", [
      { id: "p1", name: "growth-team" },
      { id: "p2", name: "growth-team-2" },
    ]);
    expect(resolved).toBe("Growth Team 3");
  });

  it("ignores excluded project id", () => {
    const resolved = resolveProjectNameForUniqueShortname(
      "Growth Team",
      [
        { id: "p1", name: "growth-team" },
        { id: "p2", name: "platform" },
      ],
      { excludeProjectId: "p1" },
    );
    expect(resolved).toBe("Growth Team");
  });

  it("keeps non-normalizable names unchanged", () => {
    const resolved = resolveProjectNameForUniqueShortname("!!!", [
      { id: "p1", name: "growth" },
    ]);
    expect(resolved).toBe("!!!");
  });
});

describe("project route slug resolution and getById parallelism", () => {
  const mockSvc = {
    list: vi.fn(),
    listUrlKeyCandidates: vi.fn(),
    getById: vi.fn(),
  };
  const mockAccess = {
    decide: vi.fn(),
    decideReads: vi.fn(),
    getMembership: vi.fn(),
  };

  function buildFullProject(id: string, name: string) {
    return {
      id,
      companyId: COMPANY_ID,
      urlKey: deriveProjectUrlKey(name, id),
      goalId: null,
      goalIds: [],
      goals: [],
      name,
      description: null,
      status: "in_progress",
      leadAgentId: null,
      targetDate: null,
      color: null,
      icon: null,
      env: null,
      pauseReason: null,
      pausedAt: null,
      executionWorkspacePolicy: null,
      codebase: {
        workspaceId: null,
        repoUrl: null,
        repoRef: null,
        defaultRef: null,
        repoName: null,
        localFolder: null,
        managedFolder: "/tmp/project",
        effectiveLocalFolder: "/tmp/project",
        origin: "managed_checkout",
      },
      workspaces: [],
      primaryWorkspace: null,
      managedByPlugin: null,
      archivedAt: null,
      createdAt: new Date("2026-04-01T00:00:00.000Z"),
      updatedAt: new Date("2026-04-01T00:00:00.000Z"),
    };
  }

  async function createSlugTestApp() {
    vi.resetModules();
    vi.doMock("../services/index.js", async () => {
      const actual = await vi.importActual<typeof import("../services/index.js")>("../services/index.js");
      return {
        ...actual,
        projectService: () => mockSvc,
        accessService: () => mockAccess,
      };
    });
    const [{ projectRoutes }, { errorHandler: currentErrorHandler }] = await Promise.all([
      import("../routes/projects.js"),
      import("../middleware/index.js"),
    ]);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "user-1",
        source: "session",
        isInstanceAdmin: false,
        companyIds: [COMPANY_ID],
        memberships: [{ companyId: COMPANY_ID, membershipRole: "operator", status: "active" }],
      };
      next();
    });
    app.use("/api", projectRoutes({} as never));
    app.use(currentErrorHandler);
    return app;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockSvc.list.mockRejectedValue(new Error("svc.list should not be called during slug resolution"));
  });

  it("resolves GET /api/projects/:slug via lightweight candidates without calling svc.list or re-running access.decide", async () => {
    mockSvc.listUrlKeyCandidates.mockResolvedValue([
      { id: OPEN_PROJECT_ID, companyId: COMPANY_ID, name: "Platform Core" },
    ]);
    mockAccess.decideReads.mockResolvedValue([{ allowed: true }]);
    mockSvc.getById.mockResolvedValue(buildFullProject(OPEN_PROJECT_ID, "Platform Core"));

    const app = await createSlugTestApp();
    const res = await request(app).get(`/api/projects/platform-core?companyId=${COMPANY_ID}`);

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(OPEN_PROJECT_ID);
    expect(mockSvc.list).not.toHaveBeenCalled();
    expect(mockSvc.listUrlKeyCandidates).toHaveBeenCalledWith(COMPANY_ID, "platform-core");
    expect(mockAccess.decideReads).toHaveBeenCalledTimes(1);
    expect(mockAccess.decideReads).toHaveBeenCalledWith(
      expect.anything(),
      [{ type: "project", companyId: COMPANY_ID, projectId: OPEN_PROJECT_ID }],
    );
    expect(mockAccess.decide).not.toHaveBeenCalled();
  });

  it("keeps hidden private projects invisible (404, not 403/409) and allows a visible project with the same slug", async () => {
    mockSvc.listUrlKeyCandidates.mockResolvedValue([
      { id: PRIVATE_PROJECT_ID, companyId: COMPANY_ID, name: "Ops" },
      { id: OPEN_PROJECT_ID, companyId: COMPANY_ID, name: "ops" },
    ]);
    mockAccess.decideReads.mockResolvedValue([{ allowed: false }, { allowed: true }]);
    mockSvc.getById.mockImplementation(async (id: string) =>
      id === OPEN_PROJECT_ID ? buildFullProject(OPEN_PROJECT_ID, "ops") : null,
    );

    const app = await createSlugTestApp();
    const visibleRes = await request(app).get(`/api/projects/ops?companyId=${COMPANY_ID}`);
    expect(visibleRes.status).toBe(200);
    expect(visibleRes.body.id).toBe(OPEN_PROJECT_ID);

    // When only a hidden private project matches the slug, return 404 without leaking existence.
    mockSvc.listUrlKeyCandidates.mockResolvedValue([
      { id: PRIVATE_PROJECT_ID, companyId: COMPANY_ID, name: "Secret Roadmap" },
    ]);
    mockAccess.decideReads.mockResolvedValue([{ allowed: false }]);
    const hiddenRes = await request(app).get(`/api/projects/secret-roadmap?companyId=${COMPANY_ID}`);
    expect(hiddenRes.status).toBe(404);
    expect(hiddenRes.body).toEqual({ error: "Project not found" });
  });

  it("returns 409 conflict when two visible projects share the same derived slug", async () => {
    mockSvc.listUrlKeyCandidates.mockResolvedValue([
      { id: OPEN_PROJECT_ID, companyId: COMPANY_ID, name: "Ops" },
      { id: SECOND_VISIBLE_PROJECT_ID, companyId: COMPANY_ID, name: "ops" },
    ]);
    mockAccess.decideReads.mockResolvedValue([{ allowed: true }, { allowed: true }]);

    const app = await createSlugTestApp();
    const res = await request(app).get(`/api/projects/ops?companyId=${COMPANY_ID}`);

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("ambiguous");
    expect(mockSvc.getById).not.toHaveBeenCalled();
  });

  it("short-circuits non-UUID ids in projectService.getById without hitting the database", async () => {
    const select = vi.fn();
    const svc = projectService({ select } as never);
    await expect(svc.getById("secret-roadmap")).resolves.toBeNull();
    expect(select).not.toHaveBeenCalled();
  });

  it("starts goal and workspace attachment queries in parallel inside projectService.getById", async () => {
    let releaseGoals!: () => void;
    const goalsBarrier = new Promise<void>((resolve) => {
      releaseGoals = resolve;
    });
    let markGoalsStarted!: () => void;
    const goalsStarted = new Promise<void>((resolve) => {
      markGoalsStarted = resolve;
    });
    const startedSteps: string[] = [];
    let selectCallCount = 0;

    const fakeDb = {
      select: vi.fn(() => {
        selectCallCount += 1;
        const callIndex = selectCallCount;
        const builder: Record<string, unknown> = {};
        builder.from = () => builder;
        builder.innerJoin = () => builder;
        builder.orderBy = () => builder;
        builder.where = () => builder;
        builder.then = (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (err: unknown) => unknown) => {
          if (callIndex === 1) {
            startedSteps.push("projectRow");
            return Promise.resolve([
              {
                id: OPEN_PROJECT_ID,
                companyId: COMPANY_ID,
                goalId: null,
                name: "Platform Core",
                description: null,
                visibility: "open",
                privacyOwnerUserId: null,
                personalOwnerUserId: null,
                status: "in_progress",
                leadAgentId: null,
                legacyEnvironmentId: null,
                decisionOwnerUserId: null,
                targetDate: null,
                color: null,
                icon: null,
                env: null,
                gitAuthorizationGrantId: null,
                gitAuthorizedByUserId: null,
                pauseReason: null,
                pausedAt: null,
                executionWorkspacePolicy: null,
                archivedAt: null,
                createdAt: new Date("2026-04-01T00:00:00.000Z"),
                updatedAt: new Date("2026-04-01T00:00:00.000Z"),
              },
            ]).then(onFulfilled, onRejected);
          }
          if (callIndex === 2) {
            startedSteps.push("attachGoals");
            markGoalsStarted();
            return goalsBarrier.then(() => []).then(onFulfilled, onRejected);
          }
          startedSteps.push(`workspaceAttachment:${callIndex}`);
          return Promise.resolve([]).then(onFulfilled, onRejected);
        };
        return builder;
      }),
    };

    const svc = projectService(fakeDb as never);
    const pendingGet = svc.getById(OPEN_PROJECT_ID, { workspaceProvider: false });

    try {
      await goalsStarted;
      await Promise.resolve();

      expect(startedSteps).toContain("attachGoals");
      expect(startedSteps.some((step) => step.startsWith("workspaceAttachment:"))).toBe(true);
    } finally {
      releaseGoals();
    }

    const project = await pendingGet;
    expect(project?.id).toBe(OPEN_PROJECT_ID);
    expect(project?.urlKey).toBe("platform-core");
  });
});

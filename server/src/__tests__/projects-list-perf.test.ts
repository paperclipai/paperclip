import express from "express";
import request from "supertest";
import { SpanStatusCode, context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  budgetPolicies,
  issues,
  pluginManagedResources,
  projectGoals,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import type { Db } from "@paperclipai/db";

const mocks = vi.hoisted(() => ({
  listProjects: vi.fn(),
  listSummaries: vi.fn(),
  decide: vi.fn(),
  decideReads: vi.fn(),
  projectDiscoveryCandidateIds: vi.fn(),
  listProjectWorkspaceProviders: vi.fn(),
  listCurrentRuntimeServicesForProjectWorkspaces: vi.fn(),
}));

vi.mock("../services/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/index.js")>();
  return {
    ...actual,
    projectService: () => ({
      list: mocks.listProjects,
      listSummaries: mocks.listSummaries,
    }),
    accessService: () => ({
      decide: mocks.decide,
      decideReads: mocks.decideReads,
      projectDiscoveryCandidateIds: mocks.projectDiscoveryCandidateIds,
    }),
    logActivity: vi.fn(),
    workspaceOperationService: () => ({}),
  };
});

vi.mock("../services/project-workspace-provider.js", () => ({
  listProjectWorkspaceProviders: (...args: unknown[]) => mocks.listProjectWorkspaceProviders(...args),
  resolveProjectWorkspaceProvider: vi.fn(() => null),
}));

vi.mock("../services/workspace-runtime-read-model.js", () => ({
  listCurrentRuntimeServicesForProjectWorkspaces: (...args: unknown[]) =>
    mocks.listCurrentRuntimeServicesForProjectWorkspaces(...args),
}));

import { errorHandler } from "../middleware/index.js";
import { projectRoutes } from "../routes/projects.js";
import { projectService } from "../services/projects.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createRouteApp(actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", projectRoutes({} as Db));
  app.use(errorHandler);
  return app;
}

describe("projects list performance and fail-closed authorization", () => {
  const companyId = "11111111-1111-4111-8111-111111111111";
  const otherCompanyId = "22222222-2222-4222-8222-222222222222";
  const projectAId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const projectBId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  beforeEach(() => {
    mocks.listProjects.mockReset();
    mocks.listSummaries.mockReset();
    mocks.decide.mockReset();
    mocks.decideReads.mockReset();
    mocks.projectDiscoveryCandidateIds.mockReset();
    mocks.listProjectWorkspaceProviders.mockReset().mockResolvedValue(null);
    mocks.listCurrentRuntimeServicesForProjectWorkspaces.mockReset().mockResolvedValue(new Map());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    trace.disable();
    context.disable();
  });

  it("parallelizes company-wide project:read ACL with svc.list for board actors and skips decideReads when all projects are open", async () => {
    const listDeferred = deferred<Array<{ id: string; companyId: string; name: string; visibility: string }>>();
    const decideDeferred = deferred<{ allowed: boolean; reason: string; action: string; explanation: string }>();
    mocks.listProjects.mockReturnValue(listDeferred.promise);
    mocks.decide.mockReturnValue(decideDeferred.promise);

    const app = createRouteApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "member", status: "active" }],
    });

    const pending = request(app)
      .get(`/api/companies/${companyId}/projects`)
      .then((res) => res);

    await vi.waitFor(() => {
      expect(mocks.listProjects).toHaveBeenCalledTimes(1);
      expect(mocks.decide).toHaveBeenCalledTimes(1);
    });

    expect(mocks.decide).toHaveBeenCalledWith({
      actor: expect.objectContaining({ type: "board", userId: "user-1" }),
      action: "project:read",
      resource: { type: "company", companyId },
    });

    listDeferred.resolve([
      { id: projectAId, companyId, name: "Open A", visibility: "open" },
      { id: projectBId, companyId, name: "Open B", visibility: "open" },
    ]);
    decideDeferred.resolve({
      allowed: true,
      reason: "allow_simple_company_member",
      action: "project:read",
      explanation: "Allowed",
    });

    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.body.map((p: { id: string }) => p.id)).toEqual([projectAId, projectBId]);
    expect(mocks.decideReads).not.toHaveBeenCalled();
  });

  it("only runs per-project decideReads on private projects when a non-admin board actor has company-wide read", async () => {
    mocks.listProjects.mockResolvedValue([
      { id: projectAId, companyId, name: "Open A", visibility: "open" },
      { id: projectBId, companyId, name: "Private B", visibility: "private" },
    ]);
    mocks.decide.mockResolvedValue({
      allowed: true,
      reason: "allow_simple_company_member",
      action: "project:read",
      explanation: "Allowed",
    });
    mocks.decideReads.mockResolvedValue([
      { allowed: false },
    ]);

    const app = createRouteApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "member", status: "active" }],
    });

    const res = await request(app).get(`/api/companies/${companyId}/projects`);
    expect(res.status).toBe(200);
    expect(res.body.map((p: { id: string }) => p.id)).toEqual([projectAId]);
    expect(mocks.decideReads).toHaveBeenCalledTimes(1);
    expect(mocks.decideReads).toHaveBeenCalledWith(
      expect.objectContaining({ type: "board", userId: "user-1" }),
      [{ type: "project", companyId, projectId: projectBId }],
    );
  });

  it("still runs decideReads on private projects for instance-admin board actors (no silent bypass)", async () => {
    mocks.listProjects.mockResolvedValue([
      { id: projectAId, companyId, name: "Open A", visibility: "open" },
      { id: projectBId, companyId, name: "Private B", visibility: "private" },
    ]);
    mocks.decide.mockResolvedValue({
      allowed: true,
      reason: "allow_instance_admin",
      action: "project:read",
      explanation: "Instance admin",
    });
    mocks.decideReads.mockResolvedValue([
      { allowed: false, reason: "deny_project_private" },
    ]);

    const app = createRouteApp({
      type: "board",
      userId: "admin-1",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await request(app).get(`/api/companies/${companyId}/projects`);
    expect(res.status).toBe(200);
    expect(res.body.map((p: { id: string }) => p.id)).toEqual([projectAId]);
    expect(mocks.decideReads).toHaveBeenCalledTimes(1);
    expect(mocks.decideReads).toHaveBeenCalledWith(
      expect.objectContaining({ type: "board", userId: "admin-1", isInstanceAdmin: true }),
      [{ type: "project", companyId, projectId: projectBId }],
    );
  });

  it("skips decideReads for local_implicit board actors even when private projects are present", async () => {
    mocks.listProjects.mockResolvedValue([
      { id: projectAId, companyId, name: "Open A", visibility: "open" },
      { id: projectBId, companyId, name: "Private B", visibility: "private" },
    ]);
    mocks.decide.mockResolvedValue({
      allowed: true,
      reason: "allow_local_board",
      action: "project:read",
      explanation: "Local board",
    });

    const app = createRouteApp({
      type: "board",
      userId: "local-board",
      source: "local_implicit",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await request(app).get(`/api/companies/${companyId}/projects`);
    expect(res.status).toBe(200);
    expect(res.body.map((p: { id: string }) => p.id)).toEqual([projectAId, projectBId]);
    expect(mocks.decideReads).not.toHaveBeenCalled();
  });

  it("only runs per-project decideReads on foreign-company rows when company-wide read is allowed", async () => {
    mocks.listProjects.mockResolvedValue([
      { id: projectAId, companyId, name: "Open A", visibility: "open" },
      { id: projectBId, companyId: otherCompanyId, name: "Foreign B", visibility: "open" },
    ]);
    mocks.decide.mockResolvedValue({
      allowed: true,
      reason: "allow_instance_admin",
      action: "project:read",
      explanation: "Instance admin",
    });
    mocks.decideReads.mockResolvedValue([
      { allowed: false },
    ]);

    const app = createRouteApp({
      type: "board",
      userId: "admin-1",
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyId],
    });

    const res = await request(app).get(`/api/companies/${companyId}/projects`);
    expect(res.status).toBe(200);
    expect(res.body.map((p: { id: string }) => p.id)).toEqual([projectAId]);
    expect(mocks.decideReads).toHaveBeenCalledTimes(1);
    expect(mocks.decideReads).toHaveBeenCalledWith(
      expect.objectContaining({ type: "board", userId: "admin-1" }),
      [{ type: "project", companyId: otherCompanyId, projectId: projectBId }],
    );
  });

  it("falls back to per-project filtering when company-wide project:read is denied even if all projects are open and in-company", async () => {
    mocks.listProjects.mockResolvedValue([
      { id: projectAId, companyId, name: "Open A", visibility: "open" },
      { id: projectBId, companyId, name: "Open B", visibility: "open" },
    ]);
    mocks.decide.mockResolvedValue({
      allowed: false,
      reason: "deny_missing_membership",
      action: "project:read",
      explanation: "Denied",
    });
    mocks.decideReads.mockResolvedValue([
      { allowed: false },
      { allowed: true },
    ]);

    const app = createRouteApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
    });

    const res = await request(app).get(`/api/companies/${companyId}/projects`);
    expect(res.status).toBe(200);
    expect(res.body.map((p: { id: string }) => p.id)).toEqual([projectBId]);
    expect(mocks.decideReads).toHaveBeenCalledTimes(1);
  });

  it("preserves fail-closed per-project filtering for restricted agent actors", async () => {
    mocks.listProjects.mockResolvedValue([
      { id: projectAId, companyId, name: "Allowed A", visibility: "open" },
      { id: projectBId, companyId, name: "Restricted B", visibility: "open" },
    ]);
    mocks.decideReads.mockResolvedValue([
      { allowed: true },
      { allowed: false },
    ]);

    const app = createRouteApp({
      type: "agent",
      agentId: "agent-1",
      companyId,
      runId: "run-1",
    });

    const res = await request(app).get(`/api/companies/${companyId}/projects`);
    expect(res.status).toBe(200);
    expect(res.body.map((p: { id: string }) => p.id)).toEqual([projectAId]);
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.decideReads).toHaveBeenCalledTimes(1);
  });

  it("runs attachGoals and loadProjectWorkspaceAttachments concurrently in projectService.listByIds", async () => {
    const goalsDeferred = deferred<Array<{ projectId: string; goalId: string; goalTitle: string }>>();
    const workspacesDeferred = deferred<Array<Record<string, unknown>>>();
    const managedDeferred = deferred<Array<Record<string, unknown>>>();

    let goalsStarted = false;
    let workspacesStarted = false;

    const projectRow = {
      id: projectAId,
      companyId,
      goalId: null,
      name: "Project Alpha",
      description: null,
      status: "in_progress",
      leadAgentId: null,
      decisionOwnerUserId: null,
      targetDate: null,
      color: null,
      pauseReason: null,
      pausedAt: null,
      executionWorkspacePolicy: null,
      legacyEnvironmentId: null,
      visibility: "open",
      privacyOwnerUserId: null,
      personalOwnerUserId: null,
      archivedAt: null,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    };

    const fakeDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === projects) {
            return { where: () => Promise.resolve([projectRow]) };
          }
          if (table === projectGoals) {
            return {
              innerJoin: () => ({
                where: () => {
                  goalsStarted = true;
                  return goalsDeferred.promise;
                },
              }),
            };
          }
          if (table === projectWorkspaces) {
            return {
              where: () => ({
                orderBy: () => {
                  workspacesStarted = true;
                  return workspacesDeferred.promise;
                },
              }),
            };
          }
          if (table === pluginManagedResources) {
            return {
              innerJoin: () => ({
                where: () => managedDeferred.promise,
              }),
            };
          }
          throw new Error("Unexpected table queried in listByIds");
        },
      }),
    } as unknown as Db;

    const svc = projectService(fakeDb);
    const pending = svc.listByIds(companyId, [projectAId]);

    await vi.waitFor(() => {
      expect(goalsStarted).toBe(true);
      expect(workspacesStarted).toBe(true);
    });

    goalsDeferred.resolve([{ projectId: projectAId, goalId: "g-1", goalTitle: "Ship fast" }]);
    workspacesDeferred.resolve([]);
    managedDeferred.resolve([]);

    const result = await pending;
    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe(projectAId);
    expect(result[0]?.goals).toEqual([{ id: "g-1", title: "Ship fast" }]);
    expect(result[0]?.workspaces).toEqual([]);
  });

  it("overlaps company-scoped project list reads with bounded concurrency <= 4 instead of waiting for projects first", async () => {
    const projectsDeferred = deferred<Array<Record<string, unknown>>>();
    const workspacesDeferred = deferred<Array<Record<string, unknown>>>();
    const taskCountsDeferred = deferred<Array<{ projectId: string | null; count: number }>>();
    const providersDeferred = deferred<null>();
    const goalsDeferred = deferred<Array<{ projectId: string; goalId: string; goalTitle: string }>>();
    const managedDeferred = deferred<Array<Record<string, unknown>>>();
    const budgetsDeferred = deferred<Array<{ scopeId: string; amount: number; windowKind: string }>>();

    let inFlight = 0;
    let maxInFlight = 0;
    const track = <T,>(promise: Promise<T>): Promise<T> => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return promise.finally(() => {
        inFlight -= 1;
      });
    };

    let projectsStarted = false;
    let workspacesStarted = false;
    let taskCountsStarted = false;
    let goalsStarted = false;
    let budgetsStarted = false;

    mocks.listProjectWorkspaceProviders.mockImplementation(() => track(providersDeferred.promise));

    const projectRow = {
      id: projectAId,
      companyId,
      goalId: null,
      name: "Project Alpha",
      description: null,
      status: "in_progress",
      leadAgentId: null,
      decisionOwnerUserId: null,
      targetDate: null,
      color: null,
      pauseReason: null,
      pausedAt: null,
      executionWorkspacePolicy: null,
      legacyEnvironmentId: null,
      visibility: "open",
      privacyOwnerUserId: null,
      personalOwnerUserId: null,
      archivedAt: null,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    };

    const fakeDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === projects) {
            return {
              where: () => {
                projectsStarted = true;
                return track(projectsDeferred.promise);
              },
            };
          }
          if (table === projectWorkspaces) {
            return {
              where: () => ({
                orderBy: () => {
                  workspacesStarted = true;
                  return track(workspacesDeferred.promise);
                },
              }),
            };
          }
          if (table === issues) {
            return {
              where: () => ({
                groupBy: () => {
                  taskCountsStarted = true;
                  return track(taskCountsDeferred.promise);
                },
              }),
            };
          }
          if (table === projectGoals) {
            return {
              innerJoin: () => ({
                where: () => {
                  goalsStarted = true;
                  return track(goalsDeferred.promise);
                },
              }),
            };
          }
          if (table === pluginManagedResources) {
            return {
              innerJoin: () => ({
                where: () => track(managedDeferred.promise),
              }),
            };
          }
          if (table === budgetPolicies) {
            return {
              where: () => {
                budgetsStarted = true;
                return track(budgetsDeferred.promise);
              },
            };
          }
          throw new Error("Unexpected table queried in projectService.list");
        },
      }),
    } as unknown as Db;

    const svc = projectService(fakeDb);
    const pending = svc.list(companyId, { includeArchived: true });

    await vi.waitFor(() => {
      expect(projectsStarted).toBe(true);
      expect(workspacesStarted).toBe(true);
      expect(taskCountsStarted).toBe(true);
      expect(mocks.listProjectWorkspaceProviders).toHaveBeenCalledTimes(1);
    });
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(goalsStarted).toBe(false);
    expect(budgetsStarted).toBe(false);

    projectsDeferred.resolve([projectRow]);
    workspacesDeferred.resolve([]);
    taskCountsDeferred.resolve([{ projectId: projectAId, count: 7 }]);
    providersDeferred.resolve(null);
    goalsDeferred.resolve([{ projectId: projectAId, goalId: "g-1", goalTitle: "Ship fast" }]);
    managedDeferred.resolve([]);
    budgetsDeferred.resolve([{ scopeId: projectAId, amount: 50_000, windowKind: "lifetime" }]);

    const result = await pending;
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: projectAId,
      goals: [{ id: "g-1", title: "Ship fast" }],
      workspaces: [],
      taskCount: 7,
      budget: { amountCents: 50_000, windowKind: "lifetime" },
    });
  });

  it("scopes active-only (includeArchived: false) hydration reads to active project IDs while overlapping providers", async () => {
    const projectsDeferred = deferred<Array<Record<string, unknown>>>();
    const providersDeferred = deferred<null>();

    let workspacesStarted = false;
    let taskCountsStarted = false;
    let goalsStarted = false;
    let managedStarted = false;
    let budgetsStarted = false;

    mocks.listProjectWorkspaceProviders.mockReturnValue(providersDeferred.promise);

    const fakeDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === projects) {
            return { where: () => projectsDeferred.promise };
          }
          if (table === projectWorkspaces) {
            return {
              where: () => ({
                orderBy: () => {
                  workspacesStarted = true;
                  return Promise.resolve([]);
                },
              }),
            };
          }
          if (table === issues) {
            return {
              where: () => ({
                groupBy: () => {
                  taskCountsStarted = true;
                  return Promise.resolve([]);
                },
              }),
            };
          }
          if (table === projectGoals) {
            return {
              innerJoin: () => ({
                where: () => {
                  goalsStarted = true;
                  return Promise.resolve([]);
                },
              }),
            };
          }
          if (table === pluginManagedResources) {
            return {
              innerJoin: () => ({
                where: () => {
                  managedStarted = true;
                  return Promise.resolve([]);
                },
              }),
            };
          }
          if (table === budgetPolicies) {
            return {
              where: () => {
                budgetsStarted = true;
                return Promise.resolve([]);
              },
            };
          }
          throw new Error("Unexpected table queried in active-only projectService.list");
        },
      }),
    } as unknown as Db;

    const svc = projectService(fakeDb);
    const pending = svc.list(companyId, { includeArchived: false });

    await vi.waitFor(() => {
      expect(mocks.listProjectWorkspaceProviders).toHaveBeenCalledTimes(1);
    });
    expect(workspacesStarted).toBe(false);
    expect(taskCountsStarted).toBe(false);
    expect(goalsStarted).toBe(false);
    expect(managedStarted).toBe(false);
    expect(budgetsStarted).toBe(false);

    projectsDeferred.resolve([]);
    providersDeferred.resolve(null);

    const result = await pending;
    expect(result).toEqual([]);
    expect(workspacesStarted).toBe(false);
    expect(taskCountsStarted).toBe(false);
    expect(goalsStarted).toBe(false);
    expect(managedStarted).toBe(false);
    expect(budgetsStarted).toBe(false);
  });

  it("emits compact Server-Timing across board, summary, and non-board project lists with endpoint-gated foldable OTel spans", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    const manager = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(manager);
    trace.setGlobalTracerProvider(provider);

    try {
      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
      mocks.listProjects.mockResolvedValue([
        { id: projectAId, companyId, name: "Open A", visibility: "open" },
        { id: projectBId, companyId, name: "Private B", visibility: "private" },
      ]);
      mocks.decide.mockResolvedValue({
        allowed: true,
        reason: "allow_simple_company_member",
        action: "project:read",
        explanation: "Allowed",
      });
      mocks.decideReads.mockResolvedValue([{ allowed: true }]);

      const boardApp = createRouteApp({
        type: "board",
        userId: "user-1",
        source: "session",
        isInstanceAdmin: false,
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "member", status: "active" }],
      });

      const boardRes = await request(boardApp).get(`/api/companies/${companyId}/projects`).expect(200);
      const boardHeader = String(boardRes.headers["server-timing"] ?? "");
      expect(boardHeader).toMatch(/^paperclip_projects;dur=\d+\.\d+, /);
      expect(boardHeader).toContain("projects_list;dur=");
      expect(boardHeader).toContain("projects_decide;dur=");
      expect(boardHeader).toContain("projects_filter;dur=");
      expect(boardHeader).not.toContain(companyId);
      expect(boardHeader).not.toContain(projectAId);
      expect(exporter.getFinishedSpans()).toHaveLength(0);

      vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "otel-collector.internal:4318");
      mocks.projectDiscoveryCandidateIds.mockResolvedValue([projectAId, projectBId]);
      mocks.listSummaries.mockResolvedValue([
        { id: projectAId, name: "Open A", visibility: "open", status: "in_progress" },
      ]);
      mocks.decideReads.mockResolvedValue([{ allowed: true }]);

      const rootTracer = trace.getTracer("http.server.test");
      await rootTracer.startActiveSpan("GET /api/companies/:companyId/projects", async (httpSpan) => {
        const summaryRes = await request(boardApp)
          .get(`/api/companies/${companyId}/projects?view=summary`)
          .expect(200);
        const summaryHeader = String(summaryRes.headers["server-timing"] ?? "");
        expect(summaryHeader).toMatch(/^paperclip_projects;dur=\d+\.\d+, /);
        expect(summaryHeader).toContain("projects_candidates;dur=");
        expect(summaryHeader).toContain("projects_list;dur=");
        expect(summaryHeader).toContain("projects_filter;dur=");
        httpSpan.end();
      });

      const summarySpans = exporter.getFinishedSpans();
      const byName = new Map(summarySpans.map((span) => [span.name, span]));
      const httpSpan = byName.get("GET /api/companies/:companyId/projects")!;
      const listRootSpan = byName.get("project.list")!;
      const candidatesSpan = byName.get("project.list.candidates")!;
      const listPhaseSpan = byName.get("project.list.list")!;
      const filterSpan = byName.get("project.list.filter")!;

      expect(listRootSpan.instrumentationScope.name).toBe("paperclip.project-read");
      expect(listRootSpan.parentSpanContext?.spanId).toBe(httpSpan.spanContext().spanId);
      expect(candidatesSpan.parentSpanContext?.spanId).toBe(listRootSpan.spanContext().spanId);
      expect(listPhaseSpan.parentSpanContext?.spanId).toBe(listRootSpan.spanContext().spanId);
      expect(filterSpan.parentSpanContext?.spanId).toBe(listRootSpan.spanContext().spanId);
      expect(listRootSpan.attributes).toEqual({
        "paperclip.project_list.view": "summary",
        "paperclip.project_list.count": 1,
      });
      expect(candidatesSpan.status.code).not.toBe(SpanStatusCode.ERROR);

      exporter.reset();
      mocks.listProjects.mockResolvedValue([
        { id: projectAId, companyId, name: "Allowed A", visibility: "open" },
      ]);
      mocks.decideReads.mockResolvedValue([{ allowed: true }]);
      const agentApp = createRouteApp({
        type: "agent",
        agentId: "agent-1",
        companyId,
        runId: "run-1",
      });
      const agentRes = await request(agentApp).get(`/api/companies/${companyId}/projects`).expect(200);
      const agentHeader = String(agentRes.headers["server-timing"] ?? "");
      expect(agentHeader).toMatch(/^paperclip_projects;dur=\d+\.\d+, /);
      expect(agentHeader).toContain("projects_list;dur=");
      expect(agentHeader).toContain("projects_trust;dur=");
      expect(agentHeader).toContain("projects_filter;dur=");
    } finally {
      manager.disable();
      await provider.shutdown();
    }
  });

  it("skips per-project decideReads for open projects on ?view=summary for board actors, checks private projects, and strips internal visibility from response", async () => {
    mocks.projectDiscoveryCandidateIds.mockResolvedValue(null);
    mocks.decide.mockResolvedValue({
      allowed: true,
      reason: "allow_simple_company_member",
      action: "project:read",
      explanation: "Allowed",
    });
    mocks.listSummaries.mockResolvedValue([
      {
        id: projectAId,
        name: "Open Summary A",
        status: "in_progress",
        description: "Summary A",
        descriptionTruncated: false,
        visibility: "open",
      },
      {
        id: projectBId,
        name: "Private Summary B",
        status: "in_progress",
        description: "Summary B",
        descriptionTruncated: false,
        visibility: "private",
      },
    ]);
    mocks.decideReads.mockResolvedValue([{ allowed: false }]);

    const app = createRouteApp({
      type: "board",
      userId: "user-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "member", status: "active" }],
    });

    const res = await request(app)
      .get(`/api/companies/${companyId}/projects?view=summary&limit=50`)
      .expect(200);
    expect(res.body).toEqual({
      projects: [
        {
          id: projectAId,
          name: "Open Summary A",
          status: "in_progress",
          description: "Summary A",
          descriptionTruncated: false,
        },
      ],
      nextCursor: null,
    });
    expect(res.body.projects[0]).not.toHaveProperty("visibility");
    expect(mocks.decideReads).toHaveBeenCalledTimes(1);
    expect(mocks.decideReads).toHaveBeenCalledWith(
      expect.objectContaining({ type: "board", userId: "user-1" }),
      [{ type: "project", companyId, projectId: projectBId }],
    );

    mocks.decideReads.mockReset();
    mocks.listSummaries.mockResolvedValue([
      {
        id: projectAId,
        name: "Open Summary A",
        status: "in_progress",
        description: null,
        descriptionTruncated: false,
        visibility: "open",
      },
    ]);
    const allOpenRes = await request(app)
      .get(`/api/companies/${companyId}/projects?view=summary&limit=50`)
      .expect(200);
    expect(allOpenRes.body.projects).toHaveLength(1);
    expect(allOpenRes.body.projects[0]).not.toHaveProperty("visibility");
    expect(mocks.decideReads).not.toHaveBeenCalled();
  });
});

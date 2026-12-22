import { beforeEach, describe, expect, it, vi } from "vitest";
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
  listProjectWorkspaceProviders: vi.fn(),
  listCurrentRuntimeServicesForProjectWorkspaces: vi.fn(),
}));

vi.mock("../services/project-workspace-provider.js", () => ({
  listProjectWorkspaceProviders: (...args: unknown[]) => mocks.listProjectWorkspaceProviders(...args),
  resolveProjectWorkspaceProvider: vi.fn((_policy: unknown, _providers: unknown, hasGitSource: boolean) => ({
    source: "core",
    pluginId: null,
    displayName: "Core / local",
    requiresGitAuthorization: false,
    providers: [],
    effectivePolicy: null,
    error: hasGitSource ? null : null,
  })),
}));

vi.mock("../services/workspace-runtime-read-model.js", () => ({
  listCurrentRuntimeServicesForProjectWorkspaces: (...args: unknown[]) =>
    mocks.listCurrentRuntimeServicesForProjectWorkspaces(...args),
}));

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

function makeProjectRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    companyId: "11111111-1111-4111-8111-111111111111",
    goalId: null,
    name: "Project Alpha",
    description: "Active project",
    status: "in_progress",
    leadAgentId: null,
    decisionOwnerUserId: null,
    targetDate: null,
    color: "#2266aa",
    pauseReason: null,
    pausedAt: null,
    executionWorkspacePolicy: null,
    legacyEnvironmentId: "legacy-env-id",
    visibility: "open",
    privacyOwnerUserId: null,
    personalOwnerUserId: null,
    archivedAt: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-02T00:00:00.000Z"),
    ...overrides,
  };
}

function makeWorkspaceRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "ws-1",
    companyId: "11111111-1111-4111-8111-111111111111",
    projectId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    name: "Primary Repo",
    sourceType: "git_repo",
    cwd: "/tmp/alpha",
    repoUrl: "https://github.com/example/alpha.git",
    repoRef: "main",
    defaultRef: "main",
    visibility: "default",
    setupCommand: null,
    cleanupCommand: null,
    remoteProvider: null,
    remoteWorkspaceRef: null,
    sharedWorkspaceKey: null,
    metadata: null,
    isPrimary: true,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-02T00:00:00.000Z"),
    ...overrides,
  };
}

function makeRuntimeServiceRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "rt-1",
    companyId: "11111111-1111-4111-8111-111111111111",
    projectId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    projectWorkspaceId: "ws-1",
    executionWorkspaceId: null,
    issueId: null,
    scopeType: "project_workspace",
    scopeId: "ws-1",
    serviceName: "web",
    status: "running",
    lifecycle: "shared",
    reuseKey: "web:ws-1",
    command: "pnpm dev",
    cwd: "/tmp/alpha",
    port: 3000,
    url: "http://localhost:3000",
    provider: "local_process",
    providerRef: null,
    ownerAgentId: null,
    startedByRunId: null,
    lastUsedAt: new Date("2026-01-02T00:00:00.000Z"),
    startedAt: new Date("2026-01-02T00:00:00.000Z"),
    stoppedAt: null,
    stopPolicy: null,
    healthStatus: "healthy",
    createdAt: new Date("2026-01-02T00:00:00.000Z"),
    updatedAt: new Date("2026-01-02T00:00:00.000Z"),
    ...overrides,
  };
}

describe("projectService.list includeArchived bounded wave overlap", () => {
  const companyId = "11111111-1111-4111-8111-111111111111";
  const activeProjectId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const archivedProjectId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  beforeEach(() => {
    mocks.listProjectWorkspaceProviders.mockReset().mockResolvedValue([]);
    mocks.listCurrentRuntimeServicesForProjectWorkspaces.mockReset().mockResolvedValue(new Map());
  });

  it("overlaps goals, managed resources, and budgets with slow task counts and workspace runtime services while keeping concurrency <= 4", async () => {
    const projectsDeferred = deferred<Array<Record<string, unknown>>>();
    const workspacesDeferred = deferred<Array<Record<string, unknown>>>();
    const runtimeServicesDeferred = deferred<Map<string, Array<Record<string, unknown>>>>();
    const taskCountsDeferred = deferred<Array<{ projectId: string | null; count: number }>>();
    const providersDeferred = deferred<unknown[]>();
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

    let goalsStarted = false;
    let managedStarted = false;
    let budgetsStarted = false;
    let runtimeServicesStarted = false;

    mocks.listProjectWorkspaceProviders.mockImplementation(() => track(providersDeferred.promise));
    mocks.listCurrentRuntimeServicesForProjectWorkspaces.mockImplementation(() => {
      runtimeServicesStarted = true;
      return track(runtimeServicesDeferred.promise);
    });

    const fakeDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === projects) {
            return { where: () => track(projectsDeferred.promise) };
          }
          if (table === projectWorkspaces) {
            return {
              where: () => ({
                orderBy: () => track(workspacesDeferred.promise),
              }),
            };
          }
          if (table === issues) {
            return {
              where: () => ({
                groupBy: () => track(taskCountsDeferred.promise),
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
                where: () => {
                  managedStarted = true;
                  return track(managedDeferred.promise);
                },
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
          throw new Error("Unexpected table queried");
        },
      }),
    } as unknown as Db;

    const svc = projectService(fakeDb);
    const pending = svc.list(companyId, { includeArchived: true });

    await vi.waitFor(() => {
      expect(maxInFlight).toBe(4);
    });

    providersDeferred.resolve([]);
    await vi.waitFor(() => {
      expect(goalsStarted).toBe(true);
    });
    expect(maxInFlight).toBeLessThanOrEqual(4);

    workspacesDeferred.resolve([makeWorkspaceRow({ id: "ws-1", projectId: activeProjectId })]);
    await vi.waitFor(() => {
      expect(runtimeServicesStarted).toBe(true);
    });

    goalsDeferred.resolve([{ projectId: activeProjectId, goalId: "g-1", goalTitle: "Ship fast" }]);
    await vi.waitFor(() => {
      expect(managedStarted).toBe(true);
    });

    managedDeferred.resolve([]);
    await vi.waitFor(() => {
      expect(budgetsStarted).toBe(true);
    });
    expect(maxInFlight).toBeLessThanOrEqual(4);

    projectsDeferred.resolve([makeProjectRow({ id: activeProjectId })]);
    runtimeServicesDeferred.resolve(new Map([["ws-1", [makeRuntimeServiceRow()]]]));
    taskCountsDeferred.resolve([{ projectId: activeProjectId, count: 4 }]);
    budgetsDeferred.resolve([{ scopeId: activeProjectId, amount: 25_000, windowKind: "monthly" }]);

    const result = await pending;
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(result).toHaveLength(1);
    expect(result[0]?.goals).toEqual([{ id: "g-1", title: "Ship fast" }]);
    expect(result[0]?.workspaces[0]?.runtimeServices).toHaveLength(1);
    expect(result[0]?.taskCount).toBe(4);
    expect(result[0]?.budget).toEqual({ amountCents: 25_000, windowKind: "monthly" });
  });

  it("hydrates active and archived projects with goals, workspaces, runtime services, managed plugin metadata, budgets, and task counts", async () => {
    const activeRow = makeProjectRow({ id: activeProjectId, name: "Active Alpha", archivedAt: null });
    const archivedRow = makeProjectRow({
      id: archivedProjectId,
      name: "Archived Beta",
      status: "completed",
      archivedAt: new Date("2026-02-01T00:00:00.000Z"),
    });
    const activeWs = makeWorkspaceRow({ id: "ws-active", projectId: activeProjectId, isPrimary: true });
    const archivedWs = makeWorkspaceRow({
      id: "ws-archived",
      projectId: archivedProjectId,
      name: "Archived Repo",
      cwd: "/tmp/beta",
      repoUrl: null,
      isPrimary: true,
    });
    const rtRow = makeRuntimeServiceRow({ id: "rt-active", projectWorkspaceId: "ws-active" });

    mocks.listProjectWorkspaceProviders.mockResolvedValue([]);
    mocks.listCurrentRuntimeServicesForProjectWorkspaces.mockResolvedValue(new Map([["ws-active", [rtRow]]]));

    const managedCreatedAt = new Date("2026-01-03T00:00:00.000Z");
    const managedUpdatedAt = new Date("2026-01-04T00:00:00.000Z");

    const fakeDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === projects) {
            return { where: () => Promise.resolve([activeRow, archivedRow]) };
          }
          if (table === projectWorkspaces) {
            return { where: () => ({ orderBy: () => Promise.resolve([activeWs, archivedWs]) }) };
          }
          if (table === issues) {
            return {
              where: () => ({
                groupBy: () => Promise.resolve([{ projectId: activeProjectId, count: 9 }]),
              }),
            };
          }
          if (table === projectGoals) {
            return {
              innerJoin: () => ({
                where: () =>
                  Promise.resolve([
                    { projectId: activeProjectId, goalId: "g-1", goalTitle: "Goal One" },
                    { projectId: archivedProjectId, goalId: "g-2", goalTitle: "Goal Two" },
                  ]),
              }),
            };
          }
          if (table === pluginManagedResources) {
            return {
              innerJoin: () => ({
                where: () =>
                  Promise.resolve([
                    {
                      id: "pmr-1",
                      pluginId: "plugin-1",
                      pluginKey: "demo-plugin",
                      manifestJson: { displayName: "Demo Plugin" },
                      resourceKind: "project",
                      resourceKey: "alpha-key",
                      resourceId: activeProjectId,
                      defaultsJson: { autoSync: true },
                      createdAt: managedCreatedAt,
                      updatedAt: managedUpdatedAt,
                    },
                  ]),
              }),
            };
          }
          if (table === budgetPolicies) {
            return {
              where: () =>
                Promise.resolve([
                  { scopeId: activeProjectId, amount: 12_000, windowKind: "lifetime" },
                  { scopeId: archivedProjectId, amount: 0, windowKind: "monthly" },
                ]),
            };
          }
          throw new Error("Unexpected table queried");
        },
      }),
    } as unknown as Db;

    const result = await projectService(fakeDb).list(companyId, { includeArchived: true });

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      id: activeProjectId,
      name: "Active Alpha",
      goalIds: ["g-1"],
      goals: [{ id: "g-1", title: "Goal One" }],
      taskCount: 9,
      budget: { amountCents: 12_000, windowKind: "lifetime" },
      managedByPlugin: {
        id: "pmr-1",
        pluginId: "plugin-1",
        pluginKey: "demo-plugin",
        pluginDisplayName: "Demo Plugin",
        resourceKind: "project",
        resourceKey: "alpha-key",
        defaultsJson: { autoSync: true },
        createdAt: managedCreatedAt,
        updatedAt: managedUpdatedAt,
      },
    });
    expect(result[0]).not.toHaveProperty("legacyEnvironmentId");
    expect(result[0]?.primaryWorkspace?.id).toBe("ws-active");
    expect(result[0]?.primaryWorkspace?.runtimeServices?.map((s) => s.id)).toEqual(["rt-active"]);

    expect(result[1]).toMatchObject({
      id: archivedProjectId,
      name: "Archived Beta",
      goalIds: ["g-2"],
      goals: [{ id: "g-2", title: "Goal Two" }],
      taskCount: 0,
      budget: null,
      managedByPlugin: null,
    });
    expect(result[1]?.primaryWorkspace?.id).toBe("ws-archived");
    expect(result[1]?.primaryWorkspace?.runtimeServices).toEqual([]);
  });

  it("returns an empty array and skips queued secondary reads when projects is empty", async () => {
    const projectsDeferred = deferred<Array<Record<string, unknown>>>();
    const workspacesDeferred = deferred<Array<Record<string, unknown>>>();
    const taskCountsDeferred = deferred<Array<{ projectId: string | null; count: number }>>();
    const providersDeferred = deferred<unknown[]>();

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
            return { where: () => ({ orderBy: () => workspacesDeferred.promise }) };
          }
          if (table === issues) {
            return { where: () => ({ groupBy: () => taskCountsDeferred.promise }) };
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
          throw new Error("Unexpected table queried");
        },
      }),
    } as unknown as Db;

    const pending = projectService(fakeDb).list(companyId, { includeArchived: true });

    projectsDeferred.resolve([]);
    workspacesDeferred.resolve([]);
    taskCountsDeferred.resolve([]);
    providersDeferred.resolve([]);

    const result = await pending;
    expect(result).toEqual([]);
    expect(goalsStarted).toBe(false);
    expect(managedStarted).toBe(false);
    expect(budgetsStarted).toBe(false);
  });

  it("fails fast on query failure while a sibling read stays pending and leaks no unhandled rejections", async () => {
    const projectsDeferred = deferred<Array<Record<string, unknown>>>();
    const workspacesDeferred = deferred<Array<Record<string, unknown>>>();
    const neverSettlingTaskCounts = new Promise<Array<{ projectId: string | null; count: number }>>(() => {});
    const providersDeferred = deferred<unknown[]>();

    let goalsStarted = false;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    mocks.listProjectWorkspaceProviders.mockReturnValue(providersDeferred.promise);

    const fakeDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === projects) return { where: () => projectsDeferred.promise };
          if (table === projectWorkspaces) return { where: () => ({ orderBy: () => workspacesDeferred.promise }) };
          if (table === issues) return { where: () => ({ groupBy: () => neverSettlingTaskCounts }) };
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
          return {
            innerJoin: () => ({ where: () => Promise.resolve([]) }),
            where: () => Promise.resolve([]),
          };
        },
      }),
    } as unknown as Db;

    try {
      const pending = projectService(fakeDb).list(companyId, { includeArchived: true });
      projectsDeferred.reject(new Error("projects failed"));

      await expect(pending).rejects.toThrow("projects failed");

      workspacesDeferred.reject(new Error("workspaces failed"));
      providersDeferred.resolve([]);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(goalsStarted).toBe(false);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

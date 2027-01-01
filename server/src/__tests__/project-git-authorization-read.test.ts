import { beforeEach, describe, expect, it, vi } from "vitest";
import { companyMemberships, projects, projectWorkspaces, type Db } from "@paperclipai/db";
import { unprocessable } from "../errors.js";

const mocks = vi.hoisted(() => ({
  loadProjectRepositoryVisibility: vi.fn(),
}));

vi.mock("../services/project-repositories.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/project-repositories.js")>()),
  loadProjectRepositoryVisibility: (...args: unknown[]) => mocks.loadProjectRepositoryVisibility(...args),
}));

import { projectGitAuthorizationService } from "../services/project-git-authorization.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("projectGitAuthorizationService.read parallelism", () => {
  beforeEach(() => {
    mocks.loadProjectRepositoryVisibility.mockReset();
  });

  it("starts independent DB queries and per-workspace visibility checks concurrently", async () => {
    const projectGate = deferred<Array<Record<string, unknown>>>();
    const membershipGate = deferred<Array<Record<string, unknown>>>();
    const workspacesGate = deferred<Array<Record<string, unknown>>>();
    const visibilityLoaderGate = deferred<(workspace: { repoUrl?: string | null }) => Promise<boolean>>();

    const startedQueries: string[] = [];
    const db = {
      select: () => ({
        from: (table: unknown) => ({
          where: () => {
            if (table === projects) {
              startedQueries.push("projects");
              return projectGate.promise;
            }
            if (table === companyMemberships) {
              startedQueries.push("companyMemberships");
              return membershipGate.promise;
            }
            if (table === projectWorkspaces) {
              startedQueries.push("projectWorkspaces");
              return workspacesGate.promise;
            }
            return Promise.resolve([]);
          },
        }),
      }),
    } as unknown as Db;

    mocks.loadProjectRepositoryVisibility.mockImplementation(() => {
      startedQueries.push("visibilityLoader");
      return visibilityLoaderGate.promise;
    });

    const readPromise = projectGitAuthorizationService(db).read("company-1", "project-1", "user-1");

    // All four independent lookups must be initiated before any of them resolves.
    await Promise.resolve();
    expect(startedQueries).toEqual(
      expect.arrayContaining(["projects", "companyMemberships", "projectWorkspaces", "visibilityLoader"]),
    );

    const startedRepoChecks: string[] = [];
    const repoGateA = deferred<boolean>();
    const repoGateB = deferred<boolean>();

    projectGate.resolve([
      { id: "project-1", companyId: "company-1", archivedAt: null, gitAuthorizationGrantId: null, gitAuthorizedByUserId: null },
    ]);
    membershipGate.resolve([]);
    workspacesGate.resolve([
      { id: "ws-1", repoUrl: "https://github.com/acme/repo-a", metadata: null },
      { id: "ws-2", repoUrl: "https://github.com/acme/repo-b", metadata: null },
    ]);
    visibilityLoaderGate.resolve((workspace) => {
      startedRepoChecks.push(workspace.repoUrl ?? "");
      return workspace.repoUrl?.endsWith("repo-a") ? repoGateA.promise : repoGateB.promise;
    });

    // Both per-workspace visibility checks must start concurrently before either settles.
    await vi.waitFor(() => {
      expect(startedRepoChecks).toEqual([
        "https://github.com/acme/repo-a",
        "https://github.com/acme/repo-b",
      ]);
    });

    repoGateA.resolve(false);
    repoGateB.reject(unprocessable("visibility is unavailable"));

    const result = await readPromise;
    expect(result).toEqual({
      grantId: null,
      authorizedByUserId: null,
      authorizedRepositoryIds: [],
      options: [],
    });
  });

  it("preserves 404 when the project does not exist in the company", async () => {
    const db = {
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
    } as unknown as Db;
    mocks.loadProjectRepositoryVisibility.mockResolvedValue(async () => true);

    await expect(projectGitAuthorizationService(db).read("company-1", "missing-project", "user-1")).rejects.toMatchObject({
      status: 404,
      message: "Active project not found",
    });
  });

  it("bypasses the public repository discovery cache in requiresAuthorization", async () => {
    const db = {
      select: () => ({
        from: (table: unknown) => ({
          where: async () => {
            if (table === projects) {
              return [{ id: "project-1", companyId: "company-1", archivedAt: null, gitAuthorizationGrantId: null, gitAuthorizedByUserId: null }];
            }
            if (table === projectWorkspaces) {
              return [{ id: "ws-1", repoUrl: "https://github.com/acme/flipped-private", metadata: null }];
            }
            return [];
          },
        }),
      }),
    } as unknown as Db;
    mocks.loadProjectRepositoryVisibility.mockResolvedValue(async () => true);

    expect(await projectGitAuthorizationService(db).requiresAuthorization("company-1", "project-1")).toBe(true);
    expect(mocks.loadProjectRepositoryVisibility).toHaveBeenCalledWith(db, "company-1", { bypassDiscoveryCache: true });
  });
});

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
  resolveProjectWorkspaceProvider: vi.fn(() => ({
    source: "core",
    pluginId: null,
    displayName: "Core / local",
    requiresGitAuthorization: false,
    providers: [],
    effectivePolicy: null,
    error: null,
  })),
}));

vi.mock("../services/workspace-runtime-read-model.js", () => ({
  listCurrentRuntimeServicesForProjectWorkspaces: (...args: unknown[]) =>
    mocks.listCurrentRuntimeServicesForProjectWorkspaces(...args),
}));

import { isProxyAuthenticationTimeout, isTransientDbConnectionError } from "../database-retry.js";
import { projectService } from "../services/projects.js";

const companyId = "11111111-1111-4111-8111-111111111111";
const projectId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function proxyAuthenticationTimeout(): Error {
  const proxy = Object.assign(new Error("Authentication timed out"), {
    name: "PostgresError",
    code: "XX000",
    severity: "ERROR",
  });
  return new Error(
    `Failed query: select "plugins"."id" from "plugins" left join "plugin_company_settings" on ("plugin_company_settings"."company_id" = $1) where "plugins"."status" not in ($2, $3)\nparams: ${companyId},disabled,uninstalled`,
    { cause: proxy },
  );
}

function projectRow() {
  return {
    id: projectId,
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
    updatedAt: new Date("2026-01-02T00:00:00.000Z"),
  };
}

function fakeDb(extra: Record<string, unknown> = {}): Db {
  return {
    ...extra,
    select: () => ({
      from: (table: unknown) => {
        if (table === projects) return { where: () => Promise.resolve([projectRow()]) };
        if (table === projectWorkspaces) return { where: () => ({ orderBy: () => Promise.resolve([]) }) };
        if (table === issues) return { where: () => ({ groupBy: () => Promise.resolve([{ projectId, count: 2 }]) }) };
        if (table === projectGoals) return { innerJoin: () => ({ where: () => Promise.resolve([]) }) };
        if (table === pluginManagedResources) return { innerJoin: () => ({ where: () => Promise.resolve([]) }) };
        if (table === budgetPolicies) return { where: () => Promise.resolve([]) };
        throw new Error("Unexpected table queried");
      },
    }),
  } as unknown as Db;
}

describe("Neon proxy authentication timeout classification", () => {
  it("treats the proxy's startup authentication timeout as a transient connection failure", () => {
    expect(isProxyAuthenticationTimeout(proxyAuthenticationTimeout())).toBe(true);
    expect(isTransientDbConnectionError(proxyAuthenticationTimeout())).toBe(true);
  });

  it("does not treat the same text with another code or another XX000 error as transient", () => {
    const otherCode = Object.assign(new Error("Authentication timed out"), { code: "28P01" });
    const otherInternal = Object.assign(new Error("Authentication timed out after retry"), { code: "XX000" });
    for (const error of [otherCode, otherInternal]) {
      const wrapped = new Error("Failed query: select 1", { cause: error });
      expect(isProxyAuthenticationTimeout(wrapped)).toBe(false);
      expect(isTransientDbConnectionError(wrapped)).toBe(false);
    }
  });
});

describe("projectService.list after a proxy authentication timeout", () => {
  beforeEach(() => {
    mocks.listProjectWorkspaceProviders.mockReset();
    mocks.listCurrentRuntimeServicesForProjectWorkspaces.mockReset().mockResolvedValue(new Map());
  });

  for (const includeArchived of [true, false]) {
    it(`replays the read-only list (includeArchived: ${includeArchived})`, async () => {
      mocks.listProjectWorkspaceProviders
        .mockRejectedValueOnce(proxyAuthenticationTimeout())
        .mockResolvedValue([]);

      const result = await projectService(fakeDb()).list(companyId, { includeArchived });

      expect(result.map((project) => project.id)).toEqual([projectId]);
      expect(result[0]?.taskCount).toBe(2);
      expect(mocks.listProjectWorkspaceProviders).toHaveBeenCalledTimes(2);
    });
  }

  it("still fails after three attempts when the timeout persists", async () => {
    mocks.listProjectWorkspaceProviders.mockImplementation(() => Promise.reject(proxyAuthenticationTimeout()));

    await expect(projectService(fakeDb()).list(companyId)).rejects.toThrow(/Failed query: select "plugins"/);
    expect(mocks.listProjectWorkspaceProviders).toHaveBeenCalledTimes(3);
  });

  it("does not replay a failure that is not a connection failure", async () => {
    mocks.listProjectWorkspaceProviders.mockRejectedValue(new Error("relation \"plugins\" does not exist"));

    await expect(projectService(fakeDb()).list(companyId)).rejects.toThrow(/does not exist/);
    expect(mocks.listProjectWorkspaceProviders).toHaveBeenCalledTimes(1);
  });

  it("does not replay on a transaction handle", async () => {
    mocks.listProjectWorkspaceProviders.mockRejectedValue(proxyAuthenticationTimeout());

    await expect(projectService(fakeDb({ rollback: () => undefined })).list(companyId)).rejects.toThrow(
      /Failed query: select "plugins"/,
    );
    expect(mocks.listProjectWorkspaceProviders).toHaveBeenCalledTimes(1);
  });
});

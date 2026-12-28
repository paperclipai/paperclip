import { afterEach, describe, expect, it, vi } from "vitest";
import { agents, builtInManagedResources } from "@paperclipai/db";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  listEnvironments: vi.fn(),
  listWorkspaceProviders: vi.fn(),
  projectStorageForEnvironment: vi.fn(),
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({ get: mocks.getSettings }),
}));

vi.mock("../services/environments.js", () => ({
  environmentService: () => ({ list: mocks.listEnvironments }),
}));

vi.mock("../services/project-workspace-provider.js", () => ({
  listProjectWorkspaceProviders: mocks.listWorkspaceProviders,
  projectStorageForEnvironment: (...args: unknown[]) => mocks.projectStorageForEnvironment(...args),
}));

import { projectEnvironmentOptions } from "../services/project-environments.js";

function createFakeDb(onAgentsQuery: () => Promise<Array<{ environmentId: string | null }>>) {
  return {
    select: () => ({
      from: (table: unknown) => {
        if (table === builtInManagedResources) {
          return {
            where: () => Promise.resolve([]),
          };
        }
        if (table === agents) {
          return {
            where: () => onAgentsQuery(),
            innerJoin: () => ({
              where: () => onAgentsQuery(),
            }),
          };
        }
        throw new Error(`Unexpected table: ${String(table)}`);
      },
    }),
  } as any;
}

describe("projectEnvironmentOptions instance default and ordering", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("ignores agentId and userId overrides without querying agents and uses the instance default", async () => {
    let actorQueryCount = 0;
    mocks.getSettings.mockResolvedValue({
      defaultEnvironmentId: "env-default",
      general: { executionMode: "local" },
      experimental: {},
    });
    mocks.listEnvironments.mockResolvedValue([
      { id: "env-azure", name: "Azure Foundry Computer", driver: "plugin", metadata: {} },
      { id: "env-default", name: "Paperclip Computer", driver: "plugin", metadata: {} },
    ]);
    mocks.listWorkspaceProviders.mockResolvedValue([]);
    mocks.projectStorageForEnvironment.mockImplementation((env: { id: string }) => ({
      pluginId: env.id === "env-azure" ? "plugin-azure" : "plugin-paperclip",
    }));

    const db = createFakeDb(() => {
      actorQueryCount += 1;
      return Promise.resolve([{ environmentId: "env-azure" }]);
    });

    for (const actor of [{}, { agentId: "agent-1" }, { userId: "user-1" }]) {
      const result = await projectEnvironmentOptions(db, "company-1", actor);
      expect(result.defaultEnvironmentId).toBe("env-default");
      expect(result.groups.map((group) => group.storageProviderPluginId)).toEqual([
        "plugin-paperclip",
        "plugin-azure",
      ]);
      expect(result.groups[0]?.environments.map((env) => env.id)).toEqual(["env-default"]);
    }
    expect(actorQueryCount).toBe(0);
  });

  it("pins the default environment first within its own storage group and sorts siblings alphabetically", async () => {
    mocks.getSettings.mockResolvedValue({
      defaultEnvironmentId: "env-paperclip",
      general: { executionMode: "local" },
      experimental: {},
    });
    mocks.listEnvironments.mockResolvedValue([
      { id: "env-azure", name: "Azure Sandbox", driver: "sandbox", metadata: {} },
      { id: "env-zebra", name: "Zebra Sandbox", driver: "sandbox", metadata: {} },
      { id: "env-paperclip", name: "Paperclip Sandbox", driver: "sandbox", metadata: {} },
    ]);
    mocks.listWorkspaceProviders.mockResolvedValue([]);
    mocks.projectStorageForEnvironment.mockReturnValue({ pluginId: null });

    const db = createFakeDb(() => Promise.resolve([]));
    const result = await projectEnvironmentOptions(db, "company-1");
    expect(result.defaultEnvironmentId).toBe("env-paperclip");
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]?.environments.map((env) => env.name)).toEqual([
      "Paperclip Sandbox",
      "Azure Sandbox",
      "Zebra Sandbox",
    ]);
  });
});

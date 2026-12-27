import { afterEach, describe, expect, it, vi } from "vitest";
import { agents, builtInManagedResources } from "@paperclipai/db";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  listEnvironments: vi.fn(),
  listWorkspaceProviders: vi.fn(),
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({ get: mocks.getSettings }),
}));

vi.mock("../services/environments.js", () => ({
  environmentService: () => ({ list: mocks.listEnvironments }),
}));

vi.mock("../services/project-workspace-provider.js", () => ({
  listProjectWorkspaceProviders: mocks.listWorkspaceProviders,
  projectStorageForEnvironment: () => ({ pluginId: null }),
}));

import { projectEnvironmentOptions } from "../services/project-environments.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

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

describe("projectEnvironmentOptions parallel actor preference lookup", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("starts the agent default-environment query in the same parallel wave as settings/environments", async () => {
    const settingsDeferred = createDeferred<{
      defaultEnvironmentId: string;
      general: { executionMode: string };
      experimental: Record<string, unknown>;
    }>();
    let actorQueryStarted = false;

    mocks.getSettings.mockReturnValue(settingsDeferred.promise);
    mocks.listEnvironments.mockResolvedValue([
      { id: "env-default", name: "Default", driver: "local", metadata: {} },
      { id: "env-agent", name: "Agent Env", driver: "local", metadata: {} },
    ]);
    mocks.listWorkspaceProviders.mockResolvedValue([]);

    const db = createFakeDb(() => {
      actorQueryStarted = true;
      return Promise.resolve([{ environmentId: "env-agent" }]);
    });

    const pending = projectEnvironmentOptions(db, "company-1", { agentId: "agent-1" });
    await Promise.resolve();

    // Must already be dispatched before settings resolves (same Promise.all wave).
    expect(actorQueryStarted).toBe(true);

    settingsDeferred.resolve({
      defaultEnvironmentId: "env-default",
      general: { executionMode: "local" },
      experimental: {},
    });

    const result = await pending;
    expect(result.defaultEnvironmentId).toBe("env-agent");
  });

  it("starts the user primary-agent default-environment query in the same parallel wave", async () => {
    const settingsDeferred = createDeferred<{
      defaultEnvironmentId: string;
      general: { executionMode: string };
      experimental: Record<string, unknown>;
    }>();
    let actorQueryStarted = false;

    mocks.getSettings.mockReturnValue(settingsDeferred.promise);
    mocks.listEnvironments.mockResolvedValue([
      { id: "env-default", name: "Default", driver: "local", metadata: {} },
      { id: "env-user", name: "User Env", driver: "local", metadata: {} },
    ]);
    mocks.listWorkspaceProviders.mockResolvedValue([]);

    const db = createFakeDb(() => {
      actorQueryStarted = true;
      return Promise.resolve([{ environmentId: "env-user" }]);
    });

    const pending = projectEnvironmentOptions(db, "company-1", { userId: "user-1" });
    await Promise.resolve();

    expect(actorQueryStarted).toBe(true);

    settingsDeferred.resolve({
      defaultEnvironmentId: "env-default",
      general: { executionMode: "local" },
      experimental: {},
    });

    const result = await pending;
    expect(result.defaultEnvironmentId).toBe("env-user");
  });

  it("skips the actor query when neither agentId nor userId is provided", async () => {
    let actorQueryCount = 0;
    mocks.getSettings.mockResolvedValue({
      defaultEnvironmentId: "env-default",
      general: { executionMode: "local" },
      experimental: {},
    });
    mocks.listEnvironments.mockResolvedValue([
      { id: "env-default", name: "Default", driver: "local", metadata: {} },
    ]);
    mocks.listWorkspaceProviders.mockResolvedValue([]);

    const db = createFakeDb(() => {
      actorQueryCount += 1;
      return Promise.resolve([]);
    });

    const result = await projectEnvironmentOptions(db, "company-1");
    expect(actorQueryCount).toBe(0);
    expect(result.defaultEnvironmentId).toBe("env-default");
  });
});

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  heartbeatRuns,
  issues,
  pluginCompanySettings,
  plugins,
  toolConnections,
} from "@paperclipai/db";
import type { TrialInferenceStatusResult } from "@paperclipai/plugin-sdk";
import { createCloudTrialInferenceController } from "../services/cloud-trial-inference.js";
import { resolveHeldTrialIssues } from "../services/cloud-trial-status.js";
import { createCloudTrialState } from "../services/cloud-trial-types.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { createManagedTrialPluginEnv } from "./helpers/trial-inference-plugin-fixture.js";

const PLUGIN_ID = "00000000-0000-0000-0000-000000000090";
const CATALOG_KEY = "managed-trial-provider";
const PLUGIN_KEY = "example.managed-trial-provider";

let MANAGED_ENV: Record<string, string> = {};
let cleanupManagedCatalog: (() => Promise<void>) | undefined;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("getCompanyStatus parallel lookup overlap", () => {
  beforeAll(async () => {
    const catalog = await createManagedTrialPluginEnv(CATALOG_KEY, PLUGIN_KEY);
    MANAGED_ENV = catalog.env;
    cleanupManagedCatalog = catalog.cleanup;
  });

  afterAll(async () => {
    await cleanupManagedCatalog?.();
  });

  it("overlaps plugin status RPC with agents query in wave 1 and overlaps blockedRun with heldIssues in wave 2", async () => {
    const companyId = "00000000-0000-0000-0000-000000000010";
    const agentId = "00000000-0000-0000-0000-000000000020";

    const pluginStatusGate = deferred<TrialInferenceStatusResult>();
    const agentsGate = deferred<Array<Record<string, unknown>>>();
    const runsGate = deferred<Array<Record<string, unknown>>>();
    const connectionsGate = deferred<Array<{ id: string }>>();
    const heldIssuesGate = deferred<Array<Record<string, unknown>>>();

    const started: string[] = [];

    const fakeDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === plugins) {
            return {
              where: () => ({
                orderBy: async () => [
                  {
                    id: PLUGIN_ID,
                    pluginKey: PLUGIN_KEY,
                    manifestJson: { capabilities: ["ai.trial.provide"] },
                  },
                ],
              }),
            };
          }
          if (table === pluginCompanySettings) {
            return {
              where: async () => [],
            };
          }
          if (table === agents) {
            started.push("agents");
            return {
              where: () => agentsGate.promise,
            };
          }
          if (table === heartbeatRuns) {
            started.push("heartbeatRuns");
            return {
              where: () => ({
                orderBy: () => ({
                  limit: () => runsGate.promise,
                }),
              }),
            };
          }
          if (table === toolConnections) {
            started.push("toolConnections");
            return {
              where: () => ({
                limit: () => connectionsGate.promise,
              }),
            };
          }
          if (table === issues) {
            started.push("heldIssues");
            return {
              innerJoin: () => ({
                where: () => ({
                  orderBy: () => heldIssuesGate.promise,
                }),
              }),
              where: () => heldIssuesGate.promise,
            };
          }
          return {
            where: () => Promise.resolve([]),
            limit: () => Promise.resolve([]),
          };
        },
      }),
    } as never;

    const workerManager = {
      isRunning: vi.fn((id: string) => id === PLUGIN_ID),
      getWorker: vi.fn((id: string) =>
        id === PLUGIN_ID
          ? { supportedMethods: ["getTrialInferenceStatus", "resolveTrialInferenceCredentials"] }
          : undefined,
      ),
      call: vi.fn((_id: string, method: string) => {
        if (method === "getTrialInferenceStatus") {
          started.push("pluginStatus");
          return pluginStatusGate.promise;
        }
        throw new Error(`Unexpected RPC method: ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    const controller = createCloudTrialInferenceController({
      env: MANAGED_ENV,
      workerManager,
    });

    const statusPromise = controller.getCompanyStatus(fakeDb, companyId, {
      refreshUsage: false,
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toContain("pluginStatus");
    expect(started).toContain("agents");

    pluginStatusGate.resolve({
      enabled: true,
      exhausted: false,
      model: "openrouter/openai/gpt-6-luna",
      limitUsd: 1.0,
      usageUsd: 0.1,
      remainingBudgetUsd: 0.9,
    });
    agentsGate.resolve([
      {
        id: agentId,
        companyId,
        name: "Starter Agent",
        role: "general",
        title: null,
        runtimeConfig: { cloudTrialInference: true },
        createdByUserId: null,
        lifecycleState: "active",
        pauseReason: null,
      },
    ]);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toContain("heartbeatRuns");
    expect(started).toContain("toolConnections");
    expect(started).not.toContain("heldIssues");

    connectionsGate.resolve([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toContain("heldIssues");

    runsGate.resolve([]);
    heldIssuesGate.resolve([]);

    const status = await statusPromise;
    expect(status.enabled).toBe(true);
    expect(status.status).toBe("active");
    expect(status.trialAgentIds).toEqual([agentId]);
    expect(status.heldIssueIds).toEqual([]);
    expect(status.blockedRun).toBeNull();
  });

  it("observes a hold created while the active AI connection lookup is pending", async () => {
    const companyId = "00000000-0000-0000-0000-000000000012";
    const state = createCloudTrialState({ env: {} });
    const connectionsGate = deferred<Array<{ id: string }>>();

    const fakeDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === toolConnections) {
            return {
              where: () => ({
                limit: () => connectionsGate.promise,
              }),
            };
          }
          if (table === issues) {
            return {
              innerJoin: () => ({
                where: () => ({
                  orderBy: async () => [],
                }),
              }),
              where: async () => [{ id: "issue-concurrent-1" }],
            };
          }
          return { where: async () => [] };
        },
      }),
    } as never;

    const heldPromise = resolveHeldTrialIssues(fakeDb, companyId, state, true);
    await Promise.resolve();

    state.holdIssue(companyId, {
      id: "issue-concurrent-1",
      identifier: "OPS-2",
      title: "Concurrent held work",
      assigneeAgentId: "agent-1",
    });

    connectionsGate.resolve([]);
    const held = await heldPromise;
    expect(held.map((item) => item.id)).toEqual(["issue-concurrent-1"]);
  });

  it("clears held issues and skips findHeldTrialIssuesFromDb when an active AI connection exists", async () => {
    const companyId = "00000000-0000-0000-0000-000000000011";
    const state = createCloudTrialState({ env: {} });
    let heldIssuesQueryCount = 0;
    state.holdIssue(companyId, {
      id: "issue-1",
      identifier: "OPS-1",
      title: "Held work",
      assigneeAgentId: "agent-1",
    });

    const fakeDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === toolConnections) {
            return {
              where: () => ({
                limit: async () => [{ id: "conn-1" }],
              }),
            };
          }
          heldIssuesQueryCount += 1;
          return {
            innerJoin: () => ({
              where: () => ({
                orderBy: async () => [],
              }),
            }),
          };
        },
      }),
    } as never;

    const held = await resolveHeldTrialIssues(fakeDb, companyId, state, true);
    expect(held).toEqual([]);
    expect(state.getHeldIssues(companyId)).toEqual([]);
    expect(heldIssuesQueryCount).toBe(0);
  });

  it("still reconciles and clears stale in-memory holds when trial inference plugin reports disabled or is absent", async () => {
    const companyId = "00000000-0000-0000-0000-000000000013";
    const agentId = "00000000-0000-0000-0000-000000000023";
    let hasActiveConnection = false;

    const fakeDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === plugins) {
            return {
              where: () => ({
                orderBy: async () => [
                  {
                    id: PLUGIN_ID,
                    pluginKey: PLUGIN_KEY,
                    manifestJson: { capabilities: ["ai.trial.provide"] },
                  },
                ],
              }),
            };
          }
          if (table === pluginCompanySettings) {
            return { where: async () => [] };
          }
          if (table === agents) {
            const rows = [
              {
                id: agentId,
                companyId,
                name: "Starter Agent",
                role: "general",
                title: null,
                runtimeConfig: { cloudTrialInference: true },
                createdByUserId: null,
                lifecycleState: "active",
                pauseReason: null,
              },
            ];
            return {
              where: () => Object.assign(Promise.resolve(rows), { limit: async () => rows }),
            };
          }
          if (table === heartbeatRuns) {
            return {
              where: () => ({
                orderBy: () => ({
                  limit: async () => [],
                }),
              }),
            };
          }
          if (table === toolConnections) {
            return {
              where: () => ({
                limit: async () => (hasActiveConnection ? [{ id: "conn-active-1" }] : []),
              }),
            };
          }
          return {
            where: async () => [],
            limit: async () => [],
          };
        },
      }),
    } as never;

    const workerManager = {
      isRunning: vi.fn((id: string) => id === PLUGIN_ID),
      getWorker: vi.fn((id: string) =>
        id === PLUGIN_ID ? { supportedMethods: ["getTrialInferenceStatus"] } : undefined,
      ),
      call: vi.fn(async () => ({
        enabled: false,
        exhausted: false,
        exhaustReason: "feature_disabled",
      })),
    } as unknown as PluginWorkerManager;

    const controller = createCloudTrialInferenceController({
      env: MANAGED_ENV,
      workerManager,
    });

    // Seed an in-memory hold before the user connects their own AI provider.
    const held = await controller.holdIssueForWorkGate(fakeDb, companyId, {
      id: "issue-stale-1",
      identifier: "OPS-3",
      title: "Stale held work",
      assigneeAgentId: agentId,
    });
    expect(held.held).toBe(true);

    // Connect an AI provider; status read must reconcile and clear the stale hold even while disabled.
    hasActiveConnection = true;
    const status = await controller.getCompanyStatus(fakeDb, companyId, {
      refreshUsage: false,
    });

    expect(status.enabled).toBe(false);
    expect(status.heldIssueIds).toEqual([]);
    await expect(controller.assertTrialLlmNotBlocked(fakeDb, companyId, agentId)).resolves.toBeUndefined();
  });
});

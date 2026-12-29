import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  heartbeatRuns,
  issues,
  pluginCompanySettings,
  plugins,
  toolConnections,
} from "@paperclipai/db";
import { createCloudTrialInferenceController } from "../services/cloud-trial-inference.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { createManagedTrialPluginEnv } from "./helpers/trial-inference-plugin-fixture.js";

const companyId = "00000000-0000-0000-0000-000000000030";
const agentId = "00000000-0000-0000-0000-000000000040";
const pluginId = "00000000-0000-0000-0000-000000000050";
const catalogKey = "managed-trial-provider";
const pluginKey = "example.managed-trial-provider";

let managedEnv: Record<string, string> = {};
let cleanupManagedCatalog: (() => Promise<void>) | undefined;

/**
 * The hosted failure: every resolved database address failed to connect, so
 * Drizzle wrapped an AggregateError whose code is ETIMEDOUT.
 */
function connectTimeoutQueryError(): Error {
  const aggregate = Object.assign(
    new AggregateError(
      [new Error("connect ETIMEDOUT 192.0.2.1:5432"), new Error("connect ENETUNREACH 2001:db8::1:5432")],
    ),
    { code: "ETIMEDOUT" },
  );
  return new Error('Failed query: select "id" from "agents"', { cause: aggregate });
}

function trialAgentRow() {
  return {
    id: agentId,
    companyId,
    name: "Starter Agent",
    role: "general",
    title: null,
    runtimeConfig: { cloudTrialInference: true },
    createdByUserId: null,
    lifecycleState: "active",
    pauseReason: null,
  };
}

function fakeDb(options: {
  agentsReads: Array<() => Promise<unknown[]>>;
  runsReads: Array<() => Promise<unknown[]>>;
  includePlugin?: boolean;
}) {
  const calls = { agents: 0, runs: 0 };
  const pluginRows =
    options.includePlugin === false
      ? []
      : [
          {
            id: pluginId,
            pluginKey,
            manifestJson: { capabilities: ["ai.trial.provide"] },
          },
        ];
  const db = {
    select: () => ({
      from: (table: unknown) => {
        if (table === plugins) {
          return {
            where: () => ({
              orderBy: async () => pluginRows,
            }),
          };
        }
        if (table === pluginCompanySettings) {
          return {
            where: async () => [],
          };
        }
        if (table === agents) {
          return {
            where: () => {
              const read = options.agentsReads[calls.agents] ?? options.agentsReads.at(-1)!;
              calls.agents += 1;
              return read();
            },
          };
        }
        if (table === heartbeatRuns) {
          return {
            where: () => ({
              orderBy: () => ({
                limit: () => {
                  const read = options.runsReads[calls.runs] ?? options.runsReads.at(-1)!;
                  calls.runs += 1;
                  return read();
                },
              }),
            }),
          };
        }
        if (table === toolConnections) {
          return { where: () => ({ limit: async () => [] }) };
        }
        if (table === issues) {
          return {
            innerJoin: () => ({ where: () => ({ orderBy: async () => [] }) }),
            where: async () => [],
          };
        }
        return { where: async () => [], limit: async () => [] };
      },
    }),
  } as never;
  return { db, calls };
}

function createPluginController() {
  const workerManager = {
    isRunning: vi.fn((id: string) => id === pluginId),
    getWorker: vi.fn((id: string) =>
      id === pluginId
        ? { supportedMethods: ["getTrialInferenceStatus", "resolveTrialInferenceCredentials"] }
        : undefined,
    ),
    call: vi.fn(async (_id: string, method: string) => {
      if (method === "getTrialInferenceStatus") {
        return {
          enabled: true,
          exhausted: false,
          model: "openrouter/openai/gpt-6-luna",
          remainingBudgetUsd: 1.0,
          limitUsd: 1.0,
          usageUsd: 0,
        };
      }
      throw new Error(`Unexpected RPC method: ${method}`);
    }),
  } as unknown as PluginWorkerManager;

  return createCloudTrialInferenceController({
    env: managedEnv,
    workerManager,
  });
}

describe("getCompanyStatus database connection replay", () => {
  beforeAll(async () => {
    const catalog = await createManagedTrialPluginEnv(catalogKey, pluginKey);
    managedEnv = catalog.env;
    cleanupManagedCatalog = catalog.cleanup;
  });

  afterAll(async () => {
    await cleanupManagedCatalog?.();
  });

  it("replays the company agents read after a socket-level connect timeout", async () => {
    const { db, calls } = fakeDb({
      agentsReads: [() => Promise.reject(connectTimeoutQueryError()), async () => [trialAgentRow()]],
      runsReads: [async () => []],
    });

    const status = await createPluginController().getCompanyStatus(db, companyId);

    expect(calls.agents).toBe(2);
    expect(status.enabled).toBe(true);
    expect(status.trialAgentIds).toEqual([agentId]);
  });

  it("replays the latest exhausted trial run read after a socket-level connect timeout", async () => {
    const { db, calls } = fakeDb({
      agentsReads: [async () => [trialAgentRow()]],
      runsReads: [() => Promise.reject(connectTimeoutQueryError()), async () => []],
    });

    const status = await createPluginController().getCompanyStatus(db, companyId);

    expect(calls.runs).toBe(2);
    expect(status.blockedRun).toBeNull();
  });

  it("replays the agents read when no trial inference plugin is active", async () => {
    const { db, calls } = fakeDb({
      agentsReads: [() => Promise.reject(connectTimeoutQueryError()), async () => [trialAgentRow()]],
      runsReads: [async () => []],
      includePlugin: false,
    });

    const status = await createCloudTrialInferenceController({ workerManager: null }).getCompanyStatus(
      db,
      companyId,
    );

    expect(calls.agents).toBe(2);
    expect(status.enabled).toBe(false);
    expect(status.status).toBe("disabled");
  });

  it("does not replay the agents read after a non-connection failure", async () => {
    const failure = new Error("permission denied for table agents");
    const { db, calls } = fakeDb({
      agentsReads: [() => Promise.reject(failure), async () => [trialAgentRow()]],
      runsReads: [async () => []],
    });

    await expect(createPluginController().getCompanyStatus(db, companyId)).rejects.toBe(failure);
    expect(calls.agents).toBe(1);
  });
});

import { describe, expect, it } from "vitest";
import { agents, heartbeatRuns, instanceSettings, issues, toolConnections } from "@paperclipai/db";
import { createCloudTrialKeyStore } from "../services/cloud-trial-key-store.js";
import { getCompanyCloudTrialStatus } from "../services/cloud-trial-status.js";

const companyId = "00000000-0000-0000-0000-000000000030";
const agentId = "00000000-0000-0000-0000-000000000040";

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
}) {
  const calls = { agents: 0, runs: 0 };
  const db = {
    select: () => ({
      from: (table: unknown) => {
        if (table === instanceSettings) {
          const rows = [
            {
              id: "00000000-0000-0000-0000-000000000001",
              singletonKey: "default",
              general: {},
              experimental: { enableCloudTrialInference: true },
            },
          ];
          const result = Object.assign(Promise.resolve(rows), { limit: async () => rows });
          return { limit: async () => rows, where: () => result };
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

function trialKeyStore() {
  return createCloudTrialKeyStore({
    env: {
      PAPERCLIP_ONBOARDING_VARIANT: "free_inference_1",
      PAPERCLIP_CLOUD_TRIAL_OPENROUTER_API_KEY: "sk-or-v1-test-key",
    },
  });
}

describe("getCompanyCloudTrialStatus database connection replay", () => {
  it("replays the company agents read after a socket-level connect timeout", async () => {
    const { db, calls } = fakeDb({
      agentsReads: [() => Promise.reject(connectTimeoutQueryError()), async () => [trialAgentRow()]],
      runsReads: [async () => []],
    });

    const status = await getCompanyCloudTrialStatus(db, companyId, trialKeyStore());

    expect(calls.agents).toBe(2);
    expect(status.enabled).toBe(true);
    expect(status.trialAgentIds).toEqual([agentId]);
  });

  it("replays the latest exhausted trial run read after a socket-level connect timeout", async () => {
    const { db, calls } = fakeDb({
      agentsReads: [async () => [trialAgentRow()]],
      runsReads: [() => Promise.reject(connectTimeoutQueryError()), async () => []],
    });

    const status = await getCompanyCloudTrialStatus(db, companyId, trialKeyStore());

    expect(calls.runs).toBe(2);
    expect(status.blockedRun).toBeNull();
  });

  it("does not replay the agents read after a non-connection failure", async () => {
    const failure = new Error("permission denied for table agents");
    const { db, calls } = fakeDb({
      agentsReads: [() => Promise.reject(failure), async () => [trialAgentRow()]],
      runsReads: [async () => []],
    });

    await expect(getCompanyCloudTrialStatus(db, companyId, trialKeyStore())).rejects.toBe(failure);
    expect(calls.agents).toBe(1);
  });
});

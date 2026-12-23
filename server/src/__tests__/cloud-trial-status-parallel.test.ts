import { describe, expect, it } from "vitest";
import { agents, heartbeatRuns, instanceSettings, issues, toolConnections } from "@paperclipai/db";
import { createCloudTrialKeyStore } from "../services/cloud-trial-key-store.js";
import { getCompanyCloudTrialStatus, resolveHeldTrialIssues } from "../services/cloud-trial-status.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("getCompanyCloudTrialStatus parallel lookup overlap", () => {
  it("overlaps onboarding config with agents query in wave 1 and overlaps blockedRun, heldIssues, and key fetch in wave 2", async () => {
    const companyId = "00000000-0000-0000-0000-000000000010";
    const agentId = "00000000-0000-0000-0000-000000000020";

    const experimentalGate = deferred<Array<{ id: string; singletonKey: string; general: Record<string, unknown>; experimental: Record<string, unknown> }>>();
    const agentsGate = deferred<Array<Record<string, unknown>>>();
    const runsGate = deferred<Array<Record<string, unknown>>>();
    const connectionsGate = deferred<Array<{ id: string }>>();
    const heldIssuesGate = deferred<Array<Record<string, unknown>>>();

    const started: string[] = [];

    const fakeDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === instanceSettings) {
            started.push("instanceSettings");
            const result = Object.assign(experimentalGate.promise, {
              limit: () => experimentalGate.promise,
            });
            return {
              limit: () => experimentalGate.promise,
              where: () => result,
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

    const keyStore = createCloudTrialKeyStore({
      env: {
        PAPERCLIP_ONBOARDING_VARIANT: "free_inference_1",
        PAPERCLIP_CLOUD_TRIAL_OPENROUTER_API_KEY: "sk-or-v1-test-key",
      },
    });

    const statusPromise = getCompanyCloudTrialStatus(fakeDb, companyId, keyStore, {
      refreshUsage: false,
    });

    await Promise.resolve();
    expect(started).toContain("instanceSettings");
    expect(started).toContain("agents");

    experimentalGate.resolve([
      {
        id: "00000000-0000-0000-0000-000000000001",
        singletonKey: "default",
        general: {},
        experimental: { enableCloudTrialInference: true },
      },
    ]);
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
    const keyStore = createCloudTrialKeyStore({ env: {} });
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

    const heldPromise = resolveHeldTrialIssues(fakeDb, companyId, keyStore, true);
    await Promise.resolve();

    keyStore.holdIssue(companyId, {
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
    const keyStore = createCloudTrialKeyStore({ env: {} });
    let heldIssuesQueryCount = 0;
    keyStore.holdIssue(companyId, {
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

    const held = await resolveHeldTrialIssues(fakeDb, companyId, keyStore, true);
    expect(held).toEqual([]);
    expect(keyStore.getHeldIssues(companyId)).toEqual([]);
    expect(heldIssuesQueryCount).toBe(0);
  });

  it("still reconciles and clears stale in-memory holds when trial inference is disabled but trial agents remain", async () => {
    const companyId = "00000000-0000-0000-0000-000000000013";
    const agentId = "00000000-0000-0000-0000-000000000023";
    const keyStore = createCloudTrialKeyStore({ env: {} });
    keyStore.holdIssue(companyId, {
      id: "issue-stale-1",
      identifier: "OPS-3",
      title: "Stale held work",
      assigneeAgentId: agentId,
    });

    const fakeDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === instanceSettings) {
            const rowsPromise = Promise.resolve([
              {
                id: "00000000-0000-0000-0000-000000000001",
                singletonKey: "default",
                general: {},
                experimental: { enableCloudTrialInference: false },
              },
            ]);
            const result = Object.assign(rowsPromise, {
              limit: () => rowsPromise,
            });
            return {
              limit: () => rowsPromise,
              where: () => result,
            };
          }
          if (table === agents) {
            return {
              where: async () => [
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
              ],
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
                limit: async () => [{ id: "conn-active-1" }],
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

    const status = await getCompanyCloudTrialStatus(fakeDb, companyId, keyStore, {
      refreshUsage: false,
    });

    expect(status.enabled).toBe(false);
    expect(status.heldIssueIds).toEqual([]);
    expect(keyStore.getHeldIssues(companyId)).toEqual([]);
    expect(keyStore.getGateReason(companyId)).toBeNull();
  });
});

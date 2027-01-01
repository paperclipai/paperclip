import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  environmentLeases,
  environments,
  heartbeatRuns,
  issues,
  plugins,
} from "@paperclipai/db";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import { environmentService } from "../services/environments.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

/**
 * Intercepts `db.select` to verify that `plugins` and `environmentLeases` reads
 * overlap in-flight (using a controlled barrier that fails if reads are serialized)
 * and counts full-row `environmentLeases` candidate queries (`listLeases`).
 */
function instrumentSelectQueries(
  db: ReturnType<typeof createDb>,
  options?: {
    requirePluginsLeasesOverlap?: boolean;
    barrierTimeoutMs?: number;
    onInitialCandidateAndSettlingObserved?: () => void;
  },
) {
  const requireOverlap = options?.requirePluginsLeasesOverlap ?? false;
  const barrierTimeoutMs = options?.barrierTimeoutMs ?? 1500;
  let releaseBarrier: (() => void) | null = null;
  let leasesQueryStarted = false;
  let pluginsBarrierHit = false;
  let overlapObserved = false;
  let fullLeaseSelectCount = 0;
  let firstCandidateResolved = false;
  let firstSettlingResolved = false;
  let initialObservedFired = false;

  const maybeNotifyInitialObserved = () => {
    if (!initialObservedFired && firstCandidateResolved && firstSettlingResolved) {
      initialObservedFired = true;
      options?.onInitialCandidateAndSettlingObserved?.();
    }
  };

  const leasesStartedPromise = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });

  const originalSelect = db.select.bind(db);
  const spy = vi.spyOn(db, "select").mockImplementation(((...selectArgs: unknown[]) => {
    const builder = (originalSelect as (...args: unknown[]) => unknown)(...selectArgs) as {
      from: (table: unknown) => unknown;
    };
    const originalFrom = builder.from.bind(builder);
    builder.from = (table: unknown) => {
      const query = originalFrom(table) as Record<string | symbol, unknown>;
      let hasInnerJoin = false;
      let counted = false;

      const proxy: Record<string | symbol, unknown> = new Proxy(query, {
        get(target, prop, receiver) {
          if (prop === "innerJoin") {
            return (...args: unknown[]) => {
              hasInnerJoin = true;
              const result = (target.innerJoin as (...a: unknown[]) => unknown)(...args);
              return result === target ? proxy : result;
            };
          }
          if (prop === "then") {
            return (
              onFulfilled?: (value: unknown) => unknown,
              onRejected?: (reason: unknown) => unknown,
            ) => {
              if (!counted) {
                counted = true;
                if (table === environmentLeases) {
                  leasesQueryStarted = true;
                  releaseBarrier?.();
                  if (selectArgs.length === 0 && !hasInnerJoin) {
                    fullLeaseSelectCount += 1;
                  }
                }
              }

              const isCandidateQuery = table === environmentLeases && selectArgs.length === 0 && !hasInnerJoin;
              const isSettlingQuery = table === environmentLeases && hasInnerJoin;

              const runQuery = () =>
                (target.then as (f?: (v: unknown) => unknown, r?: (e: unknown) => unknown) => Promise<unknown>)(
                  (value) => {
                    if (isCandidateQuery) {
                      firstCandidateResolved = true;
                      maybeNotifyInitialObserved();
                    } else if (isSettlingQuery) {
                      firstSettlingResolved = true;
                      maybeNotifyInitialObserved();
                    }
                    return onFulfilled ? onFulfilled(value) : value;
                  },
                  onRejected,
                );

              if (requireOverlap && table === plugins && !pluginsBarrierHit) {
                pluginsBarrierHit = true;
                if (leasesQueryStarted) {
                  overlapObserved = true;
                  return runQuery();
                }
                const timeoutPromise = new Promise<never>((_, reject) => {
                  const timer = setTimeout(() => {
                    reject(
                      new Error(
                        "Serial query regression: plugins query did not overlap with environmentLeases query",
                      ),
                    );
                  }, barrierTimeoutMs);
                  timer.unref?.();
                });
                return Promise.race([
                  leasesStartedPromise.then(() => {
                    overlapObserved = true;
                  }),
                  timeoutPromise,
                ]).then(runQuery, onRejected);
              }

              return runQuery();
            };
          }

          const value = Reflect.get(target, prop, receiver);
          if (typeof value === "function") {
            return (...args: unknown[]) => {
              const result = (value as (...a: unknown[]) => unknown).apply(target, args);
              return result === target ? proxy : result;
            };
          }
          return value;
        },
      });
      return proxy;
    };
    return builder as never;
  }) as typeof db.select);

  return {
    get overlapObserved() {
      return overlapObserved;
    },
    get fullLeaseSelectCount() {
      return fullLeaseSelectCount;
    },
    restore() {
      spy.mockRestore();
    },
  };
}

describeEmbeddedPostgres("environment-runtime warm acquire parallelization", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("env-runtime-warm-acquire-perf");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  }, 120_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete(environmentLeases);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(environments);
    await db.delete(plugins);
    await db.delete(companies);
  });

  afterAll(async () => {
    await stopDb?.();
  });

  async function seedSandboxFixture() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const run1Id = randomUUID();
    const run2Id = randomUUID();
    const pluginId = randomUUID();
    const providerKey = `sandbox-warm-${randomUUID().slice(0, 8)}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Warm Sandbox Co",
      issuePrefix: `WS${randomUUID().slice(0, 4).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Sandbox Agent",
      role: "engineer",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Warm Sandbox Issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values([
      { id: run1Id, companyId, agentId, invocationSource: "assignment", status: "running" },
      { id: run2Id, companyId, agentId, invocationSource: "assignment", status: "running" },
    ]);
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: providerKey,
      packageName: `@paperclipai/${providerKey}`,
      version: "1.0.0",
      apiVersion: 1,
      categories: ["connector"],
      manifestJson: {
        id: providerKey,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Warm Sandbox",
        description: "Test sandbox plugin",
        author: "Paperclip",
        categories: ["connector"],
        capabilities: [],
        entrypoints: { worker: "dist/worker.js" },
        environmentDrivers: [
          {
            driverKey: providerKey,
            displayName: "Warm Sandbox",
            kind: "sandbox_provider",
            sandboxCapabilities: { reusableLeases: true },
          },
        ],
      } as never,
      status: "ready",
    });

    const envSvc = environmentService(db);
    const environment = await envSvc.create(companyId, {
      name: "Warm Sandbox Env",
      driver: "sandbox",
      status: "active",
      envVars: {},
      config: {
        provider: providerKey,
        image: "paperclip/base:latest",
        reuseLease: true,
        archiveOnRelease: false,
      },
    });

    const workerCall = vi.fn(async (_id: string, method: string) => {
      if (method === "environmentAcquireLease" || method === "environmentResumeLease") {
        return {
          providerLeaseId: "sbx-created-1",
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          metadata: { remoteCwd: "/workspace" },
        };
      }
      throw new Error(`Unexpected worker method: ${method}`);
    });
    const pluginWorkerManager = {
      isRunning: vi.fn(() => true),
      getWorker: vi.fn(() => ({
        supportedMethods: [
          "environmentAcquireLease",
          "environmentResumeLease",
          "environmentReleaseLease",
          "environmentDestroyLease",
        ],
      })),
      call: workerCall,
    } as unknown as PluginWorkerManager;

    return {
      companyId,
      agentId,
      issueId,
      run1Id,
      run2Id,
      pluginId,
      environment,
      workerCall,
      runtime: environmentRuntimeService(db, { pluginWorkerManager }),
    };
  }

  it("overlaps plugin driver resolution with active/retained lease queries in a single config wave and filters retained leases by pluginId", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const run1Id = randomUUID();
    const run2Id = randomUUID();
    const pluginId = randomUUID();
    const otherPluginId = randomUUID();
    const pluginKey = `warm-computer-${randomUUID().slice(0, 8)}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Warm Acquire Co",
      issuePrefix: `WA${randomUUID().slice(0, 4).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Warm Agent",
      role: "engineer",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Warm Acquire Issue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values([
      { id: run1Id, companyId, agentId, invocationSource: "assignment", status: "succeeded" },
      { id: run2Id, companyId, agentId, invocationSource: "assignment", status: "running" },
    ]);
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: `@paperclipai/${pluginKey}`,
      version: "1.0.0",
      apiVersion: 1,
      categories: ["connector"],
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Warm Computer",
        description: "Test plugin driver",
        author: "Paperclip",
        categories: ["connector"],
        capabilities: [],
        entrypoints: { worker: "dist/worker.js" },
        environmentDrivers: [
          {
            driverKey: "computer",
            displayName: "Computer",
            warmTaskVersion: 1,
            sessionHandoffVersion: 1,
            defaultAcquireTimeoutMs: 30_000,
          },
        ],
      } as never,
      status: "ready",
    });

    const envSvc = environmentService(db);
    const environment = await envSvc.create(companyId, {
      name: "Warm Plugin Env",
      driver: "plugin",
      status: "active",
      envVars: {},
      config: {
        pluginKey,
        driverKey: "computer",
        driverConfig: {},
        runnerLifecycleMode: "warm",
        runnerIdleTimeoutMs: 300_000,
      },
    });

    // Seed an unrelated retained lease belonging to a different pluginId so we prove
    // in-memory pluginId filtering ignores it instead of throwing "Ambiguous retained plugin task ownership".
    await db.insert(environmentLeases).values({
      companyId,
      environmentId: environment.id,
      issueId,
      heartbeatRunId: run1Id,
      status: "retained",
      leasePolicy: "reuse_by_environment",
      provider: `plugin:${pluginKey}:computer`,
      providerLeaseId: "task-other-plugin",
      metadata: {
        agentId,
        pluginId: otherPluginId,
        driverKey: "computer",
        runnerTaskLease: true,
      },
    });

    const workerCall = vi.fn(async (_id: string, method: string) => {
      if (method === "environmentAcquireLease") {
        return {
          providerLeaseId: "task-created-1",
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          metadata: {},
        };
      }
      throw new Error(`Unexpected worker method: ${method}`);
    });
    const pluginWorkerManager = {
      isRunning: vi.fn(() => true),
      getWorker: vi.fn(() => ({
        supportedMethods: ["environmentAcquireLease", "environmentResumeLease", "environmentReleaseLease"],
      })),
      call: workerCall,
    } as unknown as PluginWorkerManager;

    const runtime = environmentRuntimeService(db, { pluginWorkerManager });
    const tracker = instrumentSelectQueries(db, { requirePluginsLeasesOverlap: true });
    try {
      const acquired = await runtime.acquireRunLease({
        companyId,
        environment,
        persistedExecutionWorkspace: null,
        issueId,
        agentId,
        adapterType: "paperclip_runner",
        heartbeatRunId: run2Id,
      });

      expect(acquired.lease.providerLeaseId).toBe("task-created-1");
      expect(tracker.overlapObserved).toBe(true);
      expect(workerCall).toHaveBeenCalledWith(pluginId, "environmentAcquireLease", expect.anything(), expect.any(Number));
    } finally {
      tracker.restore();
    }
  });

  it("prefetches sandbox reusable lease inputs in Wave 1 and skips redundant candidate re-query when no lease is settling", async () => {
    const { companyId, agentId, issueId, run1Id, run2Id, pluginId, environment, workerCall, runtime } =
      await seedSandboxFixture();

    const lease1 = await runtime.acquireRunLease({
      companyId,
      environment,
      persistedExecutionWorkspace: null,
      issueId,
      agentId,
      adapterType: "paperclip_runner",
      heartbeatRunId: run1Id,
    });
    expect(lease1.lease.providerLeaseId).toBe("sbx-created-1");
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, run1Id));
    await db
      .update(environmentLeases)
      .set({ status: "retained" })
      .where(eq(environmentLeases.id, lease1.lease.id));

    const tracker = instrumentSelectQueries(db, { requirePluginsLeasesOverlap: true });
    try {
      const lease2 = await runtime.acquireRunLease({
        companyId,
        environment,
        persistedExecutionWorkspace: null,
        issueId,
        agentId,
        adapterType: "paperclip_runner",
        heartbeatRunId: run2Id,
      });

      expect(lease2.lease.providerLeaseId).toBe("sbx-created-1");
      expect(tracker.overlapObserved).toBe(true);
      expect(tracker.fullLeaseSelectCount).toBe(1);
      expect(workerCall).toHaveBeenCalledWith(
        pluginId,
        "environmentResumeLease",
        expect.objectContaining({ providerLeaseId: "sbx-created-1" }),
        expect.any(Number),
      );
    } finally {
      tracker.restore();
    }
  });

  it("re-queries sandbox reusable lease candidates after waiting for a settling lease to finish", async () => {
    const { companyId, agentId, issueId, run1Id, run2Id, pluginId, environment, workerCall, runtime } =
      await seedSandboxFixture();

    const lease1 = await runtime.acquireRunLease({
      companyId,
      environment,
      persistedExecutionWorkspace: null,
      issueId,
      agentId,
      adapterType: "paperclip_runner",
      heartbeatRunId: run1Id,
    });
    expect(lease1.lease.providerLeaseId).toBe("sbx-created-1");

    // Mark run1 recently succeeded while lease1 is still "active" so Turn 2's
    // waitForSettlingReusableLease observes a settling lease and waits.
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, run1Id));

    const tracker = instrumentSelectQueries(db, {
      requirePluginsLeasesOverlap: true,
      onInitialCandidateAndSettlingObserved: () => {
        // Deterministically transition lease1 to "retained" only after BOTH the
        // Wave-1 candidate query and the first settling poll have observed "active".
        void db
          .update(environmentLeases)
          .set({ status: "retained" })
          .where(eq(environmentLeases.id, lease1.lease.id))
          .execute();
      },
    });
    try {
      const lease2 = await runtime.acquireRunLease({
        companyId,
        environment,
        persistedExecutionWorkspace: null,
        issueId,
        agentId,
        adapterType: "paperclip_runner",
        heartbeatRunId: run2Id,
      });

      expect(lease2.lease.providerLeaseId).toBe("sbx-created-1");
      expect(tracker.overlapObserved).toBe(true);
      // Wave 1 prefetch ran before lease1 settled (finding 0 candidates); after
      // waitForSettlingReusableLease waited, a second candidate query ran and found it.
      expect(tracker.fullLeaseSelectCount).toBe(2);
      expect(workerCall).toHaveBeenCalledWith(
        pluginId,
        "environmentResumeLease",
        expect.objectContaining({ providerLeaseId: "sbx-created-1" }),
        expect.any(Number),
      );
    } finally {
      tracker.restore();
    }
  });
});

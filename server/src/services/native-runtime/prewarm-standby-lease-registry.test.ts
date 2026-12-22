import { afterEach, describe, expect, it, vi } from "vitest";
import * as pluginRegistryModule from "../plugin-registry.js";
import * as environmentsModule from "../environments.js";
import { environmentRuntimeService } from "../environment-runtime.js";
import { acquireStandbyPluginEnvironmentLease } from "../plugin-environment-driver.js";
import { resolveRunnerEnvironmentForRun } from "../runner-environment-lifecycle.js";
import {
  PREWARM_STANDBY_LEASE_MIN_REMAINING_MS,
  PrewarmStandbyLeaseRegistry,
  computePluginStandbyConfigDigest,
  defaultPrewarmStandbyLeaseRegistry,
  type PrewarmStandbyLeaseKey,
} from "./prewarm-standby-lease-registry.js";

function makeKey(overrides: Partial<PrewarmStandbyLeaseKey> = {}): PrewarmStandbyLeaseKey {
  return {
    companyId: "company-1",
    agentId: "agent-1",
    environmentId: "env-1",
    pluginId: "plugin-1",
    driverKey: "unikraft-tasks",
    configDigest: computePluginStandbyConfigDigest({ driverConfig: { region: "us" } }),
    lifecycleMode: "warm",
    workerProcessToken: Symbol.for("worker-1"),
    ...overrides,
  };
}

describe("PrewarmStandbyLeaseRegistry", () => {
  it("claims once on exact key match and fails closed on company, agent, config, lifecycle, or worker mismatch", () => {
    const nowMs = 1_000_000;
    const registry = new PrewarmStandbyLeaseRegistry({ now: () => nowMs });
    const onRelease = vi.fn();
    const key = makeKey();

    registry.register({
      key,
      userId: "user-1",
      standbyRunId: "standby-run-1",
      providerLease: { providerLeaseId: "lease-1", metadata: { ok: true } },
      onRelease,
    });

    expect(registry.claim(makeKey({ companyId: "company-2" }), { actingUserId: "user-1" })).toBeNull();
    expect(registry.claim(makeKey({ agentId: "agent-2" }), { actingUserId: "user-1" })).toBeNull();
    expect(registry.claim(makeKey({ environmentId: "env-2" }), { actingUserId: "user-1" })).toBeNull();
    expect(registry.claim(makeKey({ lifecycleMode: "per_turn" }), { actingUserId: "user-1" })).toBeNull();
    expect(registry.claim(makeKey({ workerProcessToken: Symbol.for("worker-2") }), { actingUserId: "user-1" })).toBeNull();
    expect(
      registry.claim(
        makeKey({
          configDigest: computePluginStandbyConfigDigest({ driverConfig: { region: "eu" } }),
        }),
        { actingUserId: "user-1" },
      ),
    ).toBeNull();
    expect(registry.claim(key, { actingUserId: "user-2" })).toBeNull();
    expect(registry.claim(key, { actingUserId: null })).toBeNull();
    expect(registry.claim(key, { actingUserId: undefined })).toBeNull();
    expect(registry.size).toBe(1);

    const claimed = registry.claim(key, { actingUserId: "user-1" });
    expect(claimed?.providerLease.providerLeaseId).toBe("lease-1");
    expect(registry.size).toBe(0);
    expect(registry.claim(key, { actingUserId: "user-1" })).toBeNull();
    expect(onRelease).not.toHaveBeenCalled();
  });

  it("enforces per-user cap of 2 and immediately releases evicted, cancelled, or nearly-expired leases", async () => {
    let nowMs = 1_000_000;
    const registry = new PrewarmStandbyLeaseRegistry({ now: () => nowMs, maxPerUser: 2 });
    const released: string[] = [];

    const registerAgent = (agentId: string, leaseId: string, ttlMs = 150_000) =>
      registry.register({
        key: makeKey({ agentId }),
        userId: "user-1",
        standbyRunId: `run-${leaseId}`,
        providerLease: { providerLeaseId: leaseId },
        ttlMs,
        onRelease: (rec) => {
          released.push(rec.providerLease.providerLeaseId!);
        },
      });

    registerAgent("agent-1", "lease-1");
    registerAgent("agent-2", "lease-2");
    expect(registry.size).toBe(2);

    registerAgent("agent-3", "lease-3");
    await vi.waitFor(() => expect(released).toEqual(["lease-1"]));
    expect(registry.size).toBe(2);

    await registry.cancelForUserAgent("company-1", "user-1", "agent-2");
    expect(released).toEqual(["lease-1", "lease-2"]);
    expect(registry.size).toBe(1);

    nowMs += 150_000 - PREWARM_STANDBY_LEASE_MIN_REMAINING_MS + 1;
    expect(registry.claim(makeKey({ agentId: "agent-3" }), { actingUserId: "user-1" })).toBeNull();
    await vi.waitFor(() => expect(released).toEqual(["lease-1", "lease-2", "lease-3"]));
    expect(registry.size).toBe(0);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("releases a standby lease immediately if aborted while acquireStandbyPluginEnvironmentLease is in flight", async () => {
    const registry = new PrewarmStandbyLeaseRegistry();
    const workerToken = Symbol("worker-abort");
    let resolveAcquire!: (value: { providerLeaseId: string }) => void;
    const releasedIds: string[] = [];

    vi.spyOn(pluginRegistryModule, "pluginRegistryService").mockReturnValue({
      getByKey: async () => ({
        id: "plugin-1",
        status: "ready",
        manifestJson: {
          environmentDrivers: [
            { driverKey: "unikraft-tasks", supportsTasks: true, warmTaskVersion: 1 },
          ],
        },
      }),
    } as never);

    const workerManager = {
      isRunning: () => true,
      getWorker: () => ({
        processToken: workerToken,
        supportedMethods: [
          "environmentAcquireLease",
          "environmentReleaseLease",
          "environmentResumeLease",
        ],
      }),
      call: vi.fn(async (_pluginId: string, method: string, params: Record<string, unknown>) => {
        if (method === "environmentAcquireLease") {
          return await new Promise<{ providerLeaseId: string }>((resolve) => {
            resolveAcquire = resolve;
          });
        }
        if (method === "environmentReleaseLease") {
          releasedIds.push(String(params.providerLeaseId));
          return undefined;
        }
        throw new Error(`Unexpected method: ${method}`);
      }),
    } as never;

    const controller = new AbortController();
    const pending = acquireStandbyPluginEnvironmentLease({
      db: {} as never,
      workerManager,
      companyId: "company-1",
      userId: "user-1",
      agentId: "agent-1",
      environmentId: "env-1",
      config: {
        pluginKey: "paperclip-cloud.plugin-agent-computer",
        driverKey: "unikraft-tasks",
        driverConfig: { region: "us" },
        runnerLifecycleMode: "warm",
      },
      signal: controller.signal,
      standbyRegistry: registry,
    });

    await vi.waitFor(() =>
      expect((workerManager as { call: ReturnType<typeof vi.fn> }).call).toHaveBeenCalledWith(
        "plugin-1",
        "environmentAcquireLease",
        expect.objectContaining({ issueId: null, agentId: "agent-1", adapterType: "paperclip_runner" }),
        30_000,
        undefined,
        undefined,
      ),
    );
    controller.abort();
    resolveAcquire({ providerLeaseId: "standby-aborted-1" });

    expect(await pending).toBeNull();
    expect(registry.size).toBe(0);
    await vi.waitFor(() => expect(releasedIds).toEqual(["standby-aborted-1"]));
  });

  it("releases late allocations arriving after timeoutMs and rejects short-lived provider expiries", async () => {
    const registry = new PrewarmStandbyLeaseRegistry();
    const workerToken = Symbol("worker-timeout");
    let resolveLateAcquire!: (value: { providerLeaseId: string; expiresAt?: string }) => void;
    const releasedIds: string[] = [];

    vi.spyOn(pluginRegistryModule, "pluginRegistryService").mockReturnValue({
      getByKey: async () => ({
        id: "plugin-1",
        status: "ready",
        manifestJson: {
          environmentDrivers: [
            { driverKey: "unikraft-tasks", supportsTasks: true, warmTaskVersion: 1 },
          ],
        },
      }),
    } as never);

    let callCount = 0;
    const workerManager = {
      isRunning: () => true,
      getWorker: () => ({
        processToken: workerToken,
        supportedMethods: [
          "environmentAcquireLease",
          "environmentReleaseLease",
          "environmentResumeLease",
        ],
      }),
      call: vi.fn(async (_pluginId: string, method: string, params: Record<string, unknown>) => {
        if (method === "environmentAcquireLease") {
          callCount += 1;
          if (callCount === 1) {
            return await new Promise<{ providerLeaseId: string; expiresAt?: string }>((resolve) => {
              resolveLateAcquire = resolve;
            });
          }
          return {
            providerLeaseId: "standby-short-expiry",
            expiresAt: new Date(Date.now() + 5_000).toISOString(),
          };
        }
        if (method === "environmentReleaseLease") {
          releasedIds.push(String(params.providerLeaseId));
          return undefined;
        }
        throw new Error(`Unexpected method: ${method}`);
      }),
    } as never;

    const timedOut = await acquireStandbyPluginEnvironmentLease({
      db: {} as never,
      workerManager,
      companyId: "company-1",
      userId: "user-1",
      agentId: "agent-1",
      environmentId: "env-1",
      config: {
        pluginKey: "paperclip-cloud.plugin-agent-computer",
        driverKey: "unikraft-tasks",
        driverConfig: { region: "us" },
        runnerLifecycleMode: "warm",
      },
      timeoutMs: 20,
      standbyRegistry: registry,
    });
    expect(timedOut).toBeNull();

    const cappedRegistry = new PrewarmStandbyLeaseRegistry({ maxPerUser: 1, maxTotal: 4 });
    let resolveBlockedLate!: (lease: { providerLeaseId: string }) => void;
    let blockedCalls = 0;
    const cappedWorker = {
      isRunning: () => true,
      getWorker: () => ({
        processToken: workerToken,
        supportedMethods: ["environmentAcquireLease", "environmentReleaseLease"],
      }),
      call: vi.fn(async (_pluginId: string, method: string, params: Record<string, unknown>) => {
        if (method === "environmentAcquireLease") {
          blockedCalls += 1;
          return await new Promise<{ providerLeaseId: string }>((resolve) => {
            resolveBlockedLate = resolve;
          });
        }
        if (method === "environmentReleaseLease") {
          releasedIds.push(String(params.providerLeaseId));
          return undefined;
        }
        return undefined;
      }),
    } as never;
    const firstSlow = await acquireStandbyPluginEnvironmentLease({
      db: {} as never,
      workerManager: cappedWorker,
      companyId: "company-1",
      userId: "user-cap",
      agentId: "agent-1",
      environmentId: "env-1",
      config: {
        pluginKey: "paperclip-cloud.plugin-agent-computer",
        driverKey: "unikraft-tasks",
        driverConfig: { region: "us" },
        runnerLifecycleMode: "warm",
      },
      timeoutMs: 15,
      standbyRegistry: cappedRegistry,
    });
    expect(firstSlow).toBeNull();
    expect(blockedCalls).toBe(1);
    const secondWhileInFlight = await acquireStandbyPluginEnvironmentLease({
      db: {} as never,
      workerManager: cappedWorker,
      companyId: "company-1",
      userId: "user-cap",
      agentId: "agent-2",
      environmentId: "env-1",
      config: {
        pluginKey: "paperclip-cloud.plugin-agent-computer",
        driverKey: "unikraft-tasks",
        driverConfig: { region: "us" },
        runnerLifecycleMode: "warm",
      },
      timeoutMs: 15,
      standbyRegistry: cappedRegistry,
    });
    expect(secondWhileInFlight).toBeNull();
    expect(blockedCalls).toBe(1);
    resolveBlockedLate({ providerLeaseId: "standby-capped-late" });
    await cappedRegistry.shutdown();
    expect(releasedIds).toContain("standby-capped-late");

    let shutdownCompleted = false;
    const shutdownPromise = registry.shutdown().then(() => {
      shutdownCompleted = true;
    });
    await Promise.resolve();
    expect(shutdownCompleted).toBe(false);
    resolveLateAcquire({ providerLeaseId: "standby-late-1" });
    await shutdownPromise;
    expect(shutdownCompleted).toBe(true);
    expect(releasedIds).toContain("standby-late-1");
    expect(registry.size).toBe(0);

    let nowMs = 1_000_000;
    const expiryRegistry = new PrewarmStandbyLeaseRegistry({ now: () => nowMs });
    const expiredReleases: string[] = [];
    const expKey = makeKey();
    expiryRegistry.register({
      key: expKey,
      userId: "user-1",
      standbyRunId: "standby-exp",
      providerLease: {
        providerLeaseId: "provider-near-expiry",
        expiresAt: new Date(nowMs + 10 * 60_000 + 30_000).toISOString(),
      },
      ttlMs: 150_000,
      onRelease: (rec) => {
        expiredReleases.push(rec.providerLease.providerLeaseId ?? "");
      },
    });
    expect(expiryRegistry.hasFresh(expKey, "user-1")).toBe(true);
    nowMs += 40_000;
    expect(expiryRegistry.hasFresh(expKey, "user-1")).toBe(false);
    await expiryRegistry.shutdown();
    expect(expiredReleases).toContain("provider-near-expiry");
    expect(expiryRegistry.size).toBe(0);

    const shortLived = await acquireStandbyPluginEnvironmentLease({
      db: {} as never,
      workerManager,
      companyId: "company-1",
      userId: "user-1",
      agentId: "agent-1",
      environmentId: "env-1",
      config: {
        pluginKey: "paperclip-cloud.plugin-agent-computer",
        driverKey: "unikraft-tasks",
        driverConfig: { region: "us" },
        runnerLifecycleMode: "warm",
      },
      standbyRegistry: registry,
    });
    expect(shortLived).toBeNull();
    expect(releasedIds).toContain("standby-short-expiry");
    expect(registry.size).toBe(0);
  });

  it("claims a prewarmed standby lease in environmentRuntime.acquireRunLease with 0 extra RPCs and enforces actingUserId", async () => {
    await defaultPrewarmStandbyLeaseRegistry.shutdown();
    const workerToken = Symbol("worker-e2e");
    const longExpiry = new Date(Date.now() + 60 * 60_000).toISOString();
    const acquireCalls: unknown[] = [];

    const plugin = {
      id: "plugin-1",
      pluginKey: "paperclip-cloud.plugin-agent-computer",
      status: "ready",
      manifestJson: {
        capabilities: ["environment.drivers.register"],
        environmentDrivers: [
          { driverKey: "unikraft-tasks", supportsTasks: true, warmTaskVersion: 1 },
        ],
      },
    };
    vi.spyOn(pluginRegistryModule, "pluginRegistryService").mockReturnValue({
      getByKey: async () => plugin,
      getById: async () => plugin,
    } as never);

    const workerManager = {
      isRunning: () => true,
      getWorker: () => ({
        processToken: workerToken,
        supportedMethods: [
          "environmentAcquireLease",
          "environmentReleaseLease",
          "environmentResumeLease",
          "environmentTask",
        ],
      }),
      call: vi.fn(async (_pluginId: string, method: string, params: Record<string, unknown>) => {
        if (method === "environmentAcquireLease") {
          acquireCalls.push(params);
          return {
            providerLeaseId: `standby-lease-${acquireCalls.length}`,
            expiresAt: longExpiry,
            metadata: { region: "us" },
          };
        }
        return undefined;
      }),
    } as never;

    const savedEnv = {
      id: "00000000-0000-4000-8000-0000000000e1",
      name: "Unikraft Computer",
      driver: "plugin" as const,
      status: "active" as const,
      config: {
        pluginKey: "paperclip-cloud.plugin-agent-computer",
        driverKey: "unikraft-tasks",
        driverConfig: { region: "us" },
      },
    };
    const resolvedForPrewarm = resolveRunnerEnvironmentForRun(
      savedEnv,
      "paperclip_runner",
      { provider: "codex" },
      undefined,
      "prewarm-managed",
      { reusableLeaseSupported: true },
    );
    const resolvedForRun = resolveRunnerEnvironmentForRun(
      savedEnv,
      "paperclip_runner",
      { provider: "codex" },
      undefined,
      "managed-cred-rev-1",
      { reusableLeaseSupported: true },
    );

    const standby = await acquireStandbyPluginEnvironmentLease({
      db: {} as never,
      workerManager,
      companyId: "00000000-0000-4000-8000-0000000000c1",
      userId: "user-a",
      agentId: "00000000-0000-4000-8000-0000000000a1",
      environmentId: savedEnv.id,
      config: resolvedForPrewarm.config as never,
    });
    expect(standby?.status).toBe("acquired");
    expect(acquireCalls).toHaveLength(1);

    const persistedLeases: Array<Record<string, unknown>> = [];
    vi.spyOn(environmentsModule, "environmentService").mockReturnValue({
      acquireLease: vi.fn(async (input: Record<string, unknown>) => {
        persistedLeases.push(input);
        return { id: "db-lease-1", ...input };
      }),
    } as never);

    const emptyQuery = () => Object.assign(Promise.resolve([]), { limit: () => Promise.resolve([]) });
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: emptyQuery,
        }),
      }),
    } as never;

    const runtime = environmentRuntimeService(fakeDb, { pluginWorkerManager: workerManager });
    const record = await runtime.acquireRunLease({
      companyId: "00000000-0000-4000-8000-0000000000c1",
      environment: resolvedForRun as never,
      issueId: "00000000-0000-4000-8000-0000000000i1",
      agentId: "00000000-0000-4000-8000-0000000000a1",
      actingUserId: "user-a",
      heartbeatRunId: "00000000-0000-4000-8000-0000000000r1",
      persistedExecutionWorkspace: null,
      adapterType: "paperclip_runner",
    });

    expect(acquireCalls).toHaveLength(1);
    expect(record.lease.providerLeaseId).toBe("standby-lease-1");
    expect(record.lease.metadata?.prewarmStandbyClaimed).toBe(true);
    expect(persistedLeases[0]?.assertCompanyBinding).toBe(true);
    expect((persistedLeases[0]?.expiresAt as Date)?.toISOString()).toBe(longExpiry);
    expect(defaultPrewarmStandbyLeaseRegistry.size).toBe(0);
  });
});

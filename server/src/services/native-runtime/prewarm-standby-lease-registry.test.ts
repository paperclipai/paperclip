import { afterEach, describe, expect, it, vi } from "vitest";
import { trace } from "@opentelemetry/api";
import * as pluginRegistryModule from "../plugin-registry.js";
import * as environmentsModule from "../environments.js";
import { environmentRuntimeService } from "../environment-runtime.js";
import { acquireStandbyPluginEnvironmentLease } from "../plugin-environment-driver.js";
import { resolveRunnerEnvironmentForRun } from "../runner-environment-lifecycle.js";
import {
  PREWARM_STANDBY_LEASE_MIN_REMAINING_MS,
  PREWARM_STANDBY_LEASE_TTL_MS,
  PrewarmStandbyLeaseRegistry,
  computePluginStandbyConfigDigest,
  defaultPrewarmStandbyLeaseRegistry,
  isPrewarmStandbyLeasesEnabled,
  resolvePrewarmStandbyLeaseTtlMs,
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

  const originalStandbyEnabled = process.env.PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED;

  afterEach(() => {
    if (originalStandbyEnabled === undefined) {
      delete process.env.PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED;
    } else {
      process.env.PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED = originalStandbyEnabled;
    }
    vi.restoreAllMocks();
  });

  it("releases a standby lease immediately if aborted while acquireStandbyPluginEnvironmentLease is in flight", async () => {
    process.env.PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED = "true";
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
    process.env.PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED = "true";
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
    process.env.PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED = "true";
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

  it("emits OTel spans, tracks company-scoped standby stats, reclassifies persist_failed, and honors env guardrails", async () => {
    const previousEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    const previousEnabled = process.env.PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED;
    const previousTtl = process.env.PAPERCLIP_PREWARM_STANDBY_TTL_MS;
    try {
      expect(PREWARM_STANDBY_LEASE_TTL_MS).toBe(90_000);
      expect(isPrewarmStandbyLeasesEnabled({})).toBe(false);
      expect(isPrewarmStandbyLeasesEnabled({ PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED: "1" })).toBe(true);
      expect(isPrewarmStandbyLeasesEnabled({ PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED: "true" })).toBe(true);
      expect(isPrewarmStandbyLeasesEnabled({ PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED: "0" })).toBe(false);
      expect(isPrewarmStandbyLeasesEnabled({ PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED: "false" })).toBe(false);
      expect(resolvePrewarmStandbyLeaseTtlMs({})).toBe(90_000);
      expect(resolvePrewarmStandbyLeaseTtlMs({ PAPERCLIP_PREWARM_STANDBY_TTL_MS: "45000" })).toBe(45_000);
      expect(resolvePrewarmStandbyLeaseTtlMs({ PAPERCLIP_PREWARM_STANDBY_TTL_MS: "5000" })).toBe(15_000);
      expect(resolvePrewarmStandbyLeaseTtlMs({ PAPERCLIP_PREWARM_STANDBY_TTL_MS: "999999" })).toBe(300_000);

      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4318";
      const spans: Array<{ name: string; attributes: Record<string, unknown>; ended: boolean }> = [];
      vi.spyOn(trace, "getTracer").mockReturnValue({
        startSpan: (name: string, options?: { attributes?: Record<string, unknown> }) => {
          const entry = { name, attributes: options?.attributes ?? {}, ended: false };
          spans.push(entry);
          return {
            end: () => {
              entry.ended = true;
            },
          } as never;
        },
      } as never);

      let nowMs = 5_000_000;
      const registry = new PrewarmStandbyLeaseRegistry({ now: () => nowMs, maxPerUser: 2, maxTotal: 16 });
      const keyA1 = makeKey({ companyId: "co-a", agentId: "agent-1" });
      const keyA2 = makeKey({ companyId: "co-a", agentId: "agent-2" });
      const keyA3 = makeKey({ companyId: "co-a", agentId: "agent-3" });
      const keyB1 = makeKey({ companyId: "co-b", agentId: "agent-b" });

      registry.register({
        key: keyA1,
        userId: "user-1",
        standbyRunId: "run-a1",
        source: "composer",
        providerLease: { providerLeaseId: "lease-a1" },
        ttlMs: 90_000,
        onRelease: () => undefined,
      });
      registry.register({
        key: keyB1,
        userId: "user-2",
        standbyRunId: "run-b1",
        source: "onboarding",
        providerLease: { providerLeaseId: "lease-b1" },
        ttlMs: 90_000,
        onRelease: () => undefined,
      });

      nowMs += 4_000;
      const claimedA1 = registry.claim(keyA1, { actingUserId: "user-1" });
      expect(claimedA1?.providerLease.providerLeaseId).toBe("lease-a1");

      registry.register({
        key: keyA2,
        userId: "user-1",
        standbyRunId: "run-a2",
        source: "composer",
        providerLease: { providerLeaseId: "lease-a2" },
        ttlMs: 90_000,
        onRelease: () => undefined,
      });
      nowMs += 2_000;
      await registry.cancelForUserAgent("co-a", "user-1", "agent-2");

      registry.register({
        key: keyA3,
        userId: "user-1",
        standbyRunId: "run-a3",
        source: "composer",
        providerLease: { providerLeaseId: "lease-a3" },
        ttlMs: 90_000,
        onRelease: () => undefined,
      });
      nowMs += 3_000;
      const claimedA3 = registry.claim(keyA3, { actingUserId: "user-1" });
      expect(claimedA3).not.toBeNull();
      nowMs += 1_000;
      registry.recordPersistFailed(claimedA3!);

      const statsA = registry.getStatsForCompany("co-a");
      expect(statsA.companyId).toBe("co-a");
      expect(statsA.activeStandbyCount).toBe(0);
      expect(statsA.processActiveStandbyCount).toBeUndefined();
      expect(statsA.standbyAcquired).toBe(3);
      expect(statsA.standbyClaimed).toBe(1);
      expect(statsA.standbyCancelled).toBe(1);
      expect(statsA.standbyPersistFailed).toBe(1);
      expect(statsA.hitRate).toBeCloseTo(1 / 3, 3);
      expect(statsA.claimedStandbySeconds).toBe(4);
      expect(statsA.wastedStandbySeconds).toBe(6);
      expect(statsA.totalStandbySeconds).toBe(10);

      const adminStatsA = registry.getStatsForCompany("co-a", { includeProcessActiveCount: true });
      expect(adminStatsA.processActiveStandbyCount).toBe(1);

      const statsB = registry.getStatsForCompany("co-b");
      expect(statsB.activeStandbyCount).toBe(1);
      expect(statsB.standbyAcquired).toBe(1);
      expect(statsB.standbyClaimed).toBe(0);

      expect(spans.every((s) => s.ended)).toBe(true);
      expect(spans.some((s) => s.name === "prewarm.standby.acquired" && s.attributes.companyId === "co-a" && s.attributes.source === "composer")).toBe(true);
      expect(spans.some((s) => s.name === "prewarm.standby.claimed" && s.attributes.durationMs === 4_000 && s.attributes.wasted === false)).toBe(true);
      expect(spans.some((s) => s.name === "prewarm.standby.released" && s.attributes.reason === "cancelled" && s.attributes.wasted === true)).toBe(true);
      expect(spans.some((s) => s.name === "prewarm.standby.released" && s.attributes.reason === "persist_failed" && s.attributes.wasted === true)).toBe(true);

      process.env.PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED = "false";
      const workerCallSpy = vi.fn();
      const disabledResult = await acquireStandbyPluginEnvironmentLease({
        db: {} as never,
        workerManager: { call: workerCallSpy } as never,
        companyId: "co-a",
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
      expect(disabledResult).toBeNull();
      expect(workerCallSpy).not.toHaveBeenCalled();

      await registry.shutdown();
    } finally {
      if (previousEndpoint === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previousEndpoint;
      if (previousEnabled === undefined) delete process.env.PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED;
      else process.env.PAPERCLIP_PREWARM_STANDBY_LEASES_ENABLED = previousEnabled;
      if (previousTtl === undefined) delete process.env.PAPERCLIP_PREWARM_STANDBY_TTL_MS;
      else process.env.PAPERCLIP_PREWARM_STANDBY_TTL_MS = previousTtl;
    }
  });
});

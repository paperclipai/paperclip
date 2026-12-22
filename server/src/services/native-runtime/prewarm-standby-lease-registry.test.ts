import { afterEach, describe, expect, it, vi } from "vitest";
import * as pluginRegistryModule from "../plugin-registry.js";
import { acquireStandbyPluginEnvironmentLease } from "../plugin-environment-driver.js";
import {
  PREWARM_STANDBY_LEASE_MIN_REMAINING_MS,
  PrewarmStandbyLeaseRegistry,
  computePluginStandbyConfigDigest,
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

    // Cross-tenant / mismatched dimensions must fail closed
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

    // Exact match claims once and does NOT trigger onRelease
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

    // Third agent for same user evicts and releases agent-1 immediately
    registerAgent("agent-3", "lease-3");
    await vi.waitFor(() => expect(released).toEqual(["lease-1"]));
    expect(registry.size).toBe(2);

    // Explicit cancelForUserAgent releases agent-2 immediately
    await registry.cancelForUserAgent("company-1", "user-1", "agent-2");
    expect(released).toEqual(["lease-1", "lease-2"]);
    expect(registry.size).toBe(1);

    // Nearly-expired lease (< minRemainingMs) is refused on claim and released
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
        undefined,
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
          // Second call returns a lease whose provider expiry is shorter than standby TTL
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

    // Late reply arrives after timeout -> must be released automatically
    resolveLateAcquire({ providerLeaseId: "standby-late-1" });
    await vi.waitFor(() => expect(releasedIds).toContain("standby-late-1"));
    expect(registry.size).toBe(0);

    // Short-lived provider expiry -> rejected and released immediately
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
});

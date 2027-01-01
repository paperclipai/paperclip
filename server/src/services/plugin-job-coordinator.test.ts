import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import {
  createLeaderGatedPluginJobScheduler,
  createPluginJobCoordinator,
  type PluginJobLeaderGuard,
} from "./plugin-job-coordinator.js";
import type { PluginLifecycleManager } from "./plugin-lifecycle.js";
import type { PluginJobScheduler } from "./plugin-job-scheduler.js";
import type { PluginJobStore } from "./plugin-job-store.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { SINGLETON_LEADER_SCOPES } from "./singleton-leader-lease.js";

function createHarness(options: {
  leaderGuard?: PluginJobLeaderGuard;
  processRole?: "all" | "web" | "worker";
  manifests?: Record<string, PaperclipPluginManifestV1>;
  registerPluginImpl?: (pluginId: string) => Promise<void>;
} = {}) {
  const listeners = new Map<string, Set<(payload: any) => void>>();
  const lifecycle = {
    on: vi.fn((event: string, fn: (payload: any) => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
    }),
    off: vi.fn((event: string, fn: (payload: any) => void) => {
      listeners.get(event)?.delete(fn);
    }),
  };
  const emit = (event: string, payload: any) => {
    for (const fn of listeners.get(event) ?? []) fn(payload);
  };
  const scheduler = {
    registerPlugin: vi.fn(options.registerPluginImpl ?? (async () => {})),
    unregisterPlugin: vi.fn(async () => {}),
  };
  const jobStore = {
    syncJobDeclarations: vi.fn(async () => {}),
    deleteAllJobs: vi.fn(async () => {}),
  };
  const defaultManifest: PaperclipPluginManifestV1 = {
    id: "acme.cron",
    apiVersion: 1,
    version: "1.0.0",
    displayName: "Cron Plugin",
    description: "Runs scheduled jobs",
    author: "Acme",
    categories: ["automation"],
    capabilities: ["jobs.schedule"],
    entrypoints: { worker: "./dist/worker.js" },
    jobs: [{ jobKey: "tick", displayName: "Tick", schedule: "*/5 * * * *" }],
  };
  const getPluginById = vi.fn(async (pluginId: string) => {
    const manifestJson = options.manifests?.[pluginId] ?? defaultManifest;
    return { id: pluginId, pluginKey: manifestJson.id, manifestJson };
  });

  const coordinator = createPluginJobCoordinator({
    db: {} as Db,
    lifecycle: lifecycle as unknown as PluginLifecycleManager,
    scheduler: scheduler as unknown as PluginJobScheduler,
    jobStore: jobStore as unknown as PluginJobStore,
    leaderGuard: options.leaderGuard,
    processRole: options.processRole,
    getPluginById,
  });

  return { coordinator, lifecycle, emit, scheduler, jobStore, getPluginById };
}

describe("createPluginJobCoordinator", () => {
  it("preserves 100% backwards-compatible behavior when leaderGuard is omitted (N=1 default)", async () => {
    const { coordinator, emit, scheduler, jobStore } = createHarness();
    coordinator.start();

    emit("plugin.loaded", { pluginId: "p-1", pluginKey: "acme.cron" });
    await coordinator.flush();

    expect(jobStore.syncJobDeclarations).toHaveBeenCalledWith("p-1", [
      { jobKey: "tick", displayName: "Tick", schedule: "*/5 * * * *" },
    ]);
    expect(scheduler.registerPlugin).toHaveBeenCalledWith("p-1");

    emit("plugin.disabled", { pluginId: "p-1", pluginKey: "acme.cron", reason: "operator" });
    await coordinator.flush();
    expect(scheduler.unregisterPlugin).toHaveBeenCalledWith("p-1");

    emit("plugin.unloaded", { pluginId: "p-1", pluginKey: "acme.cron", removeData: true });
    await coordinator.flush();
    expect(jobStore.deleteAllJobs).toHaveBeenCalledWith("p-1");

    coordinator.stop();
  });

  it("skips job sync and scheduler registration on processRole=web (web_metadata_only)", async () => {
    const withSingletonLeadership = vi.fn();
    const { coordinator, emit, scheduler, jobStore } = createHarness({
      processRole: "web",
      leaderGuard: {
        withSingletonLeadership,
        isLeader: () => true,
      },
    });
    coordinator.start();

    emit("plugin.loaded", { pluginId: "p-web", pluginKey: "acme.cron" });
    await coordinator.flush();

    expect(withSingletonLeadership).not.toHaveBeenCalled();
    expect(jobStore.syncJobDeclarations).not.toHaveBeenCalled();
    expect(scheduler.registerPlugin).not.toHaveBeenCalled();
    expect(await coordinator.syncLeadership()).toEqual({
      isLeader: false,
      registeredCount: 0,
      unregisteredCount: 0,
    });

    coordinator.stop();
  });

  it("enforces requireElectedLeader on sync and unload, and demotes without cancelling shared runs", async () => {
    let leader = false;
    const leadershipCalls: Array<{ scope: string; requireElectedLeader?: boolean }> = [];
    const leaderGuard: PluginJobLeaderGuard = {
      isLeader: vi.fn(async () => leader),
      withSingletonLeadership: vi.fn(async (scope, fn, opts) => {
        leadershipCalls.push({ scope, requireElectedLeader: opts?.requireElectedLeader });
        if (!leader) return { acquired: false as const, reason: "peer_is_leader" };
        const value = await fn();
        return { acquired: true as const, value };
      }),
    };

    const { coordinator, emit, scheduler, jobStore } = createHarness({
      processRole: "worker",
      leaderGuard,
    });
    coordinator.start();

    // Follower loads two plugins -> neither is registered while non-leader.
    emit("plugin.loaded", { pluginId: "p-1", pluginKey: "acme.cron" });
    emit("plugin.loaded", { pluginId: "p-2", pluginKey: "acme.cron" });
    await coordinator.flush();

    expect(jobStore.syncJobDeclarations).not.toHaveBeenCalled();
    expect(scheduler.registerPlugin).not.toHaveBeenCalled();

    // Failover: this worker becomes leader and syncs leadership.
    leader = true;
    const promoted = await coordinator.syncLeadership();
    expect(promoted).toEqual({
      isLeader: true,
      registeredCount: 2,
      unregisteredCount: 0,
    });
    expect(scheduler.registerPlugin).toHaveBeenCalledTimes(2);
    expect(leadershipCalls).toEqual([
      { scope: SINGLETON_LEADER_SCOPES.pluginScheduledJobs, requireElectedLeader: true },
      { scope: SINGLETON_LEADER_SCOPES.pluginScheduledJobs, requireElectedLeader: true },
    ]);

    // Demotion clears local tracking WITHOUT calling unregisterPlugin (which would
    // cancel the new leader's in-flight shared DB runs).
    leader = false;
    const demoted = await coordinator.syncLeadership();
    expect(demoted).toEqual({
      isLeader: false,
      registeredCount: 0,
      unregisteredCount: 2,
    });
    expect(scheduler.unregisterPlugin).not.toHaveBeenCalled();

    // Unload with removeData passes requireElectedLeader: true and skips purge when non-leader.
    emit("plugin.unloaded", { pluginId: "p-1", pluginKey: "acme.cron", removeData: true });
    await coordinator.flush();
    expect(jobStore.deleteAllJobs).not.toHaveBeenCalled();
    expect(leadershipCalls.at(-1)).toEqual({
      scope: SINGLETON_LEADER_SCOPES.pluginScheduledJobs,
      requireElectedLeader: true,
    });

    coordinator.stop();
  });

  it("handles lock_contended during plugin.unloaded data purge without throwing", async () => {
    const leaderGuard: PluginJobLeaderGuard = {
      isLeader: async () => true,
      withSingletonLeadership: vi.fn(async () => ({
        acquired: false as const,
        reason: "lock_contended",
      })),
    };
    const { coordinator, emit, jobStore } = createHarness({
      processRole: "worker",
      leaderGuard,
    });
    coordinator.start();

    emit("plugin.unloaded", { pluginId: "p-contended", pluginKey: "acme.cron", removeData: true });
    await coordinator.flush();

    expect(jobStore.deleteAllJobs).not.toHaveBeenCalled();
    coordinator.stop();
  });

  it("cancels stale in-flight plugin.loaded registration if plugin.disabled fires before lock acquisition finishes", async () => {
    let releaseLock!: () => void;
    const lockGate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const leaderGuard: PluginJobLeaderGuard = {
      isLeader: async () => true,
      withSingletonLeadership: async (_scope, fn) => {
        await lockGate;
        const value = await fn();
        return { acquired: true as const, value };
      },
    };

    const { coordinator, emit, scheduler } = createHarness({
      processRole: "worker",
      leaderGuard,
    });
    coordinator.start();

    emit("plugin.loaded", { pluginId: "p-race", pluginKey: "acme.cron" });
    emit("plugin.disabled", { pluginId: "p-race", pluginKey: "acme.cron", reason: "disabled" });
    releaseLock();
    await coordinator.flush();

    expect(scheduler.registerPlugin).not.toHaveBeenCalled();
    coordinator.stop();
  });

  it("cleans up a stale registration if stop() arrives while scheduler.registerPlugin is in flight", async () => {
    let enteredRegister!: () => void;
    const registerEntered = new Promise<void>((resolve) => {
      enteredRegister = resolve;
    });
    let releaseRegister!: () => void;
    const registerGate = new Promise<void>((resolve) => {
      releaseRegister = resolve;
    });

    const leaderGuard: PluginJobLeaderGuard = {
      isLeader: async () => true,
      withSingletonLeadership: async (_scope, fn) => {
        const value = await fn();
        return { acquired: true as const, value };
      },
    };

    const { coordinator, emit, scheduler } = createHarness({
      processRole: "worker",
      leaderGuard,
      registerPluginImpl: async () => {
        enteredRegister();
        await registerGate;
      },
    });
    coordinator.start();

    emit("plugin.loaded", { pluginId: "p-stop-race", pluginKey: "acme.cron" });
    await registerEntered;

    // stop() fires while scheduler.registerPlugin() is still awaiting.
    coordinator.stop();
    releaseRegister();
    await coordinator.flush();

    expect(scheduler.registerPlugin).toHaveBeenCalledWith("p-stop-race");
    expect(scheduler.unregisterPlugin).toHaveBeenCalledWith("p-stop-race");
  });
});

describe("createLeaderGatedPluginJobScheduler", () => {
  it("disables start, tick, and triggerJob on processRole=web with zero scheduler calls", async () => {
    const inner: PluginJobScheduler = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      registerPlugin: vi.fn(async () => {}),
      unregisterPlugin: vi.fn(async () => {}),
      triggerJob: vi.fn(async () => ({ runId: "r-1", jobId: "j-1" })),
      tick: vi.fn(async () => {}),
      diagnostics: vi.fn(() => ({
        running: true,
        activeJobCount: 0,
        activeJobIds: [],
        tickCount: 1,
        lastTickAt: null,
      })),
    };

    const gated = createLeaderGatedPluginJobScheduler(inner, { processRole: "web" });
    const deliveryCoordinator = {
      register: vi.fn(),
    } as unknown as ReturnType<typeof createDeliveryWorkCoordinator>;

    await gated.start(deliveryCoordinator);
    await gated.tick();
    await expect(gated.triggerJob("j-1")).rejects.toThrow(/web_metadata_only/);
    expect(gated.diagnostics()).toEqual({
      running: false,
      activeJobCount: 0,
      activeJobIds: [],
      tickCount: 0,
      lastTickAt: null,
    });
    expect(inner.start).not.toHaveBeenCalled();
    expect(inner.tick).not.toHaveBeenCalled();
    expect(inner.triggerJob).not.toHaveBeenCalled();
  });

  it("gates coordinator-registered runs, retains retries on lock_contended, and stays quiet on followers", async () => {
    let guardState: "leader" | "follower" | "contended" = "contended";
    let registeredSpec: any;
    const deliveryCoordinator = {
      register: vi.fn((_queue: string, spec: any) => {
        registeredSpec = spec;
        return { ready: Promise.resolve(), wake: vi.fn(), stop: async () => {} };
      }),
    } as unknown as ReturnType<typeof createDeliveryWorkCoordinator>;

    const innerRun = vi.fn(async () => {});
    const inner: PluginJobScheduler = {
      start: vi.fn(async (coord) => {
        coord.register("plugin_schedules" as any, {
          retryMs: 30_000,
          run: innerRun,
          hasPending: async () => true,
          nextRunAt: () => Date.now() + 30_000,
        });
      }),
      stop: vi.fn(async () => {}),
      registerPlugin: vi.fn(async () => {}),
      unregisterPlugin: vi.fn(async () => {}),
      triggerJob: vi.fn(async () => ({ runId: "r-1", jobId: "j-1" })),
      tick: vi.fn(async () => {}),
      diagnostics: vi.fn(() => ({
        running: true,
        activeJobCount: 0,
        activeJobIds: [],
        tickCount: 0,
        lastTickAt: null,
      })),
    };

    const leaderGuard: PluginJobLeaderGuard = {
      withSingletonLeadership: vi.fn(async (_scope, fn, opts) => {
        expect(opts?.requireElectedLeader).toBe(true);
        if (guardState === "contended") {
          return { acquired: false as const, reason: "lock_contended" };
        }
        if (guardState === "follower") {
          return { acquired: false as const, reason: "peer_is_leader" };
        }
        const value = await fn();
        return { acquired: true as const, value };
      }),
    };

    const gated = createLeaderGatedPluginJobScheduler(inner, {
      processRole: "worker",
      leaderGuard,
    });
    await gated.start(deliveryCoordinator);

    // Temporary lock_contended MUST preserve hasPending and nextRunAt so the
    // elected leader retries once contention clears.
    await registeredSpec.run(new AbortController().signal);
    expect(innerRun).not.toHaveBeenCalled();
    expect(await registeredSpec.hasPending()).toBe(true);
    expect(registeredSpec.nextRunAt()).not.toBeNull();

    // Follower run skips innerRun and suppresses hasPending/nextRunAt so it stays quiet.
    guardState = "follower";
    await registeredSpec.run(new AbortController().signal);
    expect(innerRun).not.toHaveBeenCalled();
    expect(await registeredSpec.hasPending()).toBe(false);
    expect(registeredSpec.nextRunAt()).toBeNull();

    // After promotion + registerPlugin wake, leader runs innerRun normally.
    guardState = "leader";
    await gated.registerPlugin("p-1");
    await registeredSpec.run(new AbortController().signal);
    expect(innerRun).toHaveBeenCalledTimes(1);
    expect(await registeredSpec.hasPending()).toBe(true);
    expect(registeredSpec.nextRunAt()).not.toBeNull();
  });
});

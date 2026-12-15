import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import {
  createPluginJobCoordinator,
  type PluginJobLeaderGuard,
} from "./plugin-job-coordinator.js";
import type { PluginLifecycleManager } from "./plugin-lifecycle.js";
import type { PluginJobScheduler } from "./plugin-job-scheduler.js";
import type { PluginJobStore } from "./plugin-job-store.js";
import { SINGLETON_LEADER_SCOPES } from "./singleton-leader-lease.js";

function createHarness(options: {
  leaderGuard?: PluginJobLeaderGuard;
  processRole?: "all" | "web" | "worker";
  manifests?: Record<string, PaperclipPluginManifestV1>;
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
    registerPlugin: vi.fn(async () => {}),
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

  it("gates plugin job sync and registration behind leaderGuard and handles leadership failover cleanly", async () => {
    let leader = false;
    const leaderGuard: PluginJobLeaderGuard = {
      isLeader: vi.fn(async () => leader),
      withSingletonLeadership: vi.fn(async (scope, fn) => {
        expect(scope).toBe(SINGLETON_LEADER_SCOPES.pluginScheduledJobs);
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
    expect(scheduler.registerPlugin).toHaveBeenNthCalledWith(1, "p-1");
    expect(scheduler.registerPlugin).toHaveBeenNthCalledWith(2, "p-2");

    // Demotion: another worker becomes leader -> local scheduler unregisters all plugins.
    leader = false;
    const demoted = await coordinator.syncLeadership();
    expect(demoted).toEqual({
      isLeader: false,
      registeredCount: 0,
      unregisteredCount: 2,
    });
    expect(scheduler.unregisterPlugin).toHaveBeenCalledTimes(2);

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
    // Disable arrives before the loaded handler finishes awaiting leadership.
    emit("plugin.disabled", { pluginId: "p-race", pluginKey: "acme.cron", reason: "disabled" });
    releaseLock();
    await coordinator.flush();

    expect(scheduler.registerPlugin).not.toHaveBeenCalled();
    coordinator.stop();
  });
});

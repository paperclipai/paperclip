/**
 * Bounded plugin activation concurrency, shutdown coordination, and lifecycle
 * race guards in pluginLoader.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const mockRegistry = vi.hoisted(() => ({
  getById: vi.fn(),
  getByKey: vi.fn(),
  list: vi.fn(),
  listInstalled: vi.fn(),
  listByStatus: vi.fn(),
  listConfigs: vi.fn(),
  update: vi.fn(),
  updateStatus: vi.fn(),
  updateStatusIf: vi.fn(),
  upsertConfig: vi.fn(),
  getConfig: vi.fn(),
  delete: vi.fn(),
}));

vi.mock("../services/plugin-registry.js", () => ({
  pluginRegistryService: () => mockRegistry,
}));

import { pluginLoader } from "../services/plugin-loader.js";
import type { PluginRuntimeServices } from "../services/plugin-loader.js";

interface TestPluginRecord {
  id: string;
  pluginKey: string;
  packageName: string;
  packagePath: string;
  version: string;
  apiVersion: number;
  categories: string[];
  status: string;
  lastError: string | null;
  installOrder: number;
  manifestJson: Record<string, unknown>;
}

function createFixturePlugin(
  root: string,
  index: number,
  options: {
    id?: string;
    keyPrefix?: string;
    status?: string;
    lastError?: string | null;
    withJobsAndTools?: boolean;
  } = {},
): TestPluginRecord {
  const keyPrefix = options.keyPrefix ?? "example.plugin";
  const pluginKey = `${keyPrefix}-${index}`;
  const packageName = `@example/${pluginKey.replace(/^example\./, "")}`;
  const packageRoot = path.join(root, `plugin-${index}`);
  mkdirSync(path.join(packageRoot, "dist"), { recursive: true });

  const manifest: Record<string, unknown> = {
    id: pluginKey,
    apiVersion: 1,
    version: "1.0.0",
    displayName: `Plugin ${index}`,
    description: "Fixture",
    author: "Test",
    categories: ["automation"],
    capabilities: options.withJobsAndTools
      ? ["issues.read", "jobs.schedule", "agent.tools.register"]
      : ["issues.read"],
    entrypoints: { worker: "dist/worker.js" },
    ...(options.withJobsAndTools
      ? {
          jobs: [{ jobKey: "sync", displayName: "Sync", schedule: "0 * * * *" }],
          tools: [{ name: "tool-0", displayName: "Tool 0", description: "Test", parametersSchema: {} }],
        }
      : {}),
  };

  writeFileSync(
    path.join(packageRoot, "package.json"),
    JSON.stringify({
      name: packageName,
      version: "1.0.0",
      type: "module",
      paperclipPlugin: { manifest: "dist/manifest.js", worker: "dist/worker.js" },
    }),
  );
  writeFileSync(path.join(packageRoot, "dist/manifest.js"), `export default ${JSON.stringify(manifest)};\n`);
  writeFileSync(path.join(packageRoot, "dist/worker.js"), "export default {};\n");

  return {
    id: options.id ?? `plugin-${index}`,
    pluginKey,
    packageName,
    packagePath: packageRoot,
    version: "1.0.0",
    apiVersion: 1,
    categories: [],
    status: options.status ?? "ready",
    lastError: options.lastError ?? null,
    installOrder: index,
    manifestJson: manifest,
  };
}

function createActivationRuntime(
  overrides: Partial<{
    startWorker: (pluginId: string) => Promise<unknown>;
    stopWorker: (pluginId: string) => Promise<void>;
    stopAll: () => Promise<void>;
    isRunning: (pluginId: string) => boolean;
    syncJobDeclarations: (pluginId: string, jobs: unknown) => Promise<void>;
  }> = {},
) {
  const running = new Set<string>();
  const runtime = {
    lifecycleManager: {
      markError: vi.fn(async () => ({})),
    },
    workerManager: {
      startWorker: vi.fn(async (pluginId: string) => {
        if (overrides.startWorker) {
          return overrides.startWorker(pluginId);
        }
        running.add(pluginId);
        return {} as never;
      }),
      getWorker: vi.fn((pluginId: string) => (running.has(pluginId) ? { status: "running" } : undefined)),
      stopWorker: vi.fn(async (pluginId: string) => {
        if (overrides.stopWorker) {
          await overrides.stopWorker(pluginId);
          return;
        }
        running.delete(pluginId);
      }),
      stopAll: vi.fn(async () => {
        if (overrides.stopAll) {
          await overrides.stopAll();
          return;
        }
        running.clear();
      }),
      isRunning: vi.fn((pluginId: string) =>
        overrides.isRunning ? overrides.isRunning(pluginId) : running.has(pluginId),
      ),
    },
    jobStore: {
      syncJobDeclarations: vi.fn(async (pluginId: string, jobs: unknown) => {
        if (overrides.syncJobDeclarations) {
          await overrides.syncJobDeclarations(pluginId, jobs);
        }
      }),
    },
    jobScheduler: {
      registerPlugin: vi.fn(async () => undefined),
      unregisterPlugin: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
    },
    eventBus: {
      forPlugin: vi.fn(() => ({})),
      subscriptionCount: vi.fn(() => 0),
      clearPlugin: vi.fn(),
    },
    toolDispatcher: {
      registerPluginTools: vi.fn(),
      unregisterPluginTools: vi.fn(),
    },
    buildHostHandlers: vi.fn(() => ({})),
    instanceInfo: { hostVersion: "0.0.0-test" },
  } as unknown as PluginRuntimeServices;

  return { runtime, running };
}

function withTempRoot<T>(prefix: string, run: (root: string) => Promise<T>): Promise<T> {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  return run(root).finally(() => {
    rmSync(root, { recursive: true, force: true });
  });
}

describe("pluginLoader activation concurrency and lifecycle guards", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockRegistry.listConfigs.mockResolvedValue([]);
  });

  it("bounds loadAll worker activation concurrency and preserves result order across failures", async () => {
    await withTempRoot("plugin-loadall-concurrency-", async (root) => {
      const plugins = Array.from({ length: 8 }, (_, index) => createFixturePlugin(root, index));
      const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));
      mockRegistry.listByStatus.mockImplementation(async (status: string) =>
        status === "ready" ? plugins : [],
      );
      mockRegistry.getById.mockImplementation(async (id: string) => byId.get(id) ?? null);

      let activeStarts = 0;
      let peakActiveStarts = 0;
      const { runtime } = createActivationRuntime({
        startWorker: async (pluginId: string) => {
          activeStarts += 1;
          peakActiveStarts = Math.max(peakActiveStarts, activeStarts);
          await new Promise((resolve) => setTimeout(resolve, 15));
          activeStarts -= 1;
          if (pluginId === "plugin-2") throw new Error("simulated boot crash");
          return {};
        },
        isRunning: () => false,
      });

      const loader = pluginLoader(
        {} as Db,
        { localPluginDir: root, enableLocalFilesystem: false, enableNpmDiscovery: false },
        runtime,
      );

      const result = await loader.loadAll();

      expect(peakActiveStarts).toBeGreaterThan(1);
      expect(peakActiveStarts).toBeLessThanOrEqual(4);
      expect(result.total).toBe(8);
      expect(result.succeeded).toBe(7);
      expect(result.failed).toBe(1);
      expect(result.results.map((entry) => entry.plugin.id)).toEqual(plugins.map((p) => p.id));
      expect(result.results[2]?.success).toBe(false);
    });
  });

  it("shares the activation concurrency cap between loadAll and boot timeout retries", async () => {
    await withTempRoot("plugin-retry-concurrency-", async (root) => {
      const plugins = Array.from({ length: 4 }, (_, index) =>
        createFixturePlugin(root, index, { keyPrefix: "example.retry-plugin" }),
      );
      const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));
      mockRegistry.listByStatus.mockImplementation(async (status: string) =>
        status === "ready" ? plugins : [],
      );
      mockRegistry.getById.mockImplementation(async (id: string) => byId.get(id) ?? null);
      mockRegistry.updateStatusIf.mockResolvedValue(null);

      let activeStarts = 0;
      let peakActiveStarts = 0;
      const attempts = new Map<string, number>();
      const { runtime, running } = createActivationRuntime({
        startWorker: async (pluginId: string) => {
          activeStarts += 1;
          peakActiveStarts = Math.max(peakActiveStarts, activeStarts);
          const attempt = (attempts.get(pluginId) ?? 0) + 1;
          attempts.set(pluginId, attempt);
          const isFirstBatch = pluginId === "plugin-0" || pluginId === "plugin-1";
          await new Promise((resolve) => setTimeout(resolve, isFirstBatch && attempt === 1 ? 5 : 40));
          activeStarts -= 1;
          if (isFirstBatch && attempt === 1) {
            throw Object.assign(new Error("RPC initialize timed out"), {
              code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
            });
          }
          running.add(pluginId);
          return {};
        },
      });

      const loader = pluginLoader(
        {} as Db,
        {
          localPluginDir: root,
          enableLocalFilesystem: false,
          enableNpmDiscovery: false,
          loadAllConcurrency: 2,
          activationTimeoutRetryDelaysMs: [10],
        },
        runtime,
      );

      await loader.loadAll();
      await vi.waitFor(() => {
        expect(attempts.get("plugin-0")).toBe(2);
        expect(attempts.get("plugin-1")).toBe(2);
      });
      await loader.shutdownAll();

      expect(peakActiveStarts).toBe(2);
      expect(running.size).toBe(0);
    });
  });

  it("stops queued loadAll activations when shutdownAll runs during boot", async () => {
    await withTempRoot("plugin-shutdown-boot-", async (root) => {
      const plugins = Array.from({ length: 6 }, (_, index) =>
        createFixturePlugin(root, index, { keyPrefix: "example.shutdown-plugin" }),
      );
      const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));
      mockRegistry.listByStatus.mockImplementation(async (status: string) =>
        status === "ready" ? plugins : [],
      );
      mockRegistry.getById.mockImplementation(async (id: string) => byId.get(id) ?? null);

      const startedPluginIds: string[] = [];
      const pendingRejects: Array<(err: Error) => void> = [];
      const firstBatchStarted = Promise.withResolvers<void>();

      const { runtime } = createActivationRuntime({
        startWorker: (pluginId: string) => {
          startedPluginIds.push(pluginId);
          if (startedPluginIds.length === 2) firstBatchStarted.resolve();
          return new Promise<never>((_resolve, reject) => {
            pendingRejects.push(reject);
          });
        },
        stopAll: async () => {
          while (pendingRejects.length > 0) {
            pendingRejects.shift()!(new Error("worker stopped during shutdown"));
          }
        },
        isRunning: () => false,
      });

      const loader = pluginLoader(
        {} as Db,
        {
          localPluginDir: root,
          enableLocalFilesystem: false,
          enableNpmDiscovery: false,
          loadAllConcurrency: 2,
        },
        runtime,
      );

      const loadAllPromise = loader.loadAll();
      await firstBatchStarted.promise;
      await loader.shutdownAll();
      const result = await loadAllPromise;

      expect([...startedPluginIds].sort()).toEqual(["plugin-0", "plugin-1"]);
      expect(result.succeeded).toBe(0);
      expect(runtime.lifecycleManager.markError).not.toHaveBeenCalled();
      expect(runtime.jobScheduler.registerPlugin).not.toHaveBeenCalled();
      expect(runtime.toolDispatcher.registerPluginTools).not.toHaveBeenCalled();
    });
  });

  it("skips queued plugins that are disabled while waiting for an activation slot", async () => {
    await withTempRoot("plugin-disable-queued-", async (root) => {
      const plugins = Array.from({ length: 2 }, (_, index) =>
        createFixturePlugin(root, index, { keyPrefix: "example.disable-queued" }),
      );
      const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));
      mockRegistry.listByStatus.mockImplementation(async (status: string) =>
        status === "ready" ? plugins : [],
      );
      mockRegistry.getById.mockImplementation(async (id: string) => byId.get(id) ?? null);

      const startedPluginIds: string[] = [];
      const { runtime } = createActivationRuntime({
        startWorker: async (pluginId: string) => {
          startedPluginIds.push(pluginId);
          if (pluginId === "plugin-0") {
            byId.set("plugin-1", { ...plugins[1]!, status: "disabled" });
          }
          return {};
        },
        isRunning: () => false,
      });

      const loader = pluginLoader(
        {} as Db,
        {
          localPluginDir: root,
          enableLocalFilesystem: false,
          enableNpmDiscovery: false,
          loadAllConcurrency: 1,
        },
        runtime,
      );

      const result = await loader.loadAll();

      expect(startedPluginIds).toEqual(["plugin-0"]);
      expect(result.succeeded).toBe(1);
      expect(result.failed).toBe(1);
      expect(result.results[1]?.success).toBe(false);
      expect(result.results[1]?.error).toContain("disabled");
      expect(runtime.lifecycleManager.markError).not.toHaveBeenCalled();
    });
  });

  it("tears down a freshly-started worker without registering jobs or tools if disabled during startWorker", async () => {
    await withTempRoot("plugin-disable-post-start-", async (root) => {
      const plugin = createFixturePlugin(root, 0, {
        id: "plugin-mid-start",
        keyPrefix: "example.disable-mid-start",
        withJobsAndTools: true,
      });
      let currentRecord: TestPluginRecord = plugin;
      mockRegistry.listByStatus.mockImplementation(async (status: string) =>
        status === "ready" ? [plugin] : [],
      );
      mockRegistry.getById.mockImplementation(async () => currentRecord);

      const { runtime, running } = createActivationRuntime({
        startWorker: async (pluginId: string) => {
          running.add(pluginId);
          currentRecord = { ...plugin, status: "disabled" };
          return {};
        },
      });

      const loader = pluginLoader(
        {} as Db,
        { localPluginDir: root, enableLocalFilesystem: false, enableNpmDiscovery: false },
        runtime,
      );

      const result = await loader.loadAll();

      expect(result.succeeded).toBe(0);
      expect(result.failed).toBe(1);
      expect(result.results[0]?.success).toBe(false);
      expect(result.results[0]?.error).toContain("disabled");
      expect(result.results[0]?.registered.worker).toBe(false);
      expect(runtime.workerManager.stopWorker).toHaveBeenCalledExactlyOnceWith(plugin.id);
      expect(runtime.jobStore.syncJobDeclarations).not.toHaveBeenCalled();
      expect(runtime.jobScheduler.registerPlugin).not.toHaveBeenCalled();
      expect(runtime.toolDispatcher.registerPluginTools).not.toHaveBeenCalled();
      expect(runtime.lifecycleManager.markError).not.toHaveBeenCalled();
    });
  });

  it("aborts job and tool registration when shutdownAll starts during post-start setup", async () => {
    await withTempRoot("plugin-shutdown-post-start-", async (root) => {
      const plugin = createFixturePlugin(root, 0, {
        id: "plugin-post-start",
        keyPrefix: "example.shutdown-post-start",
        withJobsAndTools: true,
      });
      mockRegistry.listByStatus.mockImplementation(async (status: string) =>
        status === "ready" ? [plugin] : [],
      );
      mockRegistry.getById.mockResolvedValue(plugin);

      const syncEntered = Promise.withResolvers<void>();
      const syncGate = Promise.withResolvers<void>();
      const { runtime, running } = createActivationRuntime({
        stopAll: async () => {
          running.clear();
          syncGate.resolve();
        },
        syncJobDeclarations: async () => {
          syncEntered.resolve();
          await syncGate.promise;
        },
      });

      const loader = pluginLoader(
        {} as Db,
        { localPluginDir: root, enableLocalFilesystem: false, enableNpmDiscovery: false },
        runtime,
      );

      const loadAllPromise = loader.loadAll();
      await syncEntered.promise;
      await loader.shutdownAll();
      const result = await loadAllPromise;

      expect(result.succeeded).toBe(0);
      expect(result.failed).toBe(1);
      expect(result.results[0]?.error).toBe("Plugin loader is shutting down");
      expect(result.results[0]?.registered.worker).toBe(false);
      expect(result.results[0]?.registered.jobs).toBe(0);
      expect(result.results[0]?.registered.tools).toBe(0);
      expect(runtime.jobScheduler.registerPlugin).not.toHaveBeenCalled();
      expect(runtime.toolDispatcher.registerPluginTools).not.toHaveBeenCalled();
      expect(runtime.lifecycleManager.markError).not.toHaveBeenCalled();
    });
  });

  it("does not stop a lazily recovered provider when a queued timeout retry fires behind it", async () => {
    await withTempRoot("plugin-lazy-retry-race-", async (root) => {
      const providerPlugin = createFixturePlugin(root, 0, { keyPrefix: "example.race-plugin" });
      const blockerPlugin = createFixturePlugin(root, 1, { keyPrefix: "example.race-plugin" });
      const byId = new Map<string, TestPluginRecord>([
        [providerPlugin.id, providerPlugin],
        [blockerPlugin.id, blockerPlugin],
      ]);

      mockRegistry.listByStatus.mockImplementation(async (status: string) =>
        status === "ready" ? [providerPlugin, blockerPlugin] : [],
      );
      mockRegistry.getById.mockImplementation(async (id: string) => byId.get(id) ?? null);
      mockRegistry.updateStatusIf.mockImplementation(
        async (id: string, _where: unknown, patch: { lastError?: string | null }) => {
          const current = byId.get(id);
          if (!current) return null;
          const next: TestPluginRecord = { ...current, lastError: patch.lastError ?? null };
          byId.set(id, next);
          return next;
        },
      );

      const startAttempts = new Map<string, number>();
      const blockerStarted = Promise.withResolvers<void>();
      const blockerGate = Promise.withResolvers<void>();
      const { runtime, running } = createActivationRuntime({
        startWorker: async (pluginId: string) => {
          const attempt = (startAttempts.get(pluginId) ?? 0) + 1;
          startAttempts.set(pluginId, attempt);
          if (running.has(pluginId)) {
            throw new Error(`Worker already running for plugin ${pluginId}`);
          }
          if (pluginId === providerPlugin.id && attempt === 1) {
            throw Object.assign(new Error("RPC initialize timed out"), {
              code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
            });
          }
          if (pluginId === blockerPlugin.id) {
            blockerStarted.resolve();
            await blockerGate.promise;
          }
          running.add(pluginId);
          return {};
        },
      });

      const loader = pluginLoader(
        {} as Db,
        {
          localPluginDir: root,
          enableLocalFilesystem: false,
          enableNpmDiscovery: false,
          loadAllConcurrency: 1,
          activationTimeoutRetryDelaysMs: [15],
        },
        runtime,
      );

      const loadAllPromise = loader.loadAll();
      await blockerStarted.promise;

      const lazyRecoveryPromise = loader.loadSingle(providerPlugin.id, { markErrorOnFailure: false });
      await new Promise((resolve) => setTimeout(resolve, 35));

      blockerGate.resolve();
      const [loadAllResult, lazyResult] = await Promise.all([loadAllPromise, lazyRecoveryPromise]);
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(loadAllResult.total).toBe(2);
      expect(lazyResult.success).toBe(true);
      expect(running.has(providerPlugin.id)).toBe(true);
      expect(startAttempts.get(providerPlugin.id)).toBe(2);
      expect(runtime.lifecycleManager.markError).not.toHaveBeenCalled();

      await loader.shutdownAll();
    });
  });

  it("tears down worker and registrations if disabled during final timeout lastError cleanup", async () => {
    await withTempRoot("plugin-disable-final-cleanup-", async (root) => {
      const plugin = createFixturePlugin(root, 0, {
        id: "plugin-final-cleanup",
        keyPrefix: "example.disable-final-cleanup",
        lastError: "Activation timed out; retrying in 5s (retry 1 of 4): RPC initialize timed out",
        withJobsAndTools: true,
      });

      let currentRecord: TestPluginRecord = plugin;
      mockRegistry.getById.mockImplementation(async () => currentRecord);
      mockRegistry.updateStatusIf.mockImplementation(async () => {
        currentRecord = { ...plugin, status: "disabled", lastError: null };
        return null;
      });

      const { runtime, running } = createActivationRuntime();
      const loader = pluginLoader(
        {} as Db,
        { localPluginDir: root, enableLocalFilesystem: false, enableNpmDiscovery: false },
        runtime,
      );

      const result = await loader.loadSingle(plugin.id);

      expect(result.success).toBe(false);
      expect(result.error).toContain("disabled");
      expect(result.registered.worker).toBe(false);
      expect(result.registered.jobs).toBe(0);
      expect(result.registered.tools).toBe(0);
      expect(running.has(plugin.id)).toBe(false);
      expect(runtime.workerManager.stopWorker).toHaveBeenCalledExactlyOnceWith(plugin.id);
      expect(runtime.jobScheduler.unregisterPlugin).toHaveBeenCalledExactlyOnceWith(plugin.id);
      expect(runtime.toolDispatcher.unregisterPluginTools).toHaveBeenCalledExactlyOnceWith(plugin.pluginKey);
      expect(runtime.lifecycleManager.markError).not.toHaveBeenCalled();
    });
  });

  it("starts a replacement worker when unloadSingle + loadSingle restart occurs during job setup", async () => {
    await withTempRoot("plugin-restart-during-setup-", async (root) => {
      const plugin = createFixturePlugin(root, 0, {
        id: "plugin-restart-race",
        keyPrefix: "example.restart-race",
        withJobsAndTools: true,
      });
      mockRegistry.listByStatus.mockImplementation(async (status: string) =>
        status === "ready" ? [plugin] : [],
      );
      mockRegistry.getById.mockResolvedValue(plugin);

      let startCount = 0;
      let syncCount = 0;
      const firstSyncEntered = Promise.withResolvers<void>();
      const releaseFirstSync = Promise.withResolvers<void>();

      const { runtime, running } = createActivationRuntime({
        startWorker: async (pluginId: string) => {
          startCount += 1;
          running.add(pluginId);
          return {};
        },
        syncJobDeclarations: async () => {
          syncCount += 1;
          if (syncCount === 1) {
            firstSyncEntered.resolve();
            await releaseFirstSync.promise;
          }
        },
      });

      const loader = pluginLoader(
        {} as Db,
        { localPluginDir: root, enableLocalFilesystem: false, enableNpmDiscovery: false },
        runtime,
      );

      // Initial startup enters syncJobDeclarations after spawning worker #1.
      const bootPromise = loader.loadAll();
      await firstSyncEntered.promise;
      expect(running.has(plugin.id)).toBe(true);

      // Config save triggers restartWorker(): unloadSingle() tears down worker #1,
      // then loadSingle() requests a fresh activation while boot is still in flight.
      await loader.unloadSingle(plugin.id, plugin.pluginKey);
      expect(running.has(plugin.id)).toBe(false);

      const restartPromise = loader.loadSingle(plugin.id);
      releaseFirstSync.resolve();

      const [bootResult, restartResult] = await Promise.all([bootPromise, restartPromise]);

      expect(bootResult.results[0]?.success).toBe(false);
      expect(bootResult.results[0]?.error).toContain("unloaded or restarted");
      expect(restartResult.success).toBe(true);
      expect(restartResult.registered.worker).toBe(true);
      expect(restartResult.registered.jobs).toBe(1);
      expect(restartResult.registered.tools).toBe(1);
      expect(startCount).toBe(2);
      expect(running.has(plugin.id)).toBe(true);
      expect(runtime.lifecycleManager.markError).not.toHaveBeenCalled();
    });
  });
});

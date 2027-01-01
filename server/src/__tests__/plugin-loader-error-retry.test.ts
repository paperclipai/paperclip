/**
 * loadAll boot retry for plugins stranded in error status.
 *
 * An activation failure marks a plugin `error`, and the loader used to skip
 * those rows on every later boot — the row stayed dead until an operator
 * flipped it back to `ready` by hand, even when the underlying cause (missing
 * package dependencies, a stale build output) had long been fixed on disk.
 * loadAll now queues errored plugins for one retry per boot: it flips each row
 * to `ready` first (the error status cannot legally re-enter `error`, so a
 * failed retry could not re-mark itself otherwise) and then activates it like
 * any ready plugin. A retry that fails re-records the error through markError.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { distributionBundleDigest, distributionPluginActivationGuard, readDistributionPluginCatalog } from "../services/distribution-plugin-catalog.js";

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

function createPluginRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: "plugin-err-1",
    pluginKey: "example.broken-plugin",
    packageName: "@example/broken-plugin",
    packagePath: "/nonexistent/broken-plugin",
    version: "1.0.0",
    apiVersion: 1,
    categories: [],
    status: "error",
    lastError: "Activation failed: previous boot failure",
    installOrder: 1,
    manifestJson: {
      id: "example.broken-plugin",
      apiVersion: 1,
      version: "1.0.0",
      displayName: "Broken Plugin",
      description: "Fixture",
      author: "Test",
      categories: [],
      capabilities: [],
      entrypoints: { worker: "dist/worker.js" },
    },
    ...overrides,
  };
}

function createRuntimeServices() {
  return {
    lifecycleManager: {
      markError: vi.fn(async () => createPluginRecord()),
    },
    workerManager: {},
    eventBus: {},
    jobScheduler: {},
    jobStore: {},
    toolDispatcher: {},
    buildHostHandlers: vi.fn(() => ({})),
    instanceInfo: { hostVersion: "0.0.0-test" },
  } as unknown as PluginRuntimeServices;
}

function createLoader(runtimeServices: PluginRuntimeServices) {
  return pluginLoader(
    {} as unknown as Db,
    { localPluginDir: "/nonexistent/local-plugins", enableLocalFilesystem: false, enableNpmDiscovery: false },
    runtimeServices,
  );
}

describe("pluginLoader.loadAll error retry", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("reports a timeout cooldown without starting another activation or masking permanent errors", async () => {
    const loader = createLoader(createRuntimeServices());
    const timeout = createPluginRecord({ lastError: "Activation timed out after 4 retries: Worker initialize failed" });
    const update = Promise.withResolvers<null>();
    mockRegistry.updateStatusIf.mockReturnValue(update.promise);
    const clock = vi.spyOn(Date, "now").mockReturnValue(100_000);
    try {
      expect(loader.requestActivationTimeoutRecovery(timeout)).toBe("in_flight");
      expect(loader.requestActivationTimeoutRecovery(timeout)).toBe("in_flight");
      update.resolve(null);
      await update.promise;
      clock.mockReturnValue(159_999);
      expect(loader.requestActivationTimeoutRecovery(timeout)).toBe("cooldown");
      expect(loader.requestActivationTimeoutRecovery(createPluginRecord())).toBe("unavailable");
      expect(loader.requestActivationTimeoutRecovery({ ...timeout, status: "disabled" })).toBe("unavailable");
      expect(mockRegistry.updateStatusIf).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(160_000);
      expect(loader.requestActivationTimeoutRecovery(timeout)).toBe("in_flight");
      expect(mockRegistry.updateStatusIf).toHaveBeenCalledTimes(2);
      await loader.stopActivationTimeoutRecovery();
      expect(loader.requestActivationTimeoutRecovery(timeout)).toBe("unavailable");
    } finally {
      update.resolve(null);
      clock.mockRestore();
      await loader.stopActivationTimeoutRecovery();
    }
  });

  it("flips an errored plugin to ready and retries its activation at boot", async () => {
    const erroredPlugin = createPluginRecord();
    const flippedPlugin = { ...erroredPlugin, status: "ready", lastError: null };
    mockRegistry.listByStatus.mockImplementation(async (status: string) => {
      if (status === "error") return [erroredPlugin];
      return [];
    });
    mockRegistry.updateStatus.mockResolvedValue(flippedPlugin);
    mockRegistry.getById.mockResolvedValue(flippedPlugin);

    const runtimeServices = createRuntimeServices();
    const loader = createLoader(runtimeServices);

    const result = await loader.loadAll();

    // The flip precedes activation, and clears the stale error.
    expect(mockRegistry.updateStatus).toHaveBeenCalledExactlyOnceWith(erroredPlugin.id, { status: "ready" });
    // The retried plugin joins the boot batch; its package is unresolvable, so
    // the attempt fails and re-records a fresh error via markError.
    expect(result.total).toBe(1);
    expect(result.succeeded).toBe(0);
    expect(result.failed).toBe(1);
    expect(runtimeServices.lifecycleManager.markError).toHaveBeenCalledWith(
      erroredPlugin.id,
      expect.stringContaining("Activation failed"),
    );
  });

  it("keeps loading ready plugins when the errored flip fails", async () => {
    const readyPlugin = createPluginRecord({
      id: "plugin-ready-1",
      pluginKey: "example.ready-plugin",
      status: "ready",
      lastError: null,
    });
    const erroredPlugin = createPluginRecord();
    mockRegistry.listByStatus.mockImplementation(async (status: string) => {
      if (status === "ready") return [readyPlugin];
      if (status === "error") return [erroredPlugin];
      return [];
    });
    mockRegistry.updateStatus.mockRejectedValue(new Error("db write refused"));
    mockRegistry.getById.mockImplementation(async (id: string) =>
      id === readyPlugin.id ? readyPlugin : erroredPlugin,
    );

    const loader = createLoader(createRuntimeServices());

    const result = await loader.loadAll();

    // The failed flip skips the retry but never aborts the boot load.
    expect(mockRegistry.updateStatus).toHaveBeenCalledExactlyOnceWith(erroredPlugin.id, { status: "ready" });
    expect(result.total).toBe(1);
    expect(result.results[0]?.plugin.id).toBe(readyPlugin.id);
  });

  it("returns the empty result when no plugin is ready or errored", async () => {
    mockRegistry.listByStatus.mockResolvedValue([]);

    const loader = createLoader(createRuntimeServices());

    const result = await loader.loadAll();

    expect(result).toEqual({ total: 0, succeeded: 0, failed: 0, results: [] });
  });

  it("rejects distribution capability escalation before saving a runtime refresh or starting a worker", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "distribution-refresh-")));
    try {
      const packageRoot = path.join(root, "distribution", "example");
      mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
      const plugin = createPluginRecord({ status: "ready", packagePath: packageRoot });
      const replacement = { ...plugin.manifestJson, categories: ["ui"], capabilities: ["issues.read"] };
      writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ name: plugin.packageName, version: "1.0.0", type: "module", paperclipPlugin: { manifest: "dist/manifest.js", worker: "dist/worker.js" } }));
      writeFileSync(path.join(packageRoot, "dist/manifest.js"), `export default ${JSON.stringify(replacement)};`);
      writeFileSync(path.join(packageRoot, "dist/worker.js"), "throw new Error('unapproved worker must not start');");
      writeFileSync(path.join(root, "distribution/catalog.json"), JSON.stringify({ schemaVersion: 1, plugins: [{ key: "example", pluginKey: plugin.pluginKey, version: "1.0.0", directory: "example", digest: distributionBundleDigest(packageRoot) }] }));
      const runtime = createRuntimeServices();
      const startWorker = vi.fn();
      runtime.workerManager.startWorker = startWorker;
      mockRegistry.getById.mockResolvedValue(plugin);
      const loader = pluginLoader({} as Db, {
        localPluginDir: root,
        assertPackageActivation: distributionPluginActivationGuard(root, readDistributionPluginCatalog(root, []), ["example"]),
      }, runtime);
      const result = await loader.loadSingle(plugin.id);
      expect(result.success).toBe(false);
      expect(result.error).toContain("capabilities require approval: issues.read");
      expect(mockRegistry.update).not.toHaveBeenCalled();
      expect(startWorker).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not import an npm fallback for a removed distribution install", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "distribution-removal-")));
    try {
      const packageRoot = path.join(root, "node_modules/@example/broken-plugin");
      mkdirSync(packageRoot, { recursive: true });
      const plugin = createPluginRecord({ status: "ready", packagePath: path.join(root, "distribution/removed") });
      writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ name: plugin.packageName, type: "module", paperclipPlugin: { manifest: "manifest.js" } }));
      writeFileSync(path.join(packageRoot, "manifest.js"), "throw new Error('fallback manifest must never import');");
      const runtime = createRuntimeServices();
      const startWorker = vi.fn();
      runtime.workerManager.startWorker = startWorker;
      mockRegistry.getById.mockResolvedValue(plugin);
      const loader = pluginLoader({} as Db, {
        localPluginDir: root,
        assertPackageActivation: distributionPluginActivationGuard(root, [], []),
      }, runtime);
      const result = await loader.loadSingle(plugin.id);
      expect(result.success).toBe(false);
      expect(result.error).toContain("Distribution plugin is absent or not selected");
      expect(mockRegistry.update).not.toHaveBeenCalled();
      expect(startWorker).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("bounds loadAll worker activation concurrency and preserves result order across failures", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "plugin-loadall-concurrency-")));
    try {
      const plugins = Array.from({ length: 8 }, (_, index) => {
        const packageRoot = path.join(root, `plugin-${index}`);
        mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
        const pluginKey = `example.plugin-${index}`;
        const manifest = {
          id: pluginKey,
          apiVersion: 1,
          version: "1.0.0",
          displayName: `Plugin ${index}`,
          description: "Fixture",
          author: "Test",
          categories: ["automation"],
          capabilities: ["issues.read"],
          entrypoints: { worker: "dist/worker.js" },
        };
        writeFileSync(
          path.join(packageRoot, "package.json"),
          JSON.stringify({
            name: `@example/plugin-${index}`,
            version: "1.0.0",
            type: "module",
            paperclipPlugin: { manifest: "dist/manifest.js", worker: "dist/worker.js" },
          }),
        );
        writeFileSync(
          path.join(packageRoot, "dist/manifest.js"),
          `export default ${JSON.stringify(manifest)};\n`,
        );
        writeFileSync(path.join(packageRoot, "dist/worker.js"), "export default {};\n");
        return createPluginRecord({
          id: `plugin-${index}`,
          pluginKey,
          packageName: `@example/plugin-${index}`,
          packagePath: packageRoot,
          status: "ready",
          lastError: null,
          installOrder: index,
          manifestJson: manifest,
        });
      });

      const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));
      mockRegistry.listByStatus.mockImplementation(async (status: string) =>
        status === "ready" ? plugins : [],
      );
      mockRegistry.getById.mockImplementation(async (id: string) => byId.get(id) ?? null);
      mockRegistry.listConfigs.mockResolvedValue([]);

      let activeStarts = 0;
      let peakActiveStarts = 0;
      const runtime = createRuntimeServices();
      runtime.workerManager = {
        startWorker: vi.fn(async (pluginId: string) => {
          activeStarts += 1;
          peakActiveStarts = Math.max(peakActiveStarts, activeStarts);
          await new Promise((resolve) => setTimeout(resolve, 15));
          activeStarts -= 1;
          if (pluginId === "plugin-2") {
            throw new Error("simulated boot crash");
          }
          return {} as never;
        }),
        stopWorker: vi.fn(async () => undefined),
        isRunning: vi.fn(() => false),
      } as unknown as PluginRuntimeServices["workerManager"];
      runtime.jobStore = {
        syncJobDeclarations: vi.fn(async () => undefined),
      } as unknown as PluginRuntimeServices["jobStore"];
      runtime.jobScheduler = {
        registerPlugin: vi.fn(async () => undefined),
        unregisterPlugin: vi.fn(async () => undefined),
      } as unknown as PluginRuntimeServices["jobScheduler"];
      runtime.eventBus = {
        forPlugin: vi.fn(() => ({})),
        subscriptionCount: vi.fn(() => 0),
        clearPlugin: vi.fn(),
      } as unknown as PluginRuntimeServices["eventBus"];
      runtime.toolDispatcher = {
        registerPluginTools: vi.fn(),
        unregisterPlugin: vi.fn(),
      } as unknown as PluginRuntimeServices["toolDispatcher"];

      const loader = pluginLoader(
        {} as Db,
        {
          localPluginDir: root,
          enableLocalFilesystem: false,
          enableNpmDiscovery: false,
        },
        runtime,
      );

      const result = await loader.loadAll();

      expect(peakActiveStarts).toBeGreaterThan(1);
      expect(peakActiveStarts).toBeLessThanOrEqual(4);
      expect(result.total).toBe(8);
      expect(result.succeeded).toBe(7);
      expect(result.failed).toBe(1);
      expect(result.results.map((entry) => entry.plugin.id)).toEqual(
        plugins.map((plugin) => plugin.id),
      );
      expect(result.results[2]?.success).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("shares the activation concurrency cap between loadAll and boot timeout retries", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "plugin-retry-concurrency-")));
    try {
      const plugins = Array.from({ length: 4 }, (_, index) => {
        const packageRoot = path.join(root, `plugin-${index}`);
        mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
        const pluginKey = `example.retry-plugin-${index}`;
        const manifest = {
          id: pluginKey,
          apiVersion: 1,
          version: "1.0.0",
          displayName: `Retry Plugin ${index}`,
          description: "Fixture",
          author: "Test",
          categories: ["automation"],
          capabilities: ["issues.read"],
          entrypoints: { worker: "dist/worker.js" },
        };
        writeFileSync(
          path.join(packageRoot, "package.json"),
          JSON.stringify({
            name: `@example/retry-plugin-${index}`,
            version: "1.0.0",
            type: "module",
            paperclipPlugin: { manifest: "dist/manifest.js", worker: "dist/worker.js" },
          }),
        );
        writeFileSync(path.join(packageRoot, "dist/manifest.js"), `export default ${JSON.stringify(manifest)};\n`);
        writeFileSync(path.join(packageRoot, "dist/worker.js"), "export default {};\n");
        return createPluginRecord({
          id: `plugin-${index}`,
          pluginKey,
          packageName: `@example/retry-plugin-${index}`,
          packagePath: packageRoot,
          status: "ready",
          lastError: null,
          installOrder: index,
          manifestJson: manifest,
        });
      });

      const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));
      mockRegistry.listByStatus.mockImplementation(async (status: string) =>
        status === "ready" ? plugins : [],
      );
      mockRegistry.getById.mockImplementation(async (id: string) => byId.get(id) ?? null);
      mockRegistry.listConfigs.mockResolvedValue([]);
      mockRegistry.updateStatusIf.mockResolvedValue(null);

      let activeStarts = 0;
      let peakActiveStarts = 0;
      const attempts = new Map<string, number>();
      const running = new Set<string>();
      const runtime = createRuntimeServices();
      runtime.workerManager = {
        startWorker: vi.fn(async (pluginId: string) => {
          activeStarts += 1;
          peakActiveStarts = Math.max(peakActiveStarts, activeStarts);
          const attempt = (attempts.get(pluginId) ?? 0) + 1;
          attempts.set(pluginId, attempt);
          const isFirstBatch = pluginId === "plugin-0" || pluginId === "plugin-1";
          await new Promise((resolve) => setTimeout(resolve, isFirstBatch && attempt === 1 ? 5 : 40));
          activeStarts -= 1;
          if (isFirstBatch && attempt === 1) {
            const timeoutErr = Object.assign(new Error("RPC initialize timed out"), {
              code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
            });
            throw timeoutErr;
          }
          running.add(pluginId);
          return {} as never;
        }),
        getWorker: vi.fn(() => undefined),
        stopWorker: vi.fn(async (pluginId: string) => {
          running.delete(pluginId);
        }),
        stopAll: vi.fn(async () => {
          running.clear();
        }),
        isRunning: vi.fn((pluginId: string) => running.has(pluginId)),
      } as unknown as PluginRuntimeServices["workerManager"];
      runtime.jobStore = {
        syncJobDeclarations: vi.fn(async () => undefined),
      } as unknown as PluginRuntimeServices["jobStore"];
      runtime.jobScheduler = {
        registerPlugin: vi.fn(async () => undefined),
        unregisterPlugin: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
      } as unknown as PluginRuntimeServices["jobScheduler"];
      runtime.eventBus = {
        forPlugin: vi.fn(() => ({})),
        subscriptionCount: vi.fn(() => 0),
        clearPlugin: vi.fn(),
      } as unknown as PluginRuntimeServices["eventBus"];
      runtime.toolDispatcher = {
        registerPluginTools: vi.fn(),
        unregisterPluginTools: vi.fn(),
      } as unknown as PluginRuntimeServices["toolDispatcher"];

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
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stops queued loadAll activations when shutdownAll runs during boot", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "plugin-shutdown-boot-")));
    try {
      const plugins = Array.from({ length: 6 }, (_, index) => {
        const packageRoot = path.join(root, `plugin-${index}`);
        mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
        const pluginKey = `example.shutdown-plugin-${index}`;
        const manifest = {
          id: pluginKey,
          apiVersion: 1,
          version: "1.0.0",
          displayName: `Shutdown Plugin ${index}`,
          description: "Fixture",
          author: "Test",
          categories: ["automation"],
          capabilities: ["issues.read"],
          entrypoints: { worker: "dist/worker.js" },
        };
        writeFileSync(
          path.join(packageRoot, "package.json"),
          JSON.stringify({
            name: `@example/shutdown-plugin-${index}`,
            version: "1.0.0",
            type: "module",
            paperclipPlugin: { manifest: "dist/manifest.js", worker: "dist/worker.js" },
          }),
        );
        writeFileSync(path.join(packageRoot, "dist/manifest.js"), `export default ${JSON.stringify(manifest)};\n`);
        writeFileSync(path.join(packageRoot, "dist/worker.js"), "export default {};\n");
        return createPluginRecord({
          id: `plugin-${index}`,
          pluginKey,
          packageName: `@example/shutdown-plugin-${index}`,
          packagePath: packageRoot,
          status: "ready",
          lastError: null,
          installOrder: index,
          manifestJson: manifest,
        });
      });

      const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));
      mockRegistry.listByStatus.mockImplementation(async (status: string) =>
        status === "ready" ? plugins : [],
      );
      mockRegistry.getById.mockImplementation(async (id: string) => byId.get(id) ?? null);
      mockRegistry.listConfigs.mockResolvedValue([]);

      const startedPluginIds: string[] = [];
      const pendingRejects: Array<(err: Error) => void> = [];
      let resolveFirstBatchStarted!: () => void;
      const firstBatchStarted = new Promise<void>((resolve) => {
        resolveFirstBatchStarted = resolve;
      });

      const runtime = createRuntimeServices();
      runtime.workerManager = {
        startWorker: vi.fn((pluginId: string) => {
          startedPluginIds.push(pluginId);
          if (startedPluginIds.length === 2) {
            resolveFirstBatchStarted();
          }
          return new Promise<never>((_resolve, reject) => {
            pendingRejects.push(reject);
          });
        }),
        stopWorker: vi.fn(async () => undefined),
        stopAll: vi.fn(async () => {
          while (pendingRejects.length > 0) {
            pendingRejects.shift()!(new Error("worker stopped during shutdown"));
          }
        }),
        isRunning: vi.fn(() => false),
      } as unknown as PluginRuntimeServices["workerManager"];
      runtime.jobStore = {
        syncJobDeclarations: vi.fn(async () => undefined),
      } as unknown as PluginRuntimeServices["jobStore"];
      runtime.jobScheduler = {
        registerPlugin: vi.fn(async () => undefined),
        unregisterPlugin: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
      } as unknown as PluginRuntimeServices["jobScheduler"];
      runtime.eventBus = {
        forPlugin: vi.fn(() => ({})),
        subscriptionCount: vi.fn(() => 0),
        clearPlugin: vi.fn(),
      } as unknown as PluginRuntimeServices["eventBus"];
      runtime.toolDispatcher = {
        registerPluginTools: vi.fn(),
        unregisterPluginTools: vi.fn(),
      } as unknown as PluginRuntimeServices["toolDispatcher"];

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
      await firstBatchStarted;
      await loader.shutdownAll();
      const result = await loadAllPromise;

      expect([...startedPluginIds].sort()).toEqual(["plugin-0", "plugin-1"]);
      expect(result.succeeded).toBe(0);
      expect(runtime.lifecycleManager.markError).not.toHaveBeenCalled();
      expect(runtime.jobScheduler.registerPlugin).not.toHaveBeenCalled();
      expect(runtime.toolDispatcher.registerPluginTools).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips a queued plugin if an operator disables it before its activation slot opens", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "plugin-disable-queued-")));
    try {
      const plugins = Array.from({ length: 4 }, (_, index) => {
        const packageRoot = path.join(root, `plugin-${index}`);
        mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
        const pluginKey = `example.disable-plugin-${index}`;
        const manifest = {
          id: pluginKey,
          apiVersion: 1,
          version: "1.0.0",
          displayName: `Disable Plugin ${index}`,
          description: "Fixture",
          author: "Test",
          categories: ["automation"],
          capabilities: ["issues.read", "agent.tools.register"],
          entrypoints: { worker: "dist/worker.js" },
          tools: [{ name: `tool-${index}`, displayName: `Tool ${index}`, description: "Test", parametersSchema: {} }],
        };
        writeFileSync(
          path.join(packageRoot, "package.json"),
          JSON.stringify({
            name: `@example/disable-plugin-${index}`,
            version: "1.0.0",
            type: "module",
            paperclipPlugin: { manifest: "dist/manifest.js", worker: "dist/worker.js" },
          }),
        );
        writeFileSync(path.join(packageRoot, "dist/manifest.js"), `export default ${JSON.stringify(manifest)};\n`);
        writeFileSync(path.join(packageRoot, "dist/worker.js"), "export default {};\n");
        return createPluginRecord({
          id: `plugin-${index}`,
          pluginKey,
          packageName: `@example/disable-plugin-${index}`,
          packagePath: packageRoot,
          status: "ready",
          lastError: null,
          installOrder: index,
          manifestJson: manifest,
        });
      });

      const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));
      mockRegistry.listByStatus.mockImplementation(async (status: string) =>
        status === "ready" ? plugins : [],
      );
      mockRegistry.getById.mockImplementation(async (id: string) => byId.get(id) ?? null);
      mockRegistry.listConfigs.mockResolvedValue([]);

      const startedPluginIds: string[] = [];
      const runtime = createRuntimeServices();
      runtime.workerManager = {
        startWorker: vi.fn(async (pluginId: string) => {
          startedPluginIds.push(pluginId);
          if (pluginId === "plugin-0") {
            // Operator disables queued plugin-3 while the first batch is initializing.
            byId.set("plugin-3", { ...byId.get("plugin-3")!, status: "disabled" });
          }
          await new Promise((resolve) => setTimeout(resolve, 15));
          return {} as never;
        }),
        stopWorker: vi.fn(async () => undefined),
        isRunning: vi.fn(() => false),
      } as unknown as PluginRuntimeServices["workerManager"];
      runtime.jobStore = {
        syncJobDeclarations: vi.fn(async () => undefined),
      } as unknown as PluginRuntimeServices["jobStore"];
      runtime.jobScheduler = {
        registerPlugin: vi.fn(async () => undefined),
        unregisterPlugin: vi.fn(async () => undefined),
      } as unknown as PluginRuntimeServices["jobScheduler"];
      runtime.eventBus = {
        forPlugin: vi.fn(() => ({})),
        subscriptionCount: vi.fn(() => 0),
        clearPlugin: vi.fn(),
      } as unknown as PluginRuntimeServices["eventBus"];
      runtime.toolDispatcher = {
        registerPluginTools: vi.fn(),
        unregisterPluginTools: vi.fn(),
      } as unknown as PluginRuntimeServices["toolDispatcher"];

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

      const result = await loader.loadAll();

      expect([...startedPluginIds].sort()).toEqual(["plugin-0", "plugin-1", "plugin-2"]);
      expect(result.succeeded).toBe(3);
      expect(result.failed).toBe(1);
      expect(result.results[3]?.success).toBe(false);
      expect(result.results[3]?.error).toContain("disabled");
      expect(runtime.lifecycleManager.markError).not.toHaveBeenCalled();
      expect(runtime.toolDispatcher.registerPluginTools).toHaveBeenCalledTimes(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("tears down a freshly-started worker without registering jobs or tools if disabled during startWorker", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "plugin-disable-in-flight-")));
    try {
      const packageRoot = path.join(root, "plugin-0");
      mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
      const pluginKey = "example.disable-in-flight";
      const manifest = {
        id: pluginKey,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Disable In Flight",
        description: "Fixture",
        author: "Test",
        categories: ["automation"],
        capabilities: ["issues.read", "jobs.schedule", "agent.tools.register"],
        entrypoints: { worker: "dist/worker.js" },
        jobs: [{ jobKey: "sync", displayName: "Sync", schedule: "0 * * * *" }],
        tools: [{ name: "tool-0", displayName: "Tool 0", description: "Test", parametersSchema: {} }],
      };
      writeFileSync(
        path.join(packageRoot, "package.json"),
        JSON.stringify({
          name: "@example/disable-in-flight",
          version: "1.0.0",
          type: "module",
          paperclipPlugin: { manifest: "dist/manifest.js", worker: "dist/worker.js" },
        }),
      );
      writeFileSync(path.join(packageRoot, "dist/manifest.js"), `export default ${JSON.stringify(manifest)};\n`);
      writeFileSync(path.join(packageRoot, "dist/worker.js"), "export default {};\n");

      const plugin = createPluginRecord({
        id: "plugin-in-flight",
        pluginKey,
        packageName: "@example/disable-in-flight",
        packagePath: packageRoot,
        status: "ready",
        lastError: null,
        installOrder: 0,
        manifestJson: manifest,
      });

      let currentRecord = plugin;
      mockRegistry.listByStatus.mockImplementation(async (status: string) =>
        status === "ready" ? [plugin] : [],
      );
      mockRegistry.getById.mockImplementation(async () => currentRecord);
      mockRegistry.listConfigs.mockResolvedValue([]);

      let running = false;
      const runtime = createRuntimeServices();
      runtime.workerManager = {
        startWorker: vi.fn(async () => {
          running = true;
          // Operator disables the plugin while its worker is initializing.
          currentRecord = { ...plugin, status: "disabled" };
          return {} as never;
        }),
        stopWorker: vi.fn(async () => {
          running = false;
        }),
        isRunning: vi.fn(() => running),
      } as unknown as PluginRuntimeServices["workerManager"];
      runtime.jobStore = {
        syncJobDeclarations: vi.fn(async () => undefined),
      } as unknown as PluginRuntimeServices["jobStore"];
      runtime.jobScheduler = {
        registerPlugin: vi.fn(async () => undefined),
        unregisterPlugin: vi.fn(async () => undefined),
      } as unknown as PluginRuntimeServices["jobScheduler"];
      runtime.eventBus = {
        forPlugin: vi.fn(() => ({})),
        subscriptionCount: vi.fn(() => 0),
        clearPlugin: vi.fn(),
      } as unknown as PluginRuntimeServices["eventBus"];
      runtime.toolDispatcher = {
        registerPluginTools: vi.fn(),
        unregisterPluginTools: vi.fn(),
      } as unknown as PluginRuntimeServices["toolDispatcher"];

      const loader = pluginLoader(
        {} as Db,
        {
          localPluginDir: root,
          enableLocalFilesystem: false,
          enableNpmDiscovery: false,
        },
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
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("aborts job and tool registration when shutdownAll starts during post-start setup", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "plugin-shutdown-post-start-")));
    try {
      const packageRoot = path.join(root, "plugin-0");
      mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
      const pluginKey = "example.shutdown-post-start";
      const manifest = {
        id: pluginKey,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Shutdown Post Start",
        description: "Fixture",
        author: "Test",
        categories: ["automation"],
        capabilities: ["issues.read", "jobs.schedule", "agent.tools.register"],
        entrypoints: { worker: "dist/worker.js" },
        jobs: [{ jobKey: "sync", displayName: "Sync", schedule: "0 * * * *" }],
        tools: [{ name: "tool-0", displayName: "Tool 0", description: "Test", parametersSchema: {} }],
      };
      writeFileSync(
        path.join(packageRoot, "package.json"),
        JSON.stringify({
          name: "@example/shutdown-post-start",
          version: "1.0.0",
          type: "module",
          paperclipPlugin: { manifest: "dist/manifest.js", worker: "dist/worker.js" },
        }),
      );
      writeFileSync(path.join(packageRoot, "dist/manifest.js"), `export default ${JSON.stringify(manifest)};\n`);
      writeFileSync(path.join(packageRoot, "dist/worker.js"), "export default {};\n");

      const plugin = createPluginRecord({
        id: "plugin-post-start",
        pluginKey,
        packageName: "@example/shutdown-post-start",
        packagePath: packageRoot,
        status: "ready",
        lastError: null,
        installOrder: 0,
        manifestJson: manifest,
      });

      mockRegistry.listByStatus.mockImplementation(async (status: string) =>
        status === "ready" ? [plugin] : [],
      );
      mockRegistry.getById.mockResolvedValue(plugin);
      mockRegistry.listConfigs.mockResolvedValue([]);

      let running = false;
      let resolveSyncEntered!: () => void;
      const syncEntered = new Promise<void>((resolve) => {
        resolveSyncEntered = resolve;
      });
      let releaseSync!: () => void;
      const syncGate = new Promise<void>((resolve) => {
        releaseSync = resolve;
      });

      const runtime = createRuntimeServices();
      runtime.workerManager = {
        startWorker: vi.fn(async () => {
          running = true;
          return {} as never;
        }),
        stopWorker: vi.fn(async () => {
          running = false;
        }),
        stopAll: vi.fn(async () => {
          running = false;
          releaseSync();
        }),
        isRunning: vi.fn(() => running),
      } as unknown as PluginRuntimeServices["workerManager"];
      runtime.jobStore = {
        syncJobDeclarations: vi.fn(async () => {
          resolveSyncEntered();
          await syncGate;
        }),
      } as unknown as PluginRuntimeServices["jobStore"];
      runtime.jobScheduler = {
        registerPlugin: vi.fn(async () => undefined),
        unregisterPlugin: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
      } as unknown as PluginRuntimeServices["jobScheduler"];
      runtime.eventBus = {
        forPlugin: vi.fn(() => ({})),
        subscriptionCount: vi.fn(() => 0),
        clearPlugin: vi.fn(),
      } as unknown as PluginRuntimeServices["eventBus"];
      runtime.toolDispatcher = {
        registerPluginTools: vi.fn(),
        unregisterPluginTools: vi.fn(),
      } as unknown as PluginRuntimeServices["toolDispatcher"];

      const loader = pluginLoader(
        {} as Db,
        {
          localPluginDir: root,
          enableLocalFilesystem: false,
          enableNpmDiscovery: false,
        },
        runtime,
      );

      const loadAllPromise = loader.loadAll();
      await syncEntered;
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
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not stop a lazily recovered provider when a queued timeout retry fires behind it", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "plugin-lazy-retry-race-")));
    try {
      const makePlugin = (index: number) => {
        const packageRoot = path.join(root, `plugin-${index}`);
        mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
        const pluginKey = `example.race-plugin-${index}`;
        const manifest = {
          id: pluginKey,
          apiVersion: 1,
          version: "1.0.0",
          displayName: `Race Plugin ${index}`,
          description: "Fixture",
          author: "Test",
          categories: ["automation"],
          capabilities: ["issues.read"],
          entrypoints: { worker: "dist/worker.js" },
        };
        writeFileSync(
          path.join(packageRoot, "package.json"),
          JSON.stringify({
            name: `@example/race-plugin-${index}`,
            version: "1.0.0",
            type: "module",
            paperclipPlugin: { manifest: "dist/manifest.js", worker: "dist/worker.js" },
          }),
        );
        writeFileSync(path.join(packageRoot, "dist/manifest.js"), `export default ${JSON.stringify(manifest)};\n`);
        writeFileSync(path.join(packageRoot, "dist/worker.js"), "export default {};\n");
        return createPluginRecord({
          id: `plugin-${index}`,
          pluginKey,
          packageName: `@example/race-plugin-${index}`,
          packagePath: packageRoot,
          status: "ready",
          lastError: null,
          installOrder: index,
          manifestJson: manifest,
        });
      };

      const providerPlugin = makePlugin(0);
      const blockerPlugin = makePlugin(1);
      const byId = new Map([
        [providerPlugin.id, providerPlugin],
        [blockerPlugin.id, blockerPlugin],
      ]);

      mockRegistry.listByStatus.mockImplementation(async (status: string) =>
        status === "ready" ? [providerPlugin, blockerPlugin] : [],
      );
      mockRegistry.getById.mockImplementation(async (id: string) => byId.get(id) ?? null);
      mockRegistry.listConfigs.mockResolvedValue([]);
      mockRegistry.updateStatusIf.mockImplementation(async (id: string, _where: unknown, patch: { lastError?: string | null }) => {
        const current = byId.get(id);
        if (!current) return null;
        const next = { ...current, lastError: patch.lastError ?? null };
        byId.set(id, next);
        return next;
      });

      const running = new Set<string>();
      const startAttempts = new Map<string, number>();
      let releaseBlocker!: () => void;
      const blockerGate = new Promise<void>((resolve) => {
        releaseBlocker = resolve;
      });
      let resolveBlockerStarted!: () => void;
      const blockerStarted = new Promise<void>((resolve) => {
        resolveBlockerStarted = resolve;
      });

      const runtime = createRuntimeServices();
      runtime.workerManager = {
        startWorker: vi.fn(async (pluginId: string) => {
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
            resolveBlockerStarted();
            await blockerGate;
          }
          running.add(pluginId);
          return {} as never;
        }),
        getWorker: vi.fn(() => undefined),
        stopWorker: vi.fn(async (pluginId: string) => {
          running.delete(pluginId);
        }),
        stopAll: vi.fn(async () => {
          running.clear();
        }),
        isRunning: vi.fn((pluginId: string) => running.has(pluginId)),
      } as unknown as PluginRuntimeServices["workerManager"];
      runtime.jobStore = {
        syncJobDeclarations: vi.fn(async () => undefined),
      } as unknown as PluginRuntimeServices["jobStore"];
      runtime.jobScheduler = {
        registerPlugin: vi.fn(async () => undefined),
        unregisterPlugin: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
      } as unknown as PluginRuntimeServices["jobScheduler"];
      runtime.eventBus = {
        forPlugin: vi.fn(() => ({})),
        subscriptionCount: vi.fn(() => 0),
        clearPlugin: vi.fn(),
      } as unknown as PluginRuntimeServices["eventBus"];
      runtime.toolDispatcher = {
        registerPluginTools: vi.fn(),
        unregisterPluginTools: vi.fn(),
      } as unknown as PluginRuntimeServices["toolDispatcher"];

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

      // Boot: plugin-0 times out and schedules a retry; plugin-1 then holds the single slot.
      const loadAllPromise = loader.loadAll();
      await blockerStarted;

      // Capabilities page queues a lazy activation while the slot is occupied.
      const lazyRecoveryPromise = loader.loadSingle(providerPlugin.id, { markErrorOnFailure: false });
      // Allow the 15ms timeout retry timer to fire while the slot is still held by plugin-1.
      await new Promise((resolve) => setTimeout(resolve, 35));

      // Release the slot so queued activations drain.
      releaseBlocker();
      const [loadAllResult, lazyResult] = await Promise.all([loadAllPromise, lazyRecoveryPromise]);
      // Give any trailing recovery microtasks a tick to settle before shutdown.
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(loadAllResult.total).toBe(2);
      expect(lazyResult.success).toBe(true);
      expect(running.has(providerPlugin.id)).toBe(true);
      expect(startAttempts.get(providerPlugin.id)).toBe(2);
      expect(runtime.lifecycleManager.markError).not.toHaveBeenCalled();

      await loader.shutdownAll();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("tears down worker and registrations if disabled during final timeout lastError cleanup", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "plugin-disable-final-cleanup-")));
    try {
      const packageRoot = path.join(root, "plugin-0");
      mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
      const pluginKey = "example.disable-final-cleanup";
      const manifest = {
        id: pluginKey,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Disable Final Cleanup",
        description: "Fixture",
        author: "Test",
        categories: ["automation"],
        capabilities: ["issues.read", "jobs.schedule", "agent.tools.register"],
        entrypoints: { worker: "dist/worker.js" },
        jobs: [{ jobKey: "sync", displayName: "Sync", schedule: "0 * * * *" }],
        tools: [{ name: "tool-0", displayName: "Tool 0", description: "Test", parametersSchema: {} }],
      };
      writeFileSync(
        path.join(packageRoot, "package.json"),
        JSON.stringify({
          name: "@example/disable-final-cleanup",
          version: "1.0.0",
          type: "module",
          paperclipPlugin: { manifest: "dist/manifest.js", worker: "dist/worker.js" },
        }),
      );
      writeFileSync(path.join(packageRoot, "dist/manifest.js"), `export default ${JSON.stringify(manifest)};\n`);
      writeFileSync(path.join(packageRoot, "dist/worker.js"), "export default {};\n");

      const plugin = createPluginRecord({
        id: "plugin-final-cleanup",
        pluginKey,
        packageName: "@example/disable-final-cleanup",
        packagePath: packageRoot,
        status: "ready",
        lastError: "Activation timed out; retrying in 5s (retry 1 of 4): RPC initialize timed out",
        installOrder: 0,
        manifestJson: manifest,
      });

      let currentRecord = plugin;
      mockRegistry.getById.mockImplementation(async () => currentRecord);
      mockRegistry.listConfigs.mockResolvedValue([]);
      mockRegistry.updateStatusIf.mockImplementation(async () => {
        // Operator disables the plugin while the final lastError cleanup await is in flight.
        currentRecord = { ...plugin, status: "disabled", lastError: null };
        return null;
      });

      let running = false;
      const runtime = createRuntimeServices();
      runtime.workerManager = {
        startWorker: vi.fn(async () => {
          running = true;
          return {} as never;
        }),
        stopWorker: vi.fn(async () => {
          running = false;
        }),
        isRunning: vi.fn(() => running),
      } as unknown as PluginRuntimeServices["workerManager"];
      runtime.jobStore = {
        syncJobDeclarations: vi.fn(async () => undefined),
      } as unknown as PluginRuntimeServices["jobStore"];
      runtime.jobScheduler = {
        registerPlugin: vi.fn(async () => undefined),
        unregisterPlugin: vi.fn(async () => undefined),
      } as unknown as PluginRuntimeServices["jobScheduler"];
      runtime.eventBus = {
        forPlugin: vi.fn(() => ({})),
        subscriptionCount: vi.fn(() => 0),
        clearPlugin: vi.fn(),
      } as unknown as PluginRuntimeServices["eventBus"];
      runtime.toolDispatcher = {
        registerPluginTools: vi.fn(),
        unregisterPluginTools: vi.fn(),
      } as unknown as PluginRuntimeServices["toolDispatcher"];

      const loader = pluginLoader(
        {} as Db,
        {
          localPluginDir: root,
          enableLocalFilesystem: false,
          enableNpmDiscovery: false,
        },
        runtime,
      );

      const result = await loader.loadSingle(plugin.id);

      expect(result.success).toBe(false);
      expect(result.error).toContain("disabled");
      expect(result.registered.worker).toBe(false);
      expect(result.registered.jobs).toBe(0);
      expect(result.registered.tools).toBe(0);
      expect(running).toBe(false);
      expect(runtime.workerManager.stopWorker).toHaveBeenCalledExactlyOnceWith(plugin.id);
      expect(runtime.jobScheduler.unregisterPlugin).toHaveBeenCalledExactlyOnceWith(plugin.id);
      expect(runtime.toolDispatcher.unregisterPluginTools).toHaveBeenCalledExactlyOnceWith(pluginKey);
      expect(runtime.lifecycleManager.markError).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

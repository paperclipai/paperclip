import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

type Row = { id: string; pluginKey: string; status: string; lastError: string | null } & Record<string, unknown>;

const registryMock = vi.hoisted(() => {
  const rows = new Map<string, Record<string, unknown>>();
  const write = (id: string, patch: { status: string; lastError?: string | null }) => {
    const row = rows.get(id);
    if (!row) return null;
    rows.set(id, { ...row, status: patch.status, lastError: patch.lastError ?? null });
    return rows.get(id);
  };
  return {
    rows,
    getById: async (id: string) => rows.get(id) ?? null,
    listByStatus: async (status: string) => [...rows.values()].filter((row) => row.status === status),
    listConfigs: async () => [],
    updateStatus: async (id: string, patch: { status: string }) => write(id, patch),
    updateStatusIf: async (id: string, expected: { status: string }, patch: { status: string }) =>
      rows.get(id)?.status === expected.status ? write(id, patch) : null,
  };
});

vi.mock("../services/plugin-registry.js", () => ({ pluginRegistryService: () => registryMock }));

import { createManagedBundledPluginWorkerRecovery } from "../app.js";
import { pluginLifecycleManager } from "../services/plugin-lifecycle.js";
import {
  PLUGIN_ACTIVATION_TIMEOUT_ERROR_PREFIX,
  pluginLoader,
  type PluginRuntimeServices,
} from "../services/plugin-loader.js";
import { runWithPluginReloadLock } from "../services/plugin-reload-lock.js";
import { createPluginWorkerManager, type PluginWorkerManager } from "../services/plugin-worker-manager.js";

const WORKER_SOURCE = `
const fs = require("node:fs");
const path = require("node:path");
const root = path.join(__dirname, "..");
fs.appendFileSync(path.join(root, "pids"), process.pid + "\\n");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") {
    const poll = setInterval(() => {
      if (!fs.existsSync(path.join(root, "released"))) return;
      clearInterval(poll);
      send({ id, result: { ok: true, supportedMethods: [] } });
    }, 10);
  } else if (method === "shutdown") {
    send({ id, result: {} });
    setImmediate(() => process.exit(0));
  }
});
`;

describe("plugin activations outside the lifecycle manager and the per-plugin reload lock", () => {
  let root: string;
  let workerManager: PluginWorkerManager;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "plugin-loader-reload-lock-")));
    workerManager = createPluginWorkerManager();
    registryMock.rows.clear();
  });

  afterEach(async () => {
    await workerManager.stopAll();
    rmSync(root, { recursive: true, force: true });
  });

  function addPlugin(id: string, options: { status?: string; lastError?: string; released?: boolean } = {}): Row {
    const packagePath = path.join(root, id);
    const manifestJson = {
      id: `example.${id}`, apiVersion: 1, version: "1.0.0", displayName: "Fixture", description: "Fixture",
      author: "Test", categories: ["automation"], capabilities: ["companies.read"], entrypoints: { worker: "dist/worker.cjs" },
    };
    mkdirSync(path.join(packagePath, "dist"), { recursive: true });
    writeFileSync(path.join(packagePath, "package.json"), JSON.stringify({
      name: `@example/${id}`, version: "1.0.0", type: "module",
      paperclipPlugin: { manifest: "dist/manifest.js", worker: "dist/worker.cjs" },
    }));
    writeFileSync(path.join(packagePath, "dist/manifest.js"), `export default ${JSON.stringify(manifestJson)};`);
    writeFileSync(path.join(packagePath, "dist/worker.cjs"), WORKER_SOURCE);
    if (options.released) release(id);
    const row = {
      id, pluginKey: manifestJson.id, packageName: `@example/${id}`, packagePath, version: "1.0.0", apiVersion: 1,
      categories: manifestJson.categories, status: options.status ?? "ready", lastError: options.lastError ?? null, manifestJson,
    };
    registryMock.rows.set(id, row);
    return row;
  }

  function release(id: string) {
    writeFileSync(path.join(root, id, "released"), "");
  }

  function livePids(id: string) {
    return readFileSync(path.join(root, id, "pids"), "utf8").trim().split("\n").map(Number).filter((pid) => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    });
  }

  function createRuntime() {
    const bootLifecycle = pluginLifecycleManager({} as Db, { workerManager });
    const markError = vi.spyOn(bootLifecycle, "markError");
    const loader = pluginLoader({} as Db, {
      localPluginDir: root, enableLocalFilesystem: false, enableNpmDiscovery: false,
    }, {
      workerManager,
      lifecycleManager: bootLifecycle,
      jobStore: { syncJobDeclarations: vi.fn() },
      jobScheduler: { registerPlugin: vi.fn(), unregisterPlugin: vi.fn(), stop: vi.fn() },
      toolDispatcher: { registerPluginTools: vi.fn(), unregisterPluginTools: vi.fn() },
      eventBus: { forPlugin: vi.fn(), subscriptionCount: vi.fn(() => 0), clearPlugin: vi.fn() },
      buildHostHandlers: vi.fn(() => ({})),
      instanceInfo: { instanceId: "fixture", hostVersion: "1.0.0" },
    } as unknown as PluginRuntimeServices);
    return { loader, markError, lifecycle: pluginLifecycleManager({} as Db, { loader, workerManager }) };
  }

  async function starting(id: string) {
    await vi.waitFor(() => expect(readFileSync(path.join(root, id, "pids"), "utf8")).not.toBe(""), { timeout: 10_000 });
    expect(workerManager.getWorker(id)?.status).toBe("starting");
  }

  function holdLock(id: string) {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const run: Array<() => Promise<unknown>> = [];
    const held = runWithPluginReloadLock(workerManager, id, async () => {
      await gate;
      for (const step of run) await step();
    });
    return { finish: async (...steps: Array<() => Promise<unknown>>) => { run.push(...steps); open(); await held; } };
  }

  const pause = () => new Promise((resolve) => setTimeout(resolve, 100));

  it("ends disabled with no worker when a disable arrives while boot initializes the worker", async () => {
    addPlugin("slow");
    const { loader, lifecycle } = createRuntime();
    const boot = loader.loadAll();
    await starting("slow");

    const disable = lifecycle.disable("slow", "operator");
    await pause();
    expect(workerManager.getWorker("slow")?.status).toBe("starting");
    release("slow");

    expect(await boot).toMatchObject({ succeeded: 1, failed: 0 });
    await expect(disable).resolves.toMatchObject({ status: "disabled" });
    expect(registryMock.rows.get("slow")).toMatchObject({ status: "disabled", lastError: "operator" });
    expect(workerManager.getWorker("slow")).toBeUndefined();
    expect(livePids("slow")).toEqual([]);
  }, 30_000);

  it("ends ready with one worker when a restart arrives while boot initializes the worker", async () => {
    addPlugin("slow");
    const { loader, lifecycle } = createRuntime();
    const boot = loader.loadAll();
    await starting("slow");
    const bootHandle = workerManager.getWorker("slow");

    const restart = lifecycle.restartWorker("slow");
    await pause();
    release("slow");

    expect(await boot).toMatchObject({ succeeded: 1, failed: 0 });
    await restart;
    expect(registryMock.rows.get("slow")).toMatchObject({ status: "ready", lastError: null });
    expect(workerManager.isRunning("slow")).toBe(true);
    expect(workerManager.getWorker("slow")).not.toBe(bootHandle);
    expect(livePids("slow")).toEqual([workerManager.getWorker("slow")!.diagnostics().pid]);
  }, 30_000);

  it("starts other plugins at boot while one plugin is held", async () => {
    addPlugin("held", { released: true });
    addPlugin("free", { released: true });
    const { loader } = createRuntime();
    const lock = holdLock("held");
    const boot = loader.loadAll();
    await vi.waitFor(() => expect(workerManager.isRunning("free")).toBe(true), { timeout: 10_000 });
    expect(workerManager.getWorker("held")).toBeUndefined();

    await lock.finish();
    expect(await boot).toMatchObject({ succeeded: 2 });
  }, 30_000);

  it("does not activate a plugin that was disabled while boot waited for the lock", async () => {
    addPlugin("held", { released: true });
    const { loader, lifecycle } = createRuntime();
    const lock = holdLock("held");
    const boot = loader.loadAll();
    await pause();

    await lock.finish(() => lifecycle.disable("held"));

    expect(await boot).toMatchObject({
      succeeded: 0, results: [{ success: false, error: "Plugin is 'disabled', not 'ready'" }],
    });
    expect(workerManager.getWorker("held")).toBeUndefined();
    expect(registryMock.rows.get("held")?.status).toBe("disabled");
  }, 30_000);

  it("keeps a worker that another activation started while boot waited for the lock", async () => {
    addPlugin("held", { released: true });
    const { loader } = createRuntime();
    const lock = holdLock("held");
    const boot = loader.loadAll();
    await pause();

    await lock.finish(() => loader.loadSingle("held"));

    expect(await boot).toMatchObject({ succeeded: 1, results: [{ success: true }] });
    expect(workerManager.isRunning("held")).toBe(true);
    expect(registryMock.rows.get("held")?.status).toBe("ready");
    expect(livePids("held")).toHaveLength(1);
  }, 30_000);

  it("does not mark a plugin errored when its worker is stopped while it starts", async () => {
    addPlugin("slow");
    const { loader, markError } = createRuntime();
    const boot = loader.loadAll();
    await starting("slow");

    await workerManager.stopAll();

    expect(await boot).toMatchObject({ succeeded: 0, failed: 1 });
    expect(markError).not.toHaveBeenCalled();
    expect(registryMock.rows.get("slow")).toMatchObject({ status: "ready", lastError: null });
  }, 30_000);

  describe("shutdown", () => {
    const timedOut = { status: "error", lastError: `${PLUGIN_ACTIVATION_TIMEOUT_ERROR_PREFIX} after 4 retries` };

    it("does not wait for a recovery that is queued behind another reload, and never runs it", async () => {
      const plugin = addPlugin("held", { ...timedOut, released: true });
      const { loader } = createRuntime();
      const lock = holdLock("held");
      expect(loader.requestActivationTimeoutRecovery(plugin)).toBe(true);

      let deadline: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        loader.stopActivationTimeoutRecovery().then(() => "stopped"),
        new Promise((resolve) => { deadline = setTimeout(() => resolve("still waiting"), 1_000); }),
      ]);
      clearTimeout(deadline);
      expect(outcome).toBe("stopped");

      await lock.finish();
      await pause();
      expect(registryMock.rows.get("held")).toMatchObject(timedOut);
      expect(workerManager.getWorker("held")).toBeUndefined();
    }, 30_000);

    it("still waits for a recovery that holds the lock", async () => {
      const plugin = addPlugin("slow", timedOut);
      const { loader } = createRuntime();
      expect(loader.requestActivationTimeoutRecovery(plugin)).toBe(true);
      await starting("slow");

      let stopped = false;
      const stopping = loader.stopActivationTimeoutRecovery().then(() => { stopped = true; });
      await pause();
      expect(stopped).toBe(false);
      release("slow");
      await stopping;
      expect(workerManager.getWorker("slow")).toBeUndefined();
    }, 30_000);

    it("does not activate a plugin whose boot activation is still queued", async () => {
      addPlugin("held", { released: true });
      const { loader } = createRuntime();
      const lock = holdLock("held");
      const boot = loader.loadAll();
      await pause();

      await loader.stopActivationTimeoutRecovery();
      await lock.finish();

      expect(await boot).toMatchObject({ succeeded: 0, failed: 1 });
      expect(workerManager.getWorker("held")).toBeUndefined();
      expect(registryMock.rows.get("held")?.status).toBe("ready");
    }, 30_000);
  });

  it("does not start a lazy recovery worker for a plugin that is being disabled", async () => {
    const plugin = addPlugin("held", { released: true });
    const { loader, lifecycle } = createRuntime();
    const recover = createManagedBundledPluginWorkerRecovery({
      managedBundledPluginKeys: [plugin.pluginKey], workerManager, getLoader: () => loader,
    });
    const lock = holdLock("held");
    const recovery = recover(plugin).catch((error: Error) => error.message);
    await pause();
    expect(workerManager.getWorker("held")).toBeUndefined();

    await lock.finish(() => lifecycle.disable("held"));

    expect(await recovery).toContain("Cannot load plugin in status 'disabled'");
    expect(workerManager.getWorker("held")).toBeUndefined();
    expect(registryMock.rows.get("held")?.status).toBe("disabled");
  }, 30_000);
});

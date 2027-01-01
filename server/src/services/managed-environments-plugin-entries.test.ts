import { describe, expect, it, vi } from "vitest";
import { unprocessable } from "../errors.js";
import { applyManagedEnvironments, createManagedEnvironmentRecovery } from "./managed-environments.js";
import { idleWorkSnapshot } from "./task-admission.js";
import {
  PLUGIN_KEY,
  environmentsSeam,
  noDb,
  parsedConfig,
  pluginEnvironmentRow,
  readyDriverResolver,
  reconciliationResult,
  recoveryHandle,
  tick,
  type RecoveryHandle,
} from "./__tests__/managed-environments.test-support.js";

describe("applyManagedEnvironments plugin entries", () => {
  const pluginEntry = (overrides: Record<string, unknown> = {}) => ({
    name: "Remote Host",
    description: "Runs the agent on a remote host",
    driver: "plugin",
    pluginKey: PLUGIN_KEY,
    driverKey: "tasks",
    driverConfig: {},
    ...overrides,
  });
  const configWith = (environments: unknown[], features: Record<string, unknown> = {}) => parsedConfig({
    plugins: { autoInstall: ["daytona", "remote-host"] },
    features,
    environments,
  });
  const readyPlugin = (status = "ready", declaresDriver = true) => vi.fn(async () => ({
    plugin: { id: "remote-host-plugin", pluginKey: PLUGIN_KEY, status },
    declaresDriver,
  }));
  const workerManager = (running = true, handle?: RecoveryHandle) => ({
    isRunning: vi.fn(() => running),
    call: vi.fn(),
    getWorker: vi.fn(() => handle),
  });

  it("ensures a plugin entry with the plugin validator's worker manager", async () => {
    const environments = environmentsSeam();
    const result = await applyManagedEnvironments(noDb, configWith([pluginEntry()]), {
      env: {},
      workerManager: workerManager(),
      environments,
      resolveEnvironmentPlugin: readyPlugin(),
      autoInstalledPluginKeys: [PLUGIN_KEY],
    });

    expect(environments.ensureManagedPluginEnvironment).toHaveBeenCalledWith({
      name: "Remote Host",
      description: "Runs the agent on a remote host",
      pluginKey: PLUGIN_KEY,
      driverKey: "tasks",
      driverConfig: {},
      workerManager: { isRunning: expect.any(Function), call: expect.any(Function) },
    });
    expect(result).toMatchObject({ ensured: 1, added: 1, failed: 0 });
    expect(result?.pluginOutcomes).toEqual([{
      environmentId: "plugin-env",
      name: "Remote Host",
      pluginKey: PLUGIN_KEY,
      driverKey: "tasks",
      action: "added",
    }]);
    expect(environments.ensureManagedSandboxEnvironment).not.toHaveBeenCalled();
  });

  it("runs the sandbox entry first", async () => {
    const order: string[] = [];
    const environments = environmentsSeam({
      ensureManagedSandboxEnvironment: vi.fn(async () => {
        order.push("sandbox");
        return reconciliationResult() as never;
      }),
      ensureManagedPluginEnvironment: vi.fn(async () => {
        order.push("plugin");
        return { environment: pluginEnvironmentRow(), action: "added" as const };
      }),
    });
    await applyManagedEnvironments(noDb, configWith([{ name: "Daytona", provider: "daytona" }, pluginEntry()]), {
      env: {},
      workerManager: workerManager(),
      environments,
      resolveSandboxProviderDriver: readyDriverResolver(),
      resolveEnvironmentPlugin: readyPlugin(),
      autoInstalledPluginKeys: [PLUGIN_KEY],
    });
    expect(order).toEqual(["sandbox", "plugin"]);
  });

  it("refuses startup when no auto-installed catalog entry installs the entry's plugin", async () => {
    const environments = environmentsSeam();
    await expect(applyManagedEnvironments(noDb, configWith([pluginEntry()]), {
      env: {},
      workerManager: workerManager(),
      environments,
      resolveEnvironmentPlugin: readyPlugin(),
      autoInstalledPluginKeys: ["paperclip.daytona-sandbox-provider"],
    })).rejects.toThrow(/uses plugin "example.remote-host-plugin", which no "plugins.autoInstall" catalog entry installs/);
    expect(environments.ensureManagedPluginEnvironment).not.toHaveBeenCalled();
  });

  it("resolves the auto-installed manifest ids from the catalog when the caller passes none", async () => {
    // "remote-host" is not in this build's bundled catalog and the test root
    // has no distribution catalog, so the catalog lookup refuses.
    await expect(applyManagedEnvironments(noDb, configWith([pluginEntry()]), {
      env: { PAPERCLIP_BUNDLED_PLUGIN_ROOT: "/nonexistent-paperclip-catalog" },
      workerManager: workerManager(),
      environments: environmentsSeam(),
    })).rejects.toThrow(/auto-install key "remote-host" is not in the bundled catalog/);
  });

  it("does not claim the sandbox slot, so a forced execution mode can coexist with plugin-only entries", async () => {
    await expect(applyManagedEnvironments(noDb, configWith([pluginEntry()]), {
      env: { PAPERCLIP_EXECUTION_MODE: "kubernetes" },
      workerManager: workerManager(),
      environments: environmentsSeam(),
      resolveEnvironmentPlugin: readyPlugin(),
      autoInstalledPluginKeys: [PLUGIN_KEY],
    })).resolves.toMatchObject({ ensured: 1 });
  });

  it("archives the row of a plugin that is down and reactivates it on worker recovery", async () => {
    const { handle, fireReady } = recoveryHandle();
    const environments = environmentsSeam({
      archiveManagedPluginEnvironment: vi.fn().mockResolvedValue(pluginEnvironmentRow({ status: "archived" })),
    });
    const manager = workerManager(false, handle);
    const result = await applyManagedEnvironments(noDb, configWith([pluginEntry()]), {
      env: {},
      workerManager: manager,
      environments,
      resolveEnvironmentPlugin: readyPlugin(),
      autoInstalledPluginKeys: [PLUGIN_KEY],
    });

    expect(result).toMatchObject({ ensured: 0, failed: 1 });
    expect(environments.archiveManagedPluginEnvironment).toHaveBeenCalledWith({ pluginKey: PLUGIN_KEY, driverKey: "tasks" });
    expect(environments.ensureManagedPluginEnvironment).not.toHaveBeenCalled();

    manager.isRunning.mockReturnValue(true);
    fireReady();
    fireReady();
    await tick();

    expect(environments.ensureManagedPluginEnvironment).toHaveBeenCalledTimes(1);
    expect(handle.off).toHaveBeenCalledTimes(1);
  });

  it("keeps recovery armed after a worker failure and stops after one success", async () => {
    const { handle, fireReady } = recoveryHandle();
    const ensureManagedPluginEnvironment = vi.fn()
      .mockRejectedValueOnce(new Error("worker crashed during environmentValidateConfig"))
      .mockResolvedValue({ environment: pluginEnvironmentRow(), action: "updated" });
    const environments = environmentsSeam({ ensureManagedPluginEnvironment });
    const manager = workerManager(false, handle);
    await applyManagedEnvironments(noDb, configWith([pluginEntry()]), {
      env: {},
      workerManager: manager,
      environments,
      resolveEnvironmentPlugin: readyPlugin(),
      autoInstalledPluginKeys: [PLUGIN_KEY],
    });
    manager.isRunning.mockReturnValue(true);

    fireReady();
    await tick();
    expect(ensureManagedPluginEnvironment).toHaveBeenCalledTimes(1);
    expect(handle.off).not.toHaveBeenCalled();

    fireReady();
    await tick();
    expect(ensureManagedPluginEnvironment).toHaveBeenCalledTimes(2);
    expect(handle.off).toHaveBeenCalledTimes(1);

    fireReady();
    await tick();
    expect(ensureManagedPluginEnvironment).toHaveBeenCalledTimes(2);
  });

  it("queues one more attempt when the worker becomes ready during an attempt", async () => {
    const { handle, fireReady } = recoveryHandle();
    let failFirst!: (err: Error) => void;
    const ensureManagedPluginEnvironment = vi.fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { failFirst = reject; }))
      .mockResolvedValue({ environment: pluginEnvironmentRow(), action: "updated" });
    const manager = workerManager(false, handle);
    await applyManagedEnvironments(noDb, configWith([pluginEntry()]), {
      env: {},
      workerManager: manager,
      environments: environmentsSeam({ ensureManagedPluginEnvironment }),
      resolveEnvironmentPlugin: readyPlugin(),
      autoInstalledPluginKeys: [PLUGIN_KEY],
    });
    manager.isRunning.mockReturnValue(true);

    fireReady();
    fireReady();
    expect(ensureManagedPluginEnvironment).toHaveBeenCalledTimes(1);
    failFirst(new Error("worker crashed"));
    await tick();
    await tick();
    expect(ensureManagedPluginEnvironment).toHaveBeenCalledTimes(2);
    expect(handle.off).toHaveBeenCalledTimes(1);
  });

  it("stops recovery when the plugin permanently rejects the config", async () => {
    const { handle, fireReady } = recoveryHandle();
    const ensureManagedPluginEnvironment = vi.fn().mockRejectedValue(unprocessable("driverConfig.region is not supported"));
    const manager = workerManager(false, handle);
    await applyManagedEnvironments(noDb, configWith([pluginEntry()]), {
      env: {},
      workerManager: manager,
      environments: environmentsSeam({ ensureManagedPluginEnvironment }),
      resolveEnvironmentPlugin: readyPlugin(),
      autoInstalledPluginKeys: [PLUGIN_KEY],
    });
    manager.isRunning.mockReturnValue(true);

    fireReady();
    await tick();
    fireReady();
    await tick();
    expect(ensureManagedPluginEnvironment).toHaveBeenCalledTimes(1);
    expect(handle.off).toHaveBeenCalledTimes(1);
  });

  it("archives and arms recovery when the worker dies during the boot ensure", async () => {
    const { handle, fireReady } = recoveryHandle();
    const manager = workerManager(true, handle);
    const ensureManagedPluginEnvironment = vi.fn()
      .mockImplementationOnce(async () => {
        manager.isRunning.mockReturnValue(false);
        throw new Error("worker crashed during environmentValidateConfig");
      })
      .mockResolvedValue({ environment: pluginEnvironmentRow(), action: "updated" });
    const environments = environmentsSeam({ ensureManagedPluginEnvironment });
    const result = await applyManagedEnvironments(noDb, configWith([pluginEntry()]), {
      env: {},
      workerManager: manager,
      environments,
      resolveEnvironmentPlugin: readyPlugin(),
      autoInstalledPluginKeys: [PLUGIN_KEY],
    });
    await tick();

    expect(result).toMatchObject({ ensured: 0, failed: 1 });
    expect(environments.archiveManagedPluginEnvironment).toHaveBeenCalledWith({ pluginKey: PLUGIN_KEY, driverKey: "tasks" });
    expect(ensureManagedPluginEnvironment).toHaveBeenCalledTimes(1);

    manager.isRunning.mockReturnValue(true);
    fireReady();
    await tick();
    expect(ensureManagedPluginEnvironment).toHaveBeenCalledTimes(2);
    expect(handle.off).toHaveBeenCalledTimes(1);
  });

  it("keeps the row and retries when the ensure fails while the worker keeps running", async () => {
    const { handle, fireReady } = recoveryHandle();
    const ensureManagedPluginEnvironment = vi.fn()
      .mockRejectedValueOnce(new Error("environmentValidateConfig timed out"))
      .mockRejectedValueOnce(new Error("environmentValidateConfig timed out"))
      .mockResolvedValue({ environment: pluginEnvironmentRow(), action: "unchanged" });
    const environments = environmentsSeam({ ensureManagedPluginEnvironment });
    const result = await applyManagedEnvironments(noDb, configWith([pluginEntry()]), {
      env: {},
      workerManager: workerManager(true, handle),
      environments,
      resolveEnvironmentPlugin: readyPlugin(),
      autoInstalledPluginKeys: [PLUGIN_KEY],
    });
    await tick();

    expect(result).toMatchObject({ ensured: 0, failed: 1 });
    expect(environments.archiveManagedPluginEnvironment).not.toHaveBeenCalled();
    // The immediate retry also failed; the next `ready` succeeds.
    expect(ensureManagedPluginEnvironment).toHaveBeenCalledTimes(2);
    fireReady();
    await tick();
    expect(ensureManagedPluginEnvironment).toHaveBeenCalledTimes(3);
    expect(handle.off).toHaveBeenCalledTimes(1);
  });

  it("neither archives nor retries when the boot ensure gets a permanent config rejection", async () => {
    const { handle } = recoveryHandle();
    const environments = environmentsSeam({
      ensureManagedPluginEnvironment: vi.fn().mockRejectedValue(unprocessable("driverConfig.region is not supported")),
    });
    const manager = workerManager(true, handle);
    const result = await applyManagedEnvironments(noDb, configWith([pluginEntry()]), {
      env: {},
      workerManager: manager,
      environments,
      resolveEnvironmentPlugin: readyPlugin(),
      autoInstalledPluginKeys: [PLUGIN_KEY],
    });
    expect(result).toMatchObject({ ensured: 0, failed: 1 });
    expect(environments.archiveManagedPluginEnvironment).not.toHaveBeenCalled();
    expect(manager.getWorker).not.toHaveBeenCalled();
  });

  it("keeps waiting through a restart that replaces the worker handle", async () => {
    // Manager-wide `ready` subscription: the worker handle is never consulted,
    // so a replacement handle's `ready` still reaches the listener.
    const readyListeners = new Set<(pluginId: string) => void>();
    const manager = {
      isRunning: vi.fn(() => false),
      call: vi.fn(),
      getWorker: vi.fn(() => undefined),
      onWorkerReady: vi.fn((listener: (pluginId: string) => void) => {
        readyListeners.add(listener);
        return () => { readyListeners.delete(listener); };
      }),
    };
    const environments = environmentsSeam();
    await applyManagedEnvironments(noDb, configWith([pluginEntry()]), {
      env: {},
      workerManager: manager,
      environments,
      resolveEnvironmentPlugin: readyPlugin(),
      autoInstalledPluginKeys: [PLUGIN_KEY],
    });
    expect(manager.getWorker).not.toHaveBeenCalled();

    manager.isRunning.mockReturnValue(true);
    for (const listener of [...readyListeners]) listener("another-plugin");
    await tick();
    expect(environments.ensureManagedPluginEnvironment).not.toHaveBeenCalled();
    for (const listener of [...readyListeners]) listener("remote-host-plugin");
    await tick();
    expect(environments.ensureManagedPluginEnvironment).toHaveBeenCalledTimes(1);
    expect(readyListeners.size).toBe(0);
  });

  it("tracks recovery attempts as idle work and lets shutdown await and unsubscribe them", async () => {
    const { handle, fireReady } = recoveryHandle();
    let finishEnsure!: () => void;
    const ensureManagedPluginEnvironment = vi.fn(() => new Promise((resolve) => {
      finishEnsure = () => resolve({ environment: pluginEnvironmentRow(), action: "updated" });
    }));
    const recovery = createManagedEnvironmentRecovery();
    const manager = workerManager(false, handle);
    await applyManagedEnvironments(noDb, configWith([pluginEntry()]), {
      env: {},
      workerManager: manager,
      environments: environmentsSeam({ ensureManagedPluginEnvironment: ensureManagedPluginEnvironment as never }),
      resolveEnvironmentPlugin: readyPlugin(),
      autoInstalledPluginKeys: [PLUGIN_KEY],
      recovery,
    });
    const idleBefore = idleWorkSnapshot().active;
    manager.isRunning.mockReturnValue(true);
    fireReady();
    expect(idleWorkSnapshot().active).toBe(idleBefore + 1);

    let stopped = false;
    const stopping = recovery.stop().then(() => { stopped = true; });
    await tick();
    expect(stopped).toBe(false);
    expect(handle.off).toHaveBeenCalled();
    finishEnsure();
    await stopping;
    expect(stopped).toBe(true);
    expect(idleWorkSnapshot().active).toBe(idleBefore);

    fireReady();
    await tick();
    expect(ensureManagedPluginEnvironment).toHaveBeenCalledTimes(1);
  });

  it("treats a missing plugin, a plugin without the driver, or a worker manager without call as unavailable", async () => {
    for (const [resolveEnvironmentPlugin, manager] of [
      [vi.fn(async () => null), workerManager()],
      [readyPlugin("ready", false), workerManager()],
      [readyPlugin("error"), workerManager()],
      [readyPlugin(), { isRunning: vi.fn(() => true), getWorker: vi.fn(() => undefined) }],
    ] as const) {
      const environments = environmentsSeam();
      const result = await applyManagedEnvironments(noDb, configWith([pluginEntry()]), {
        env: {},
        workerManager: manager,
        environments,
          resolveEnvironmentPlugin,
        autoInstalledPluginKeys: [PLUGIN_KEY],
      });
      expect(result).toMatchObject({ ensured: 0, failed: 1 });
      expect(environments.archiveManagedPluginEnvironment).toHaveBeenCalledTimes(1);
      expect(environments.ensureManagedPluginEnvironment).not.toHaveBeenCalled();
      expect(manager.getWorker).not.toHaveBeenCalled();
    }
  });

  it("never archives a row whose entry was removed from the document", async () => {
    const environments = environmentsSeam();
    expect(await applyManagedEnvironments(noDb, configWith([]), {
      env: {},
      workerManager: workerManager(),
      environments,
    })).toBeNull();
    expect(environments.archiveManagedPluginEnvironment).not.toHaveBeenCalled();
  });

  it("never fills the instance default with a plugin entry that does not declare instanceDefault", async () => {
    // Without the flag, only the managed sandbox fills an unset default.
    const fillInstanceDefault = vi.fn(async () => ({ filled: false, previousDefaultEnvironmentId: "plugin-env" }));
    await applyManagedEnvironments(noDb, configWith(
      [{ name: "Daytona", provider: "daytona" }, pluginEntry()],
      { enableManagedSandboxOnly: true },
    ), {
      env: {},
      workerManager: workerManager(),
      fillInstanceDefault,
      environments: environmentsSeam(),
      resolveSandboxProviderDriver: readyDriverResolver(),
      resolveEnvironmentPlugin: readyPlugin(),
      autoInstalledPluginKeys: [PLUGIN_KEY],
    });
    expect(fillInstanceDefault).toHaveBeenCalledTimes(1);
    expect(fillInstanceDefault).toHaveBeenCalledWith("env-1");
  });

  describe("instanceDefault", () => {
    const sandboxAndComputer = () => configWith(
      [{ name: "Daytona", provider: "daytona" }, pluginEntry({ instanceDefault: true })],
      { enableManagedSandboxOnly: true },
    );

    it("fills an unset default with the plugin row first, then lets the sandbox fill", async () => {
      // The locked fill decides; here it reports a fill each time it is asked.
      const fillInstanceDefault = vi.fn(async (_environmentId: string) => ({ filled: true, previousDefaultEnvironmentId: null }));
      await applyManagedEnvironments(noDb, sandboxAndComputer(), {
        env: {},
        workerManager: workerManager(),
        fillInstanceDefault,
        environments: environmentsSeam(),
        resolveSandboxProviderDriver: readyDriverResolver(),
        resolveEnvironmentPlugin: readyPlugin(),
        autoInstalledPluginKeys: [PLUGIN_KEY],
      });
      // The plugin row goes first, even though the sandbox entry is ensured
      // first; on a new instance the plugin fill wins and the sandbox fill
      // then finds the default set.
      expect(fillInstanceDefault.mock.calls.map(([environmentId]) => environmentId)).toEqual(["plugin-env", "env-1"]);
    });

    it("lets the sandbox fill when the plugin fill declines because agents need setup", async () => {
      const fillInstanceDefault = vi.fn(async (environmentId: string) => environmentId === "plugin-env"
        ? { filled: false, previousDefaultEnvironmentId: null, declined: "agents_need_setup" as const }
        : { filled: true, previousDefaultEnvironmentId: null });
      await applyManagedEnvironments(noDb, sandboxAndComputer(), {
        env: {},
        workerManager: workerManager(),
        fillInstanceDefault,
        environments: environmentsSeam(),
        resolveSandboxProviderDriver: readyDriverResolver(),
        resolveEnvironmentPlugin: readyPlugin(),
        autoInstalledPluginKeys: [PLUGIN_KEY],
      });
      expect(fillInstanceDefault.mock.calls.map(([environmentId]) => environmentId)).toEqual(["plugin-env", "env-1"]);
      expect(await fillInstanceDefault.mock.results[1]!.value).toMatchObject({ filled: true });
    });

    it("does not fill with the plugin row when its plugin is down, and recovery never fills", async () => {
      const { handle, fireReady } = recoveryHandle();
      const fillInstanceDefault = vi.fn(async () => ({ filled: true, previousDefaultEnvironmentId: null }));
      const environments = environmentsSeam();
      const manager = workerManager(false, handle);
      await applyManagedEnvironments(noDb, configWith([pluginEntry({ instanceDefault: true })]), {
        env: {},
        workerManager: manager,
        fillInstanceDefault,
        environments,
        resolveEnvironmentPlugin: readyPlugin(),
        autoInstalledPluginKeys: [PLUGIN_KEY],
      });
      expect(fillInstanceDefault).not.toHaveBeenCalled();

      manager.isRunning.mockReturnValue(true);
      fireReady();
      await tick();
      expect(environments.ensureManagedPluginEnvironment).toHaveBeenCalledTimes(1);
      expect(fillInstanceDefault).not.toHaveBeenCalled();
    });

    it("does not fill with the plugin row when its ensure fails", async () => {
      const fillInstanceDefault = vi.fn(async () => ({ filled: true, previousDefaultEnvironmentId: null }));
      await applyManagedEnvironments(noDb, sandboxAndComputer(), {
        env: {},
        workerManager: workerManager(),
        fillInstanceDefault,
        environments: environmentsSeam({
          ensureManagedPluginEnvironment: vi.fn().mockRejectedValue(unprocessable("driverConfig.region is not supported")),
        }),
        resolveSandboxProviderDriver: readyDriverResolver(),
        resolveEnvironmentPlugin: readyPlugin(),
        autoInstalledPluginKeys: [PLUGIN_KEY],
      });
      // Only the sandbox fill runs.
      expect(fillInstanceDefault.mock.calls).toEqual([["env-1"]]);
    });

    it("keeps the plugin ensure counted when its fill fails", async () => {
      const result = await applyManagedEnvironments(noDb, configWith([pluginEntry({ instanceDefault: true })]), {
        env: {},
        workerManager: workerManager(),
        fillInstanceDefault: vi.fn().mockRejectedValue(new Error("db exploded")),
        environments: environmentsSeam(),
        resolveEnvironmentPlugin: readyPlugin(),
        autoInstalledPluginKeys: [PLUGIN_KEY],
      });
      expect(result).toMatchObject({ ensured: 1, failed: 0 });
    });
  });

  it("is fail-safe: an ensure failure is logged and counted, not thrown", async () => {
    const result = await applyManagedEnvironments(noDb, configWith([pluginEntry()]), {
      env: {},
      workerManager: workerManager(),
      environments: environmentsSeam({
        ensureManagedPluginEnvironment: vi.fn().mockRejectedValue(new Error("validator refused")),
      }),
      resolveEnvironmentPlugin: readyPlugin(),
      autoInstalledPluginKeys: [PLUGIN_KEY],
    });
    expect(result).toMatchObject({ ensured: 0, failed: 1 });
  });

  it.each([
    {
      label: "retrying an activation timeout",
      status: "ready",
      lastError: "Activation timed out; retrying in 5s (retry 1 of 4): Worker initialize failed",
    },
    {
      label: "errored after activation timeouts",
      status: "error",
      lastError: "Activation timed out after 4 retries: Worker initialize failed",
    },
  ])(
    "keeps a managed plugin environment active and reconciles on recovery when the plugin is $label",
    async ({ status, lastError }) => {
      const environments = environmentsSeam();
      const readyListeners = new Set<(pluginId: string) => void>();
      const manager = {
        ...workerManager(false),
        onWorkerReady: vi.fn((listener: (pluginId: string) => void) => {
          readyListeners.add(listener);
          return () => { readyListeners.delete(listener); };
        }),
      };
      const result = await applyManagedEnvironments(noDb, configWith([pluginEntry()]), {
        env: {},
        workerManager: manager,
        environments,
        resolveEnvironmentPlugin: vi.fn(async () => ({
          plugin: { id: "plugin-1", pluginKey: PLUGIN_KEY, status, lastError },
          declaresDriver: true,
        })),
        autoInstalledPluginKeys: [PLUGIN_KEY],
      });

      expect(result).toMatchObject({ ensured: 0, failed: 1 });
      expect(environments.archiveManagedPluginEnvironment).not.toHaveBeenCalled();
      expect(environments.ensureManagedPluginEnvironment).not.toHaveBeenCalled();

      manager.isRunning.mockReturnValue(true);
      for (const listener of [...readyListeners]) listener("plugin-1");
      await tick();

      expect(environments.ensureManagedPluginEnvironment).toHaveBeenCalledTimes(1);
      expect(readyListeners.size).toBe(0);
    },
  );
});

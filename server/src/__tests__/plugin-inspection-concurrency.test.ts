import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { createPluginWorkerManager } from "../services/plugin-worker-manager.js";
import { idleWorkSnapshot, startTaskDrain, stopTaskDrain } from "../services/task-admission.js";

it("bounds actual provider reads across caller timeouts, plugins, retries, and worker exit", async () => {
  const baseline = idleWorkSnapshot().active;
  const manager = createPluginWorkerManager();
  const manifest: PaperclipPluginManifestV1 = { id: "fixture.inspect", apiVersion: 1, version: "1.0.0",
    displayName: "Inspection fixture", description: "Inspection fixture", author: "Paperclip", categories: ["automation"], capabilities: [], entrypoints: { worker: "worker.cjs" } };
  const params = { driverKey: "fixture", companyId: "fixture-company", environmentId: "fixture-environment",
    config: {}, providerLeaseId: "fixture-resource", leaseMetadata: { holdInspection: true } };
  try {
    for (const pluginId of ["fixture.inspect.a", "fixture.inspect.b"]) await manager.startWorker(pluginId, {
      entrypointPath: path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/plugin-worker-delayed.cjs"),
      manifest, config: {}, instanceInfo: { instanceId: "fixture-instance", hostVersion: "1.0.0" }, apiVersion: 1, hostHandlers: {},
    });
    await Promise.all(["fixture.inspect.a", "fixture.inspect.b"].map(pluginId =>
      expect(manager.call(pluginId, "environmentInspectLease", params, 20)).rejects.toThrow("timed out")));
    expect(idleWorkSnapshot().active).toBe(baseline + 2);
    for (let retry = 0; retry < 4; retry++) await expect(manager.call("fixture.inspect.a", "environmentInspectLease", params, 20)).rejects.toThrow("concurrency limit");
    for (const pluginId of ["fixture.inspect.a", "fixture.inspect.b"]) expect(await manager.call(pluginId, "health", {})).toMatchObject({
      details: { inspectionCount: 1, activeInspections: 1 },
    });
    await manager.call("fixture.inspect.a", "configChanged", { companyId: "fixture-company", config: { releaseInspections: true } });
    expect(idleWorkSnapshot().active).toBe(baseline + 1);
    await expect(manager.call("fixture.inspect.a", "environmentInspectLease", params, 20)).rejects.toThrow("timed out");
    await expect(manager.call("fixture.inspect.b", "environmentInspectLease", params, 20)).rejects.toThrow("concurrency limit");
    await manager.stopWorker("fixture.inspect.b");
    expect(idleWorkSnapshot().active).toBe(baseline + 1);
    await expect(manager.call("fixture.inspect.a", "environmentInspectLease", { ...params, leaseMetadata: {} }, 1000)).resolves.toEqual({
      providerLeaseId: "fixture-resource", state: "destroyed",
    });
  } finally { await manager.stopAll(); }
  expect(idleWorkSnapshot().active).toBe(baseline);
}, 15_000);

it("retires hung resolveFastResponseRuntime workers after grace, prevents duplicate holds, and restores idle sleep readiness", async () => {
  const baseline = idleWorkSnapshot().active;
  const manager = createPluginWorkerManager();
  const pluginId = "fixture.fast-response-hang";
  const manifest: PaperclipPluginManifestV1 = {
    id: pluginId,
    apiVersion: 1,
    version: "1.0.0",
    displayName: "Fast response hang fixture",
    description: "Fixture worker for fast-response timeout lifecycle",
    author: "Paperclip",
    categories: ["connector"],
    capabilities: ["ai.providers.provide"],
    entrypoints: { worker: "worker.cjs" },
  };
  const entrypointPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "fixtures/plugin-worker-fast-response-hang.cjs",
  );
  try {
    // 1. Slow-but-not-hung worker: replies within grace period -> releases idle hold without restarting worker
    const delayedId = `${pluginId}.delayed`;
    const delayedHandle = await manager.startWorker(delayedId, {
      entrypointPath,
      manifest: { ...manifest, id: delayedId },
      config: { mode: "delay", delayMs: 110 },
      instanceInfo: { instanceId: "fixture-instance", hostVersion: "1.0.0" },
      apiVersion: 1,
      hostHandlers: {},
      crashRecovery: { minBackoffMs: 25 },
    });
    await expect(
      manager.call(delayedId, "resolveFastResponseRuntime", { companyId: "c1", purpose: "fast_response" }, 80),
    ).rejects.toThrow("timed out");
    expect(idleWorkSnapshot().active).toBe(baseline + 1);
    // Repeated turn during unsettled timeout fails fast without piling up extra holds
    await expect(
      manager.call(delayedId, "resolveFastResponseRuntime", { companyId: "c1", purpose: "fast_response" }, 80),
    ).rejects.toThrow("unsettled timed-out fast-response lookup");
    expect(idleWorkSnapshot().active).toBe(baseline + 1);

    await vi.waitFor(() => {
      expect(idleWorkSnapshot().active).toBe(baseline);
    }, { timeout: 2_000 });
    expect(delayedHandle.diagnostics().totalCrashes).toBe(0);
    await manager.stopWorker(delayedId);

    // 2. Truly hung worker: retires after bounded grace, releases idle hold on exit, restarts cleanly, and allows idle sleep
    const hungHandle = await manager.startWorker(pluginId, {
      entrypointPath,
      manifest,
      config: { mode: "hang" },
      instanceInfo: { instanceId: "fixture-instance", hostVersion: "1.0.0" },
      apiVersion: 1,
      hostHandlers: {},
      crashRecovery: { minBackoffMs: 25 },
    });
    const initialToken = hungHandle.processToken;

    await expect(
      manager.call(pluginId, "resolveFastResponseRuntime", { companyId: "c1", purpose: "fast_response" }, 60),
    ).rejects.toThrow("timed out");
    expect(idleWorkSnapshot().active).toBe(baseline + 1);

    // Repeated call during grace window adds no additional hold
    await expect(
      manager.call(pluginId, "resolveFastResponseRuntime", { companyId: "c1", purpose: "fast_response" }, 60),
    ).rejects.toThrow("unsettled timed-out fast-response lookup");
    expect(idleWorkSnapshot().active).toBe(baseline + 1);

    // Worker retires after grace, releases idle hold on confirmed process exit, and restarts with a new process token
    await vi.waitFor(() => {
      expect(idleWorkSnapshot().active).toBe(baseline);
      expect(hungHandle.status).toBe("running");
      expect(hungHandle.processToken).not.toBe(initialToken);
    }, { timeout: 4_000 });

    const drain = startTaskDrain({ ttlMs: 5_000, purpose: "idle" });
    try {
      const idle = await manager.inspectIdleSleep!({
        ownerId: drain.ownerId!,
        expiresAt: drain.expiresAt!.getTime(),
      });
      expect(idle.backgroundWork).toBe("none");
      expect(idle.pluginIds).toContain(pluginId);
    } finally {
      manager.releaseIdleSleep?.();
      stopTaskDrain();
    }
  } finally {
    await manager.stopAll();
  }
  expect(idleWorkSnapshot().active).toBe(baseline);
}, 15_000);

it("defers abandoned resolveFastResponseRuntime retirement until concurrent prepareAiProviderRuntime completes, then retires cleanly for idle sleep", async () => {
  const baseline = idleWorkSnapshot().active;
  const manager = createPluginWorkerManager();
  const pluginId = "fixture.fast-response-defer-retire";
  const manifest: PaperclipPluginManifestV1 = {
    id: pluginId,
    apiVersion: 1,
    version: "1.0.0",
    displayName: "Fast response deferred retirement fixture",
    description: "Fixture worker proving hung fast-response lookups do not kill concurrent runtime prep",
    author: "Paperclip",
    categories: ["connector"],
    capabilities: ["ai.providers.provide"],
    entrypoints: { worker: "worker.cjs" },
  };
  const entrypointPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "fixtures/plugin-worker-fast-response-hang.cjs",
  );
  try {
    const handle = await manager.startWorker(pluginId, {
      entrypointPath,
      manifest,
      config: { mode: "hang", holdPrepare: true },
      instanceInfo: { instanceId: "fixture-instance", hostVersion: "1.0.0" },
      apiVersion: 1,
      hostHandlers: {},
      crashRecovery: { minBackoffMs: 25 },
    });
    const initialToken = handle.processToken;

    // 1. Start a real agent-turn prepareAiProviderRuntime call and wait until it is in flight inside the worker
    const preparePromise = manager.call(
      pluginId,
      "prepareAiProviderRuntime",
      {
        companyId: "c1",
        connectionId: "conn-1",
        grantId: "grant-1",
        agentId: "agent-1",
        model: "gpt-5",
        protocol: "chat",
        isProbe: false,
      },
      5_000,
    );
    await vi.waitFor(async () => {
      expect(await manager.call(pluginId, "health", {})).toMatchObject({
        details: { activePrepares: 1 },
      });
    }, { timeout: 2_000 });

    // 2. Hung resolveFastResponseRuntime times out while prepareAiProviderRuntime is still in flight
    await expect(
      manager.call(pluginId, "resolveFastResponseRuntime", { companyId: "c1", purpose: "fast_response" }, 50),
    ).rejects.toThrow("timed out");

    // Wait past the 50ms abandon grace timer — retirement must stay deferred while prepareAiProviderRuntime runs
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(handle.status).toBe("running");
    expect(handle.processToken).toBe(initialToken);
    expect(handle.diagnostics().totalCrashes).toBe(0);
    // Duplicate fast-response lookups remain blocked while the timed-out lookup is unsettled
    await expect(
      manager.call(pluginId, "resolveFastResponseRuntime", { companyId: "c1", purpose: "fast_response" }, 50),
    ).rejects.toThrow("unsettled timed-out fast-response lookup");
    expect(await manager.call(pluginId, "health", {})).toMatchObject({
      details: { activeLookups: 1, activePrepares: 1 },
    });

    // 3. Release prepareAiProviderRuntime — it must succeed cleanly without interruption
    await manager.call(pluginId, "configChanged", {
      companyId: "c1",
      config: { releasePrepare: true },
    });
    await expect(preparePromise).resolves.toMatchObject({
      baseUrl: "https://runtime.example.test/v1",
      apiKey: "runtime-key",
      model: "gpt-5",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });

    // 4. Once no other work remains, the worker retires cleanly, releases idle work, restarts, replays saved company config, and passes inspectIdleSleep
    await vi.waitFor(() => {
      expect(idleWorkSnapshot().active).toBe(baseline);
      expect(handle.status).toBe("running");
      expect(handle.processToken).not.toBe(initialToken);
    }, { timeout: 4_000 });

    expect(await manager.call(pluginId, "health", {})).toMatchObject({
      details: {
        activeLookups: 0,
        activePrepares: 0,
        companyConfigs: {
          c1: { releasePrepare: true },
        },
      },
    });

    const drain = startTaskDrain({ ttlMs: 5_000, purpose: "idle" });
    try {
      const idle = await manager.inspectIdleSleep!({
        ownerId: drain.ownerId!,
        expiresAt: drain.expiresAt!.getTime(),
      });
      expect(idle.backgroundWork).toBe("none");
      expect(idle.pluginIds).toContain(pluginId);
    } finally {
      manager.releaseIdleSleep?.();
      stopTaskDrain();
    }
  } finally {
    await manager.stopAll();
  }
  expect(idleWorkSnapshot().active).toBe(baseline);
}, 15_000);

it("does not let recovered observedResults entries block abandoned resolveFastResponseRuntime retirement", async () => {
  const baseline = idleWorkSnapshot().active;
  const manager = createPluginWorkerManager();
  const pluginId = "fixture.fast-response-recovered-observer";
  const manifest: PaperclipPluginManifestV1 = {
    id: pluginId,
    apiVersion: 1,
    version: "1.0.0",
    displayName: "Recovered observer fixture",
    description: "Fixture proving recovered startup acquisition observers do not block fast-response worker cleanup",
    author: "Paperclip",
    categories: ["connector"],
    capabilities: ["ai.providers.provide"],
    entrypoints: { worker: "worker.cjs" },
  };
  const entrypointPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "fixtures/plugin-worker-fast-response-hang.cjs",
  );
  try {
    const handle = await manager.startWorker(pluginId, {
      entrypointPath,
      manifest,
      config: { mode: "hang", hangAcquire: true },
      instanceInfo: { instanceId: "fixture-instance", hostVersion: "1.0.0" },
      apiVersion: 1,
      hostHandlers: {},
      crashRecovery: { minBackoffMs: 25 },
    });
    const initialToken = handle.processToken;

    // 1. Trigger a startup environmentAcquireLease whose reply never arrives, then recover + retire startup
    //    (which finishes the observer wait while retaining the observedResults entry for a possible late reply).
    await expect(
      handle.call(
        "environmentAcquireLease",
        {
          driverKey: "fixture",
          companyId: "c1",
          environmentId: "env-1",
          runId: "run-1",
          creationOperationId: "op-recovered-1",
          config: {},
        },
        40,
        undefined,
        undefined,
        "startup-ctx-1",
        async () => {},
      ),
    ).rejects.toThrow("timed out");
    handle.recoverStartupAcquisition!("startup-ctx-1", "op-recovered-1");
    await handle.retireStartup!("startup-ctx-1");

    // 2. Now run a hung resolveFastResponseRuntime lookup; the retained recovered observer must NOT block retirement.
    await expect(
      manager.call(pluginId, "resolveFastResponseRuntime", { companyId: "c1", purpose: "fast_response" }, 50),
    ).rejects.toThrow("timed out");

    await vi.waitFor(() => {
      expect(idleWorkSnapshot().active).toBe(baseline);
      expect(handle.status).toBe("running");
      expect(handle.processToken).not.toBe(initialToken);
    }, { timeout: 4_000 });

    const drain = startTaskDrain({ ttlMs: 5_000, purpose: "idle" });
    try {
      const idle = await manager.inspectIdleSleep!({
        ownerId: drain.ownerId!,
        expiresAt: drain.expiresAt!.getTime(),
      });
      expect(idle.backgroundWork).toBe("none");
      expect(idle.pluginIds).toContain(pluginId);
    } finally {
      manager.releaseIdleSleep?.();
      stopTaskDrain();
    }
  } finally {
    await manager.stopAll();
  }
  expect(idleWorkSnapshot().active).toBe(baseline);
}, 15_000);

it("reloads stored configs saved during restart backoff and keeps newer overlapping configChanged payloads", async () => {
  const baseline = idleWorkSnapshot().active;
  const manager = createPluginWorkerManager();
  const pluginId = "fixture.fast-response-restart-config-freshness";
  const manifest: PaperclipPluginManifestV1 = {
    id: pluginId,
    apiVersion: 1,
    version: "1.0.0",
    displayName: "Fast Response Restart Config Freshness Fixture",
    description: "Verifies restart config replay uses fresh stored configs and ignores stale out-of-order replies",
    author: "Test",
    categories: ["connector"],
    capabilities: ["ai.providers.provide"],
    entrypoints: { worker: "worker.cjs" },
  };
  const entrypointPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "fixtures/plugin-worker-fast-response-hang.cjs",
  );

  let persistedConfigs = [{ companyId: "c1", config: { version: "v1" } }];

  try {
    const handle = await manager.startWorker(pluginId, {
      entrypointPath,
      manifest,
      config: { mode: "hang" },
      instanceInfo: { instanceId: "test", hostVersion: "1.0.0" },
      apiVersion: 1,
      hostHandlers: {},
      autoRestart: true,
      crashRecovery: { minBackoffMs: 120 },
      loadStoredConfigs: async () => persistedConfigs.map((row) => ({ companyId: row.companyId, config: { ...row.config } })),
    });
    const initialToken = handle.processToken;

    // Overlapping out-of-order saves: v-old replies after v-new; v-new must win in cache
    const slowOld = manager.call(pluginId, "configChanged", {
      companyId: "c1",
      config: { version: "v-old", replyDelayMs: 60 },
    });
    const fastNew = manager.call(pluginId, "configChanged", {
      companyId: "c1",
      config: { version: "v-new" },
    });
    await Promise.all([slowOld, fastNew]);

    // Trigger abandoned fast-response retirement -> worker enters restart backoff
    await expect(
      manager.call(pluginId, "resolveFastResponseRuntime", { companyId: "c1", purpose: "fast_response" }, 40),
    ).rejects.toThrow("timed out");

    await vi.waitFor(() => {
      expect(handle.status).toBe("backoff");
    }, { timeout: 2_000 });

    // Save newer persisted config while worker is in backoff (isRunning() === false)
    persistedConfigs = [{ companyId: "c1", config: { version: "v-saved-during-backoff" } }];
    manager.markConfigPersisted?.(pluginId);

    await vi.waitFor(() => {
      expect(handle.status).toBe("running");
      expect(handle.processToken).not.toBe(initialToken);
    }, { timeout: 4_000 });

    expect(await manager.call(pluginId, "health", {})).toMatchObject({
      details: {
        companyConfigs: {
          c1: { version: "v-saved-during-backoff" },
        },
      },
    });
  } finally {
    await manager.stopAll();
  }
  expect(idleWorkSnapshot().active).toBe(baseline);
}, 15_000);

it("keeps a restarted single-tenant worker running when per-company config replay returns CROSS_TENANT_CONFIG", async () => {
  const baseline = idleWorkSnapshot().active;
  const manager = createPluginWorkerManager();
  const pluginId = "fixture.fast-response-cross-tenant-replay";
  const manifest: PaperclipPluginManifestV1 = {
    id: pluginId,
    apiVersion: 1,
    version: "1.0.0",
    displayName: "Fast Response Single-Tenant Replay Fixture",
    description: "Verifies CROSS_TENANT_CONFIG during restart replay does not kill the replacement worker",
    author: "Test",
    categories: ["connector"],
    capabilities: ["ai.providers.provide"],
    entrypoints: { worker: "worker.cjs" },
  };
  const entrypointPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "fixtures/plugin-worker-fast-response-hang.cjs",
  );

  try {
    const handle = await manager.startWorker(pluginId, {
      entrypointPath,
      manifest,
      config: { mode: "hang", singleTenant: true },
      instanceInfo: { instanceId: "test", hostVersion: "1.0.0" },
      apiVersion: 1,
      hostHandlers: {},
      autoRestart: true,
      crashRecovery: { minBackoffMs: 25 },
    });
    const initialToken = handle.processToken;

    // Two companies initially share identical config, then company B updates — matching Greptile's scenario.
    await manager.call(pluginId, "configChanged", { companyId: "company-a", config: { key: "shared" } });
    await manager.call(pluginId, "configChanged", { companyId: "company-b", config: { key: "shared" } });
    await manager.call(pluginId, "configChanged", { companyId: "company-b", config: { key: "updated-b" } });

    // Force abandoned fast-response retirement; replay delivers company-a ("shared") then company-b ("updated-b" -> CROSS_TENANT_CONFIG)
    await expect(
      manager.call(pluginId, "resolveFastResponseRuntime", { companyId: "company-a", purpose: "fast_response" }, 40),
    ).rejects.toThrow("timed out");

    await vi.waitFor(() => {
      expect(handle.status).toBe("running");
      expect(handle.processToken).not.toBe(initialToken);
    }, { timeout: 4_000 });

    // Worker stays alive and continues serving normal requests despite company-b's CROSS_TENANT_CONFIG replay rejection
    expect(await manager.call(pluginId, "prepareAiProviderRuntime", {
      companyId: "company-a",
      connectionId: "conn-1",
      grantId: "grant-1",
      agentId: "agent-1",
      model: "gpt-5",
      protocol: "chat",
      isProbe: false,
    })).toMatchObject({
      baseUrl: "https://runtime.example.test/v1",
      model: "gpt-5",
    });
  } finally {
    await manager.stopAll();
  }
  expect(idleWorkSnapshot().active).toBe(baseline);
}, 15_000);

it("keeps newer dispatched configChanged payload when an older overlapping reply finishes last without loadStoredConfigs", async () => {
  const baseline = idleWorkSnapshot().active;
  const manager = createPluginWorkerManager();
  const pluginId = "fixture.fast-response-config-seq";
  const manifest: PaperclipPluginManifestV1 = {
    id: pluginId,
    apiVersion: 1,
    version: "1.0.0",
    displayName: "Fast Response Config Sequence Fixture",
    description: "Verifies fallback config replay keeps the newer dispatched configChanged payload",
    author: "Test",
    categories: ["connector"],
    capabilities: ["ai.providers.provide"],
    entrypoints: { worker: "worker.cjs" },
  };
  const entrypointPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "fixtures/plugin-worker-fast-response-hang.cjs",
  );

  try {
    const handle = await manager.startWorker(pluginId, {
      entrypointPath,
      manifest,
      config: { mode: "hang" },
      instanceInfo: { instanceId: "test", hostVersion: "1.0.0" },
      apiVersion: 1,
      hostHandlers: {},
      autoRestart: true,
      crashRecovery: { minBackoffMs: 25 },
    });
    const initialToken = handle.processToken;

    const slowOld = manager.call(pluginId, "configChanged", {
      companyId: "c1",
      config: { version: "older", replyDelayMs: 60 },
    });
    const fastNew = manager.call(pluginId, "configChanged", {
      companyId: "c1",
      config: { version: "newer" },
    });
    await Promise.all([slowOld, fastNew]);

    await expect(
      manager.call(pluginId, "resolveFastResponseRuntime", { companyId: "c1", purpose: "fast_response" }, 40),
    ).rejects.toThrow("timed out");

    await vi.waitFor(() => {
      expect(handle.status).toBe("running");
      expect(handle.processToken).not.toBe(initialToken);
    }, { timeout: 4_000 });

    expect(await manager.call(pluginId, "health", {})).toMatchObject({
      details: {
        companyConfigs: {
          c1: { version: "newer" },
        },
      },
    });
  } finally {
    await manager.stopAll();
  }
  expect(idleWorkSnapshot().active).toBe(baseline);
}, 15_000);

it("retires hung trial inference RPC workers after grace, prevents duplicate holds, and restores idle sleep readiness", async () => {
  const baseline = idleWorkSnapshot().active;
  const manager = createPluginWorkerManager();
  const pluginId = "fixture.trial-inference-hang";
  const manifest: PaperclipPluginManifestV1 = {
    id: pluginId,
    apiVersion: 1,
    version: "1.0.0",
    displayName: "Trial inference hang fixture",
    description: "Fixture worker proving hung trial inference RPCs recover cleanly for idle sleep",
    author: "Paperclip",
    categories: ["connector"],
    capabilities: ["ai.trial.provide"],
    entrypoints: { worker: "worker.cjs" },
  };
  const entrypointPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "fixtures/plugin-worker-fast-response-hang.cjs",
  );
  try {
    const handle = await manager.startWorker(pluginId, {
      entrypointPath,
      manifest,
      config: { mode: "hang" },
      instanceInfo: { instanceId: "fixture-instance", hostVersion: "1.0.0" },
      apiVersion: 1,
      hostHandlers: {},
      crashRecovery: { minBackoffMs: 25 },
    });
    const initialToken = handle.processToken;

    await expect(
      manager.call(pluginId, "getTrialInferenceStatus", { companyId: "c1" }, 60),
    ).rejects.toThrow("timed out");
    expect(idleWorkSnapshot().active).toBe(baseline + 1);

    // Repeated trial call during grace window fails fast without piling up extra holds
    await expect(
      manager.call(
        pluginId,
        "resolveTrialInferenceCredentials",
        { companyId: "c1", purpose: "fast_response" },
        60,
      ),
    ).rejects.toThrow('unsettled timed-out "resolveTrialInferenceCredentials" call');
    expect(idleWorkSnapshot().active).toBe(baseline + 1);

    // Worker retires after bounded grace, releases idle hold on exit, and restarts cleanly
    await vi.waitFor(() => {
      expect(idleWorkSnapshot().active).toBe(baseline);
      expect(handle.status).toBe("running");
      expect(handle.processToken).not.toBe(initialToken);
    }, { timeout: 4_000 });

    const drain = startTaskDrain({ ttlMs: 5_000, purpose: "idle" });
    try {
      const idle = await manager.inspectIdleSleep!({
        ownerId: drain.ownerId!,
        expiresAt: drain.expiresAt!.getTime(),
      });
      expect(idle.backgroundWork).toBe("none");
      expect(idle.pluginIds).toContain(pluginId);
    } finally {
      manager.releaseIdleSleep?.();
      stopTaskDrain();
    }
  } finally {
    await manager.stopAll();
  }
  expect(idleWorkSnapshot().active).toBe(baseline);
}, 15_000);

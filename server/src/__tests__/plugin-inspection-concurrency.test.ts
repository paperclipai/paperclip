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

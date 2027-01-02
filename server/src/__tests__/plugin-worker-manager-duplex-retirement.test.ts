import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import {
  createDuplexRouteSlotController,
  createPluginWorkerHandle,
} from "../services/plugin-worker-manager.js";

it("refuses duplex opens before route allocation while the worker is retiring", async () => {
  const slots = createDuplexRouteSlotController(1);
  const tryAcquire = vi.spyOn(slots, "tryAcquire");
  const handle = createPluginWorkerHandle("test.plugin", {
    entrypointPath: path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "fixtures/plugin-worker-duplex-channel.cjs",
    ),
    manifest: {
      id: "test.plugin",
      apiVersion: 1,
      version: "1.0.0",
      displayName: "Test plugin",
      description: "Test plugin",
      author: "Paperclip",
      categories: ["automation"],
      capabilities: [],
      entrypoints: { worker: "dist/worker.js" },
    },
    config: {},
    instanceInfo: { instanceId: "instance-1", hostVersion: "1.0.0" },
    apiVersion: 1,
    hostHandlers: {},
    duplexRouteSlots: slots,
    duplexChannelLimits: { closeTimeoutMs: 200 },
  });
  const input = {
    driverKey: "daytona",
    companyId: "company-1",
    environmentId: "env-1",
    providerLeaseId: JSON.stringify({ mode: "normal", closeMode: "bad-ack" }),
    command: ["bridge-callback"],
  };
  try {
    await handle.start();
    const exited = vi.fn();
    handle.on("exit", exited);
    const session = await handle.openDuplexChannel(input);
    await session.close();
    expect(handle.status).toBe("running");
    expect(exited).not.toHaveBeenCalled();
    tryAcquire.mockClear();
    await expect(handle.openDuplexChannel(input)).rejects.toThrow(
      'Cannot open a duplex channel — worker for "test.plugin" is retiring',
    );
    expect(tryAcquire).not.toHaveBeenCalled();
  } finally {
    await handle.stop().catch(() => undefined);
  }
});

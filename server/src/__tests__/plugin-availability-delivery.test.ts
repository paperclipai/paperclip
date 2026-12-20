import { afterEach, describe, expect, it, vi } from "vitest";
import { pluginAvailabilityNotifications, plugins, type Db } from "@paperclipai/db";
import { installDatabaseWorkSignals } from "@paperclipai/db/work-signals";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import type { PluginWorkerHandle, PluginWorkerManager } from "../services/plugin-worker-manager.js";

const mockDeliverAvailable = vi.hoisted(() => vi.fn());

vi.mock("../services/plugin-availability-notifications.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/plugin-availability-notifications.js")>();
  return {
    ...actual,
    deliverAvailablePluginNotifications: mockDeliverAvailable,
  };
});

import {
  findAvailabilityNotifierPlugin,
  registerPluginAvailabilityDelivery,
} from "../services/plugin-availability-delivery.js";
import { registerCloudPluginNotifications } from "../services/cloud-plugin-notifications.js";

interface FakePluginRow {
  id: string;
  pluginKey: string;
  status: string;
  manifestJson: { capabilities?: string[] };
}

function createFakeDb(state: {
  companyIds: string[];
  plugins: FakePluginRow[];
}): Db {
  const fakeDb = {
    transaction: async <T>(cb: (tx: unknown) => Promise<T>) => cb({}),
    execute: async () => [],
    selectDistinct: () => ({
      from: (table: unknown) => ({
        where: async () =>
          table === pluginAvailabilityNotifications
            ? state.companyIds.map((id) => ({ id }))
            : [],
      }),
    }),
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          orderBy: async () =>
            table === plugins
              ? state.plugins
                  .filter((row) => row.status === "ready")
                  .sort((a, b) => a.pluginKey.localeCompare(b.pluginKey) || a.id.localeCompare(b.id))
              : [],
        }),
      }),
    }),
  };
  return installDatabaseWorkSignals(fakeDb) as unknown as Db;
}

function createFakeWorkerManager(options?: {
  running?: Set<string>;
  supportedMethods?: Map<string, string[]>;
  callHandler?: (pluginId: string, method: string, params: unknown, timeoutMs?: number) => Promise<unknown>;
}) {
  const running = options?.running ?? new Set<string>();
  const supportedMethods = options?.supportedMethods ?? new Map<string, string[]>();
  const readyListeners = new Set<(pluginId: string) => void>();
  const callSpy = vi.fn(
    async (pluginId: string, method: string, params: unknown, timeoutMs?: number) => {
      if (options?.callHandler) {
        return options.callHandler(pluginId, method, params, timeoutMs);
      }
      return { accepted: true };
    },
  );

  const manager: PluginWorkerManager = {
    startWorker: vi.fn(),
    stopWorker: vi.fn(),
    getWorker: (pluginId: string) => {
      const methods = supportedMethods.get(pluginId);
      if (!methods) return undefined;
      return {
        pluginId,
        supportedMethods: methods,
      } as unknown as PluginWorkerHandle;
    },
    isRunning: (pluginId: string) => running.has(pluginId),
    setProactiveCompanyScopes: vi.fn(),
    stopAll: vi.fn(),
    diagnostics: vi.fn(() => []),
    call: callSpy as unknown as PluginWorkerManager["call"],
    openLoginPtySession: vi.fn(),
    onConfigApplied: vi.fn(() => () => {}),
    onWorkerReady: vi.fn((listener: (pluginId: string) => void) => {
      readyListeners.add(listener);
      return () => {
        readyListeners.delete(listener);
      };
    }),
  };

  return {
    manager,
    callSpy,
    running,
    supportedMethods,
    emitReady: (pluginId: string) => {
      for (const listener of readyListeners) listener(pluginId);
    },
    listenerCount: () => readyListeners.size,
  };
}

describe("plugin availability delivery", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  const sampleNotice = {
    issueId: "11111111-1111-1111-1111-111111111111",
    pluginName: "Slack",
    email: "requester@example.test",
  };

  it("delivers via an active plugin declaring plugin.availability.notify and skips fallback", async () => {
    const db = createFakeDb({
      companyIds: ["company-1"],
      plugins: [
        {
          id: "plugin-account-id",
          pluginKey: "paperclip-cloud.plugin-account",
          status: "ready",
          manifestJson: { capabilities: ["ui.sidebar.register", "plugin.availability.notify"] },
        },
      ],
    });
    const wm = createFakeWorkerManager({
      running: new Set(["plugin-account-id"]),
      supportedMethods: new Map([["plugin-account-id", ["notifyPluginAvailability"]]]),
    });
    const fallbackSend = vi.fn(async () => {});
    mockDeliverAvailable.mockImplementation(async (_db, _companyId, send) => {
      await send(sampleNotice);
    });

    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: (err) => errors.push(err),
    });

    try {
      const worker = registerPluginAvailabilityDelivery(db, coordinator, () => true, {
        pluginWorkerManager: wm.manager,
        fallbackSend,
      });
      expect(worker).toBeDefined();
      await worker!.ready;

      expect(errors).toEqual([]);
      expect(wm.callSpy).toHaveBeenCalledTimes(1);
      expect(wm.callSpy).toHaveBeenCalledWith(
        "plugin-account-id",
        "notifyPluginAvailability",
        { ...sampleNotice, companyId: "company-1" },
        20_000,
      );
      // Handover guard: fallback is skipped when plugin handles delivery.
      expect(fallbackSend).not.toHaveBeenCalled();
      expect(coordinator.nextWakeAt()).toBeNull();
      await worker!.stop();
      expect(wm.listenerCount()).toBe(0);
    } finally {
      await coordinator.stop();
    }
  });

  it("retries without invoking fallback when the plugin returns { accepted: false }", async () => {
    const db = createFakeDb({
      companyIds: ["company-1"],
      plugins: [
        {
          id: "plugin-account-id",
          pluginKey: "paperclip-cloud.plugin-account",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
      ],
    });
    const wm = createFakeWorkerManager({
      running: new Set(["plugin-account-id"]),
      supportedMethods: new Map([["plugin-account-id", ["notifyPluginAvailability"]]]),
      callHandler: async () => ({ accepted: false }),
    });
    const fallbackSend = vi.fn(async () => {});
    mockDeliverAvailable.mockImplementation(async (_db, _companyId, send) => {
      await send(sampleNotice);
    });

    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: (err) => errors.push(err),
    });

    try {
      const worker = registerPluginAvailabilityDelivery(db, coordinator, () => true, {
        pluginWorkerManager: wm.manager,
        fallbackSend,
      });
      await worker!.ready;

      expect(wm.callSpy).toHaveBeenCalledTimes(1);
      expect(fallbackSend).not.toHaveBeenCalled();
      expect(errors).toHaveLength(1);
      expect(coordinator.nextWakeAt()).not.toBeNull();
      await worker!.stop();
    } finally {
      await coordinator.stop();
    }
  });

  it("retries without invoking fallback when the plugin RPC throws", async () => {
    const db = createFakeDb({
      companyIds: ["company-1"],
      plugins: [
        {
          id: "plugin-account-id",
          pluginKey: "paperclip-cloud.plugin-account",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
      ],
    });
    const wm = createFakeWorkerManager({
      running: new Set(["plugin-account-id"]),
      supportedMethods: new Map([["plugin-account-id", ["notifyPluginAvailability"]]]),
      callHandler: async () => {
        throw new Error("Cloud returned HTTP 503");
      },
    });
    const fallbackSend = vi.fn(async () => {});
    mockDeliverAvailable.mockImplementation(async (_db, _companyId, send) => {
      await send(sampleNotice);
    });

    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: (err) => errors.push(err),
    });

    try {
      const worker = registerPluginAvailabilityDelivery(db, coordinator, () => true, {
        pluginWorkerManager: wm.manager,
        fallbackSend,
      });
      await worker!.ready;

      expect(wm.callSpy).toHaveBeenCalledTimes(1);
      expect(fallbackSend).not.toHaveBeenCalled();
      expect(errors).toHaveLength(1);
      expect(coordinator.nextWakeAt()).not.toBeNull();
      await worker!.stop();
    } finally {
      await coordinator.stop();
    }
  });

  it("falls back to fallbackSend when no active plugin declares plugin.availability.notify", async () => {
    const db = createFakeDb({
      companyIds: ["company-1"],
      plugins: [
        {
          id: "old-account-id",
          pluginKey: "paperclip-cloud.plugin-account",
          status: "ready",
          manifestJson: { capabilities: ["ui.sidebar.register"] },
        },
      ],
    });
    const wm = createFakeWorkerManager({
      running: new Set(["old-account-id"]),
      supportedMethods: new Map([["old-account-id", []]]),
    });
    const fallbackSend = vi.fn(async () => {});
    mockDeliverAvailable.mockImplementation(async (_db, _companyId, send) => {
      await send(sampleNotice);
    });

    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: (err) => errors.push(err),
    });

    try {
      const worker = registerPluginAvailabilityDelivery(db, coordinator, () => true, {
        pluginWorkerManager: wm.manager,
        fallbackSend,
      });
      await worker!.ready;

      expect(errors).toEqual([]);
      expect(wm.callSpy).not.toHaveBeenCalled();
      expect(fallbackSend).toHaveBeenCalledTimes(1);
      expect(fallbackSend).toHaveBeenCalledWith(sampleNotice, expect.any(AbortSignal));
      await worker!.stop();
    } finally {
      await coordinator.stop();
    }
  });

  it("checks plugin availability dynamically on each run and wakes when a notifier plugin activates after startup", async () => {
    const state = {
      companyIds: ["company-1"],
      plugins: [] as FakePluginRow[],
    };
    const db = createFakeDb(state);
    const wm = createFakeWorkerManager();

    let delivered = false;
    mockDeliverAvailable.mockImplementation(async (_db, _companyId, send) => {
      await send(sampleNotice);
      delivered = true;
      state.companyIds = [];
    });

    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: (err) => errors.push(err),
    });

    try {
      const worker = registerPluginAvailabilityDelivery(db, coordinator, () => true, {
        pluginWorkerManager: wm.manager,
        fallbackSend: null,
        retryMs: 5,
      });
      await worker!.ready;

      // Initial startup pass: no notifier plugin yet and no fallback -> no error, still pending.
      expect(errors).toEqual([]);
      expect(wm.callSpy).not.toHaveBeenCalled();
      expect(delivered).toBe(false);

      // Plugin activates right after startup.
      state.plugins.push({
        id: "late-notifier-id",
        pluginKey: "custom.notifier",
        status: "ready",
        manifestJson: { capabilities: ["plugin.availability.notify"] },
      });
      wm.running.add("late-notifier-id");
      wm.supportedMethods.set("late-notifier-id", ["notifyPluginAvailability"]);
      wm.emitReady("late-notifier-id");

      await vi.waitFor(() => {
        expect(delivered).toBe(true);
      });
      expect(errors).toEqual([]);
      expect(wm.callSpy).toHaveBeenCalledTimes(1);
      expect(wm.callSpy).toHaveBeenCalledWith(
        "late-notifier-id",
        "notifyPluginAvailability",
        { ...sampleNotice, companyId: "company-1" },
        20_000,
      );
      await worker!.stop();
    } finally {
      await coordinator.stop();
    }
  });

  it("registerCloudPluginNotifications skips HTTP request when a notifier plugin is active", async () => {
    const db = createFakeDb({
      companyIds: ["company-1"],
      plugins: [
        {
          id: "plugin-account-id",
          pluginKey: "paperclip-cloud.plugin-account",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
      ],
    });
    const wm = createFakeWorkerManager({
      running: new Set(["plugin-account-id"]),
      supportedMethods: new Map([["plugin-account-id", ["notifyPluginAvailability"]]]),
    });
    const request = vi.fn(async () => new Response(null, { status: 202 }));
    mockDeliverAvailable.mockImplementation(async (_db, _companyId, send) => {
      await send(sampleNotice);
    });

    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: () => {},
    });

    try {
      const worker = registerCloudPluginNotifications(
        db,
        coordinator,
        () => true,
        {
          PAPERCLIP_AUTH_SECRET: "fixture-secret",
          PAPERCLIP_PRIMARY_HOST: "alpha.paperclip.test",
          PAPERCLIP_CLOUD_API_ORIGIN: "https://harness.example.test",
          PAPERCLIP_MANAGED_CONFIG: "1",
        },
        request as unknown as typeof fetch,
        { pluginWorkerManager: wm.manager },
      );
      expect(worker).toBeDefined();
      await worker!.ready;

      expect(wm.callSpy).toHaveBeenCalledTimes(1);
      expect(request).not.toHaveBeenCalled();
      await worker!.stop();
    } finally {
      await coordinator.stop();
    }
  });

  it("findAvailabilityNotifierPlugin ignores plugins that lack capability, readiness, running status, or method support", async () => {
    const db = createFakeDb({
      companyIds: [],
      plugins: [
        {
          id: "p-disabled",
          pluginKey: "a-disabled",
          status: "disabled",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
        {
          id: "p-no-cap",
          pluginKey: "b-no-cap",
          status: "ready",
          manifestJson: { capabilities: ["ui.sidebar.register"] },
        },
        {
          id: "p-stopped",
          pluginKey: "c-stopped",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
        {
          id: "p-no-method",
          pluginKey: "d-no-method",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
        {
          id: "p-good",
          pluginKey: "e-good",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
      ],
    });
    const wm = createFakeWorkerManager({
      running: new Set(["p-disabled", "p-no-cap", "p-no-method", "p-good"]),
      supportedMethods: new Map([
        ["p-disabled", ["notifyPluginAvailability"]],
        ["p-no-cap", ["notifyPluginAvailability"]],
        ["p-stopped", ["notifyPluginAvailability"]],
        ["p-no-method", ["health"]],
        ["p-good", ["notifyPluginAvailability"]],
      ]),
    });

    await expect(findAvailabilityNotifierPlugin(db, wm.manager)).resolves.toEqual({
      id: "p-good",
      pluginKey: "e-good",
    });
  });
});

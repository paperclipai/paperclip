import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  pluginAvailabilityNotifications,
  pluginCompanySettings,
  pluginConfig,
  plugins,
  type Db,
} from "@paperclipai/db";
import { installDatabaseWorkSignals } from "@paperclipai/db/work-signals";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "../services/bundled-plugins.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { distributionBundleDigest } from "../services/distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "../services/managed-config.js";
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
import { pluginRegistryService } from "../services/plugin-registry.js";

interface FakePluginRow {
  id: string;
  pluginKey: string;
  status: string;
  manifestJson: { capabilities?: string[] };
}

interface FakePluginConfigRow {
  id?: string;
  pluginId: string;
  companyId: string;
}

interface FakePluginCompanySettingsRow {
  id?: string;
  pluginId: string;
  companyId: string;
  enabled: boolean;
}

function extractValueFromSql(node: unknown, column: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const chunks = (node as { queryChunks?: unknown[] }).queryChunks;
  if (!Array.isArray(chunks)) return undefined;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (chunk === column) {
      for (let j = i + 1; j < chunks.length; j++) {
        const next = chunks[j];
        if (next && typeof next === "object" && "value" in next && typeof (next as { value: unknown }).value === "string") {
          return (next as { value: string }).value;
        }
      }
    }
    const nested = extractValueFromSql(chunk, column);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function createFakeDb(state: {
  companyIds: string[];
  plugins: FakePluginRow[];
  pluginConfigs?: FakePluginConfigRow[];
  pluginCompanySettings?: FakePluginCompanySettingsRow[];
}): Db {
  const createSurface = () => {
    const surface = {
      transaction: async <T>(cb: (tx: unknown) => Promise<T>) => cb(createSurface()),
      execute: async () => [{ xid: "1" }],
      selectDistinct: () => ({
        from: (table: unknown) => ({
          where: async () =>
            table === pluginAvailabilityNotifications
              ? state.companyIds.map((id) => ({ id }))
              : [],
        }),
      }),
      select: () => ({
        from: (table: unknown) => {
          let configCompanyId: string | undefined;
          let settingsCompanyId: string | undefined;
          const query = {
            leftJoin: (joinTable: unknown, onCondition: unknown) => {
              if (joinTable === pluginConfig) {
                configCompanyId = extractValueFromSql(onCondition, pluginConfig.companyId);
              } else if (joinTable === pluginCompanySettings) {
                settingsCompanyId = extractValueFromSql(onCondition, pluginCompanySettings.companyId);
              }
              return query;
            },
            where: (condition: unknown) => {
              const resolveRows = async () => {
                if (table === pluginCompanySettings) {
                  const pluginId = extractValueFromSql(condition, pluginCompanySettings.pluginId);
                  const companyId = extractValueFromSql(condition, pluginCompanySettings.companyId);
                  const settings = state.pluginCompanySettings ?? [];
                  return settings
                    .filter(
                      (row) =>
                        (pluginId === undefined || row.pluginId === pluginId) &&
                        (companyId === undefined || row.companyId === companyId),
                    )
                    .map((row) => ({
                      id: row.id ?? `settings:${row.pluginId}:${row.companyId}`,
                      pluginId: row.pluginId,
                      companyId: row.companyId,
                      enabled: row.enabled,
                      settingsJson: {},
                      lastError: null,
                    }));
                }
                if (table !== plugins) return [];
                const pluginId = extractValueFromSql(condition, plugins.id);
                if (pluginId !== undefined && configCompanyId === undefined && settingsCompanyId === undefined) {
                  return state.plugins.filter((row) => row.id === pluginId);
                }
                const configs = state.pluginConfigs ?? [];
                const settings = state.pluginCompanySettings ?? [];
                return state.plugins
                  .filter((row) => row.status === "ready")
                  .map((row) => {
                    const cfg = configCompanyId
                      ? configs.find((c) => c.pluginId === row.id && c.companyId === configCompanyId)
                      : undefined;
                    const setting = settingsCompanyId
                      ? settings.find((s) => s.pluginId === row.id && s.companyId === settingsCompanyId)
                      : undefined;
                    return {
                      id: row.id,
                      pluginKey: row.pluginKey,
                      manifestJson: row.manifestJson,
                      configId: cfg ? (cfg.id ?? `cfg:${cfg.pluginId}:${cfg.companyId}`) : null,
                      companyEnabled: setting ? setting.enabled : null,
                    };
                  })
                  .filter((row) => row.companyEnabled !== false)
                  .sort((a, b) => a.pluginKey.localeCompare(b.pluginKey) || a.id.localeCompare(b.id));
              };
              return {
                orderBy: resolveRows,
                then: (
                  onFulfilled?: (value: unknown[]) => unknown,
                  onRejected?: (reason: unknown) => unknown,
                ) => resolveRows().then(onFulfilled, onRejected),
              };
            },
          };
          return query;
        },
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: (condition: unknown) => ({
            returning: async () => {
              if (table !== pluginCompanySettings) return [];
              const targetId = extractValueFromSql(condition, pluginCompanySettings.id);
              const settings = (state.pluginCompanySettings ??= []);
              const row = settings.find(
                (entry) => (entry.id ?? `settings:${entry.pluginId}:${entry.companyId}`) === targetId,
              );
              if (!row) return [];
              if (typeof values.enabled === "boolean") {
                row.enabled = values.enabled;
              }
              return [
                {
                  id: row.id ?? `settings:${row.pluginId}:${row.companyId}`,
                  pluginId: row.pluginId,
                  companyId: row.companyId,
                  enabled: row.enabled,
                  settingsJson: values.settingsJson ?? {},
                  lastError: values.lastError ?? null,
                },
              ];
            },
          }),
        }),
      }),
      insert: (table: unknown) => ({
        values: (values: Record<string, unknown>) => ({
          returning: async () => {
            if (table !== pluginCompanySettings) return [];
            const settings = (state.pluginCompanySettings ??= []);
            const row: FakePluginCompanySettingsRow = {
              id: `settings:${String(values.pluginId)}:${String(values.companyId)}`,
              pluginId: String(values.pluginId),
              companyId: String(values.companyId),
              enabled: values.enabled !== false,
            };
            settings.push(row);
            return [
              {
                ...row,
                settingsJson: values.settingsJson ?? {},
                lastError: values.lastError ?? null,
              },
            ];
          },
        }),
      }),
    };
    return surface;
  };
  return installDatabaseWorkSignals(createSurface()) as unknown as Db;
}

function createFakeWorkerManager(options?: {
  running?: Set<string>;
  supportedMethods?: Map<string, string[]>;
  callHandler?: (pluginId: string, method: string, params: unknown, timeoutMs?: number) => Promise<unknown>;
}) {
  const running = options?.running ?? new Set<string>();
  const supportedMethods = options?.supportedMethods ?? new Map<string, string[]>();
  const readyListeners = new Set<(pluginId: string) => void>();
  const configAppliedListeners = new Set<() => void>();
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
    onConfigApplied: vi.fn((listener: () => void) => {
      configAppliedListeners.add(listener);
      return () => {
        configAppliedListeners.delete(listener);
      };
    }),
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
    emitConfigApplied: () => {
      for (const listener of configAppliedListeners) listener();
    },
    listenerCount: () => readyListeners.size,
    configAppliedListenerCount: () => configAppliedListeners.size,
  };
}

async function createDistributionCatalogRoot(key: string, pluginKey: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "plugin-availability-managed-"));
  const directory = path.join(root, "distribution", key);
  await mkdir(path.join(directory, "dist"), { recursive: true });
  await writeFile(
    path.join(directory, "package.json"),
    JSON.stringify({
      version: "1.0.0",
      paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" },
    }),
  );
  await writeFile(path.join(directory, "dist/manifest.js"), "export default {};");
  await writeFile(path.join(directory, "dist/worker.js"), "export {};");
  await writeFile(
    path.join(root, "distribution/catalog.json"),
    JSON.stringify({
      schemaVersion: 1,
      plugins: [
        {
          key,
          pluginKey,
          version: "1.0.0",
          directory: key,
          digest: distributionBundleDigest(directory),
        },
      ],
    }),
  );
  return root;
}

describe("plugin availability delivery", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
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
      pluginConfigs: [{ pluginId: "plugin-account-id", companyId: "company-1" }],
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
      expect(wm.configAppliedListenerCount()).toBe(0);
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
      pluginConfigs: [{ pluginId: "plugin-account-id", companyId: "company-1" }],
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
      pluginConfigs: [{ pluginId: "plugin-account-id", companyId: "company-1" }],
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
      pluginConfigs: [{ pluginId: "old-account-id", companyId: "company-1" }],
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

  it("does not send requester data to a plugin explicitly disabled for company B while delivering for company A", async () => {
    const noticeA = {
      issueId: "11111111-1111-1111-1111-111111111111",
      pluginName: "Slack",
      email: "company-a@example.test",
    };
    const noticeB = {
      issueId: "22222222-2222-2222-2222-222222222222",
      pluginName: "Linear",
      email: "company-b@example.test",
    };
    const db = createFakeDb({
      companyIds: ["company-a", "company-b"],
      plugins: [
        {
          id: "notifier-1",
          pluginKey: "custom.notifier",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
      ],
      pluginConfigs: [
        { pluginId: "notifier-1", companyId: "company-a" },
        { pluginId: "notifier-1", companyId: "company-b" },
      ],
      pluginCompanySettings: [
        { pluginId: "notifier-1", companyId: "company-a", enabled: true },
        { pluginId: "notifier-1", companyId: "company-b", enabled: false },
      ],
    });
    const wm = createFakeWorkerManager({
      running: new Set(["notifier-1"]),
      supportedMethods: new Map([["notifier-1", ["notifyPluginAvailability"]]]),
    });
    const fallbackSend = vi.fn(async () => {});
    mockDeliverAvailable.mockImplementation(async (_db, companyId, send) => {
      await send(companyId === "company-a" ? noticeA : noticeB);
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
      expect(wm.callSpy).toHaveBeenCalledTimes(1);
      expect(wm.callSpy).toHaveBeenCalledWith(
        "notifier-1",
        "notifyPluginAvailability",
        { ...noticeA, companyId: "company-a" },
        20_000,
      );
      expect(fallbackSend).toHaveBeenCalledTimes(1);
      expect(fallbackSend).toHaveBeenCalledWith(noticeB, expect.any(AbortSignal));
      await worker!.stop();
    } finally {
      await coordinator.stop();
    }
  });

  it("selects another eligible plugin for company B when the first plugin is disabled for company B", async () => {
    const noticeA = {
      issueId: "11111111-1111-1111-1111-111111111111",
      pluginName: "Slack",
      email: "company-a@example.test",
    };
    const noticeB = {
      issueId: "22222222-2222-2222-2222-222222222222",
      pluginName: "Linear",
      email: "company-b@example.test",
    };
    const db = createFakeDb({
      companyIds: ["company-a", "company-b"],
      plugins: [
        {
          id: "notifier-a",
          pluginKey: "a.notifier",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
        {
          id: "notifier-b",
          pluginKey: "b.notifier",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
      ],
      pluginConfigs: [
        { pluginId: "notifier-a", companyId: "company-a" },
        { pluginId: "notifier-a", companyId: "company-b" },
        { pluginId: "notifier-b", companyId: "company-b" },
      ],
      pluginCompanySettings: [
        { pluginId: "notifier-a", companyId: "company-b", enabled: false },
      ],
    });
    const wm = createFakeWorkerManager({
      running: new Set(["notifier-a", "notifier-b"]),
      supportedMethods: new Map([
        ["notifier-a", ["notifyPluginAvailability"]],
        ["notifier-b", ["notifyPluginAvailability"]],
      ]),
    });
    const fallbackSend = vi.fn(async () => {});
    mockDeliverAvailable.mockImplementation(async (_db, companyId, send) => {
      await send(companyId === "company-a" ? noticeA : noticeB);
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
      expect(wm.callSpy).toHaveBeenCalledTimes(2);
      expect(wm.callSpy).toHaveBeenNthCalledWith(
        1,
        "notifier-a",
        "notifyPluginAvailability",
        { ...noticeA, companyId: "company-a" },
        20_000,
      );
      expect(wm.callSpy).toHaveBeenNthCalledWith(
        2,
        "notifier-b",
        "notifyPluginAvailability",
        { ...noticeB, companyId: "company-b" },
        20_000,
      );
      expect(fallbackSend).not.toHaveBeenCalled();
      await worker!.stop();
    } finally {
      await coordinator.stop();
    }
  });

  it("does not send company B's requester email to a plugin configured only for company A", async () => {
    const noticeA = {
      issueId: "11111111-1111-1111-1111-111111111111",
      pluginName: "Slack",
      email: "company-a@example.test",
    };
    const noticeB = {
      issueId: "22222222-2222-2222-2222-222222222222",
      pluginName: "Linear",
      email: "company-b@example.test",
    };
    const db = createFakeDb({
      companyIds: ["company-a", "company-b"],
      plugins: [
        {
          id: "notifier-1",
          pluginKey: "custom.notifier",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
      ],
      pluginConfigs: [{ pluginId: "notifier-1", companyId: "company-a" }],
    });
    const wm = createFakeWorkerManager({
      running: new Set(["notifier-1"]),
      supportedMethods: new Map([["notifier-1", ["notifyPluginAvailability"]]]),
    });
    const fallbackSend = vi.fn(async () => {});
    mockDeliverAvailable.mockImplementation(async (_db, companyId, send) => {
      await send(companyId === "company-a" ? noticeA : noticeB);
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
      expect(wm.callSpy).toHaveBeenCalledTimes(1);
      expect(wm.callSpy).toHaveBeenCalledWith(
        "notifier-1",
        "notifyPluginAvailability",
        { ...noticeA, companyId: "company-a" },
        20_000,
      );
      expect(fallbackSend).toHaveBeenCalledTimes(1);
      expect(fallbackSend).toHaveBeenCalledWith(noticeB, expect.any(AbortSignal));
      await worker!.stop();
    } finally {
      await coordinator.stop();
    }
  });

  it("delivers via a Cloud-managed plugin enabled via PAPERCLIP_MANAGED_CONFIG without a pluginConfig row while honoring per-company disablement and company allowlist", async () => {
    const enabledCompanyId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const disabledCompanyId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const unlistedCompanyId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const root = await createDistributionCatalogRoot("account", "paperclip-cloud.plugin-account");
    try {
      vi.stubEnv(BUNDLED_CATALOG_ROOT_ENV_VAR, root);
      vi.stubEnv(
        MANAGED_CONFIG_ENV_KEY,
        JSON.stringify({
          v: 1,
          mode: "cloud",
          catalogVersion: "1",
          features: {},
          plugins: {
            autoInstall: ["account"],
            enabledCompanies: { account: [enabledCompanyId, disabledCompanyId] },
          },
        }),
      );

      const db = createFakeDb({
        companyIds: [enabledCompanyId, disabledCompanyId, unlistedCompanyId],
        plugins: [
          {
            id: "plugin-account-id",
            pluginKey: "paperclip-cloud.plugin-account",
            status: "ready",
            manifestJson: { capabilities: ["ui.sidebar.register", "plugin.availability.notify"] },
          },
        ],
        pluginCompanySettings: [
          { pluginId: "plugin-account-id", companyId: disabledCompanyId, enabled: false },
        ],
      });
      const wm = createFakeWorkerManager({
        running: new Set(["plugin-account-id"]),
        supportedMethods: new Map([["plugin-account-id", ["notifyPluginAvailability"]]]),
      });
      const fallbackSend = vi.fn(async () => {});
      mockDeliverAvailable.mockImplementation(async (_db, companyId, send) => {
        await send({
          issueId: `issue-${companyId}`,
          pluginName: "Slack",
          email: `${companyId}@example.test`,
        });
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
        expect(wm.callSpy).toHaveBeenCalledTimes(1);
        expect(wm.callSpy).toHaveBeenCalledWith(
          "plugin-account-id",
          "notifyPluginAvailability",
          {
            issueId: `issue-${enabledCompanyId}`,
            pluginName: "Slack",
            email: `${enabledCompanyId}@example.test`,
            companyId: enabledCompanyId,
          },
          20_000,
        );
        expect(fallbackSend).toHaveBeenCalledTimes(2);
        expect(fallbackSend).toHaveBeenNthCalledWith(
          1,
          {
            issueId: `issue-${disabledCompanyId}`,
            pluginName: "Slack",
            email: `${disabledCompanyId}@example.test`,
          },
          expect.any(AbortSignal),
        );
        expect(fallbackSend).toHaveBeenNthCalledWith(
          2,
          {
            issueId: `issue-${unlistedCompanyId}`,
            pluginName: "Slack",
            email: `${unlistedCompanyId}@example.test`,
          },
          expect.any(AbortSignal),
        );
        await worker!.stop();
      } finally {
        await coordinator.stop();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rechecks per-company enablement between notices in a batch and stops sending when disabled mid-batch", async () => {
    const notice1 = {
      issueId: "11111111-1111-1111-1111-111111111111",
      pluginName: "Slack",
      email: "first@example.test",
    };
    const notice2 = {
      issueId: "22222222-2222-2222-2222-222222222222",
      pluginName: "Linear",
      email: "second@example.test",
    };
    const state = {
      companyIds: ["company-1"],
      plugins: [
        {
          id: "notifier-1",
          pluginKey: "custom.notifier",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
      ],
      pluginConfigs: [{ pluginId: "notifier-1", companyId: "company-1" }],
      pluginCompanySettings: [] as FakePluginCompanySettingsRow[],
    };
    const db = createFakeDb(state);
    const wm = createFakeWorkerManager({
      running: new Set(["notifier-1"]),
      supportedMethods: new Map([["notifier-1", ["notifyPluginAvailability"]]]),
      callHandler: async () => {
        // Operator disables plugin for company-1 while notice 1 is delivered.
        state.pluginCompanySettings.push({
          pluginId: "notifier-1",
          companyId: "company-1",
          enabled: false,
        });
        return { accepted: true };
      },
    });
    const fallbackSend = vi.fn(async () => {});
    mockDeliverAvailable.mockImplementation(async (_db, _companyId, send) => {
      await send(notice1);
      await send(notice2);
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
      expect(wm.callSpy).toHaveBeenCalledTimes(1);
      expect(wm.callSpy).toHaveBeenCalledWith(
        "notifier-1",
        "notifyPluginAvailability",
        { ...notice1, companyId: "company-1" },
        20_000,
      );
      expect(fallbackSend).toHaveBeenCalledTimes(1);
      expect(fallbackSend).toHaveBeenCalledWith(notice2, expect.any(AbortSignal));
      await worker!.stop();
    } finally {
      await coordinator.stop();
    }
  });

  it("uses the active transaction handle (not outer db) when rechecking enablement between notices in a batch", async () => {
    const notice1 = {
      issueId: "11111111-1111-1111-1111-111111111111",
      pluginName: "Slack",
      email: "first@example.test",
    };
    const notice2 = {
      issueId: "22222222-2222-2222-2222-222222222222",
      pluginName: "Linear",
      email: "second@example.test",
    };
    const state = {
      companyIds: ["company-1"],
      plugins: [
        {
          id: "notifier-1",
          pluginKey: "custom.notifier",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
      ],
      pluginConfigs: [{ pluginId: "notifier-1", companyId: "company-1" }],
      pluginCompanySettings: [] as FakePluginCompanySettingsRow[],
    };
    const outerDb = createFakeDb(state);
    const txDb = createFakeDb(state);
    let inTransaction = false;
    const originalOuterSelect = outerDb.select.bind(outerDb);
    (outerDb as unknown as { select: typeof outerDb.select }).select = ((...args: Parameters<typeof outerDb.select>) => {
      if (inTransaction) {
        throw new Error("Outer db.select() called while transaction is open (would deadlock max=1 pool)");
      }
      return originalOuterSelect(...args);
    }) as typeof outerDb.select;
    const txSelectSpy = vi.spyOn(txDb, "select");

    const wm = createFakeWorkerManager({
      running: new Set(["notifier-1"]),
      supportedMethods: new Map([["notifier-1", ["notifyPluginAvailability"]]]),
    });
    mockDeliverAvailable.mockImplementation(async (_db, _companyId, send) => {
      for (const notice of [notice1, notice2]) {
        inTransaction = true;
        try {
          await send(notice, txDb);
        } finally {
          inTransaction = false;
        }
      }
    });

    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({
      owner: outerDb,
      canRun: () => true,
      onError: (err) => errors.push(err),
    });

    try {
      const worker = registerPluginAvailabilityDelivery(outerDb, coordinator, () => true, {
        pluginWorkerManager: wm.manager,
        fallbackSend: null,
      });
      await worker!.ready;

      expect(errors).toEqual([]);
      expect(wm.callSpy).toHaveBeenCalledTimes(2);
      expect(txSelectSpy).toHaveBeenCalledTimes(2);
      await worker!.stop();
    } finally {
      await coordinator.stop();
    }
  });

  it("rechecks per-company enablement inside the transaction before the first notice", async () => {
    const pluginCompanySettings: FakePluginCompanySettingsRow[] = [];
    const db = createFakeDb({
      companyIds: ["company-1"],
      plugins: [
        {
          id: "notifier-1",
          pluginKey: "custom.notifier",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
      ],
      pluginConfigs: [{ pluginId: "notifier-1", companyId: "company-1" }],
      pluginCompanySettings,
    });
    const wm = createFakeWorkerManager({
      running: new Set(["notifier-1"]),
      supportedMethods: new Map([["notifier-1", ["notifyPluginAvailability"]]]),
    });
    const fallbackSend = vi.fn(async () => {});
    mockDeliverAvailable.mockImplementation(async (_db, _companyId, send) => {
      // Simulate operator disabling the plugin while waiting to acquire lockSubscription before notice 1.
      pluginCompanySettings.push({ pluginId: "notifier-1", companyId: "company-1", enabled: false });
      await send(sampleNotice, db);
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

  it("leaves notice unsent without retry failure when disabled mid-batch and no fallback exists", async () => {
    const notice1 = {
      issueId: "11111111-1111-1111-1111-111111111111",
      pluginName: "Slack",
      email: "first@example.test",
    };
    const notice2 = {
      issueId: "22222222-2222-2222-2222-222222222222",
      pluginName: "Linear",
      email: "second@example.test",
    };
    const state = {
      companyIds: ["company-1"],
      plugins: [
        {
          id: "notifier-1",
          pluginKey: "custom.notifier",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
      ],
      pluginConfigs: [{ pluginId: "notifier-1", companyId: "company-1" }],
      pluginCompanySettings: [] as FakePluginCompanySettingsRow[],
    };
    const db = createFakeDb(state);
    const wm = createFakeWorkerManager({
      running: new Set(["notifier-1"]),
      supportedMethods: new Map([["notifier-1", ["notifyPluginAvailability"]]]),
      callHandler: async () => {
        state.pluginCompanySettings.push({
          pluginId: "notifier-1",
          companyId: "company-1",
          enabled: false,
        });
        return { accepted: true };
      },
    });
    const markedSent: string[] = [];
    mockDeliverAvailable.mockImplementation(async (_db, _companyId, send) => {
      const batchErrors: unknown[] = [];
      for (const notice of [notice1, notice2]) {
        try {
          await send(notice);
          markedSent.push(notice.issueId);
        } catch (err) {
          batchErrors.push(err);
        }
      }
      if (batchErrors.length) throw new AggregateError(batchErrors, "Plugin availability delivery failed");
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
      });
      await worker!.ready;

      expect(errors).toEqual([]);
      expect(wm.callSpy).toHaveBeenCalledTimes(1);
      expect(markedSent).toEqual([notice1.issueId]);
      expect(coordinator.nextWakeAt()).toBeNull();
      await worker!.stop();
    } finally {
      await coordinator.stop();
    }
  });

  it("checks plugin availability dynamically on each run and wakes when a notifier plugin activates or config is applied after startup", async () => {
    const state = {
      companyIds: ["company-1"],
      plugins: [] as FakePluginRow[],
      pluginConfigs: [] as FakePluginConfigRow[],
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

      // Plugin activates before company configuration exists -> still does not receive company-1's notice.
      state.plugins.push({
        id: "late-notifier-id",
        pluginKey: "custom.notifier",
        status: "ready",
        manifestJson: { capabilities: ["plugin.availability.notify"] },
      });
      wm.running.add("late-notifier-id");
      wm.supportedMethods.set("late-notifier-id", ["notifyPluginAvailability"]);
      wm.emitReady("late-notifier-id");

      await Promise.resolve();
      expect(delivered).toBe(false);
      expect(wm.callSpy).not.toHaveBeenCalled();

      // Operator configures plugin for company-1 and config is applied -> wakes and delivers.
      state.pluginConfigs.push({ pluginId: "late-notifier-id", companyId: "company-1" });
      wm.emitConfigApplied();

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

  it("registerCloudPluginNotifications skips HTTP request when a notifier plugin is enabled for the company", async () => {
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
      pluginConfigs: [{ pluginId: "plugin-account-id", companyId: "company-1" }],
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

  it("findAvailabilityNotifierPlugin enforces capability, readiness, running status, method support, company config/managed allowlist, and company settings", async () => {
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
          id: "p-unconfigured",
          pluginKey: "e-unconfigured",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
        {
          id: "p-company-disabled",
          pluginKey: "f-company-disabled",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
        {
          id: "p-good",
          pluginKey: "g-good",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
      ],
      pluginConfigs: [
        { pluginId: "p-disabled", companyId: "company-1" },
        { pluginId: "p-no-cap", companyId: "company-1" },
        { pluginId: "p-stopped", companyId: "company-1" },
        { pluginId: "p-no-method", companyId: "company-1" },
        { pluginId: "p-unconfigured", companyId: "other-company" },
        { pluginId: "p-company-disabled", companyId: "company-1" },
        { pluginId: "p-good", companyId: "company-1" },
      ],
      pluginCompanySettings: [
        { pluginId: "p-company-disabled", companyId: "company-1", enabled: false },
      ],
    });
    const wm = createFakeWorkerManager({
      running: new Set([
        "p-disabled",
        "p-no-cap",
        "p-no-method",
        "p-unconfigured",
        "p-company-disabled",
        "p-good",
      ]),
      supportedMethods: new Map([
        ["p-disabled", ["notifyPluginAvailability"]],
        ["p-no-cap", ["notifyPluginAvailability"]],
        ["p-stopped", ["notifyPluginAvailability"]],
        ["p-no-method", ["health"]],
        ["p-unconfigured", ["notifyPluginAvailability"]],
        ["p-company-disabled", ["notifyPluginAvailability"]],
        ["p-good", ["notifyPluginAvailability"]],
      ]),
    });

    await expect(findAvailabilityNotifierPlugin(db, "company-1", wm.manager)).resolves.toEqual({
      id: "p-good",
      pluginKey: "g-good",
    });
    await expect(findAvailabilityNotifierPlugin(db, "other-company", wm.manager)).resolves.toEqual({
      id: "p-unconfigured",
      pluginKey: "e-unconfigured",
    });
    await expect(findAvailabilityNotifierPlugin(db, "company-none", wm.manager)).resolves.toBeNull();
  });

  it("wakes delivery and delivers pending notices when a disabled notifier is re-enabled via upsertCompanySettings", async () => {
    const state = {
      companyIds: ["company-1"],
      plugins: [
        {
          id: "notifier-1",
          pluginKey: "custom.notifier",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
      ],
      pluginConfigs: [{ pluginId: "notifier-1", companyId: "company-1" }],
      pluginCompanySettings: [
        { pluginId: "notifier-1", companyId: "company-1", enabled: false },
      ] as FakePluginCompanySettingsRow[],
    };
    const db = createFakeDb(state);
    const wm = createFakeWorkerManager({
      running: new Set(["notifier-1"]),
      supportedMethods: new Map([["notifier-1", ["notifyPluginAvailability"]]]),
    });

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
      });
      await worker!.ready;

      // Disabled notifier and no fallback: skipped with no error and no retry scheduled.
      expect(errors).toEqual([]);
      expect(wm.callSpy).not.toHaveBeenCalled();
      expect(delivered).toBe(false);
      expect(coordinator.nextWakeAt()).toBeNull();

      // Re-enable via pluginRegistryService.upsertCompanySettings (worker is already running,
      // emitting neither onWorkerReady nor onConfigApplied).
      const registry = pluginRegistryService(db);
      await registry.upsertCompanySettings("notifier-1", "company-1", {
        enabled: true,
        settingsJson: {},
      });

      await vi.waitFor(() => {
        expect(delivered).toBe(true);
      });
      expect(errors).toEqual([]);
      expect(wm.callSpy).toHaveBeenCalledTimes(1);
      expect(wm.callSpy).toHaveBeenCalledWith(
        "notifier-1",
        "notifyPluginAvailability",
        { ...sampleNotice, companyId: "company-1" },
        20_000,
      );
      await worker!.stop();
    } finally {
      await coordinator.stop();
    }
  });

  it("allows an operator-managed autoInstall plugin without enabledCompanies while honoring per-company disablement, excluding third-party plugins, and restricting when enabledCompanies is set", async () => {
    const enabledCompanyId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const disabledCompanyId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const unlistedCompanyId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const root = await createDistributionCatalogRoot("account", "paperclip-cloud.plugin-account");
    try {
      vi.stubEnv(BUNDLED_CATALOG_ROOT_ENV_VAR, root);
      const basePlugins: FakePluginRow[] = [
        {
          id: "third-party-id",
          pluginKey: "a.third-party-notifier",
          status: "ready",
          manifestJson: { capabilities: ["plugin.availability.notify"] },
        },
        {
          id: "plugin-account-id",
          pluginKey: "paperclip-cloud.plugin-account",
          status: "ready",
          manifestJson: { capabilities: ["ui.sidebar.register", "plugin.availability.notify"] },
        },
      ];
      const wm = createFakeWorkerManager({
        running: new Set(["third-party-id", "plugin-account-id"]),
        supportedMethods: new Map([
          ["third-party-id", ["notifyPluginAvailability"]],
          ["plugin-account-id", ["notifyPluginAvailability"]],
        ]),
      });

      // 1) autoInstall without enabledCompanies: delivers to enabled companies, honors
      //    pluginCompanySettings.enabled = false, and keeps unconfigured third-party plugins excluded.
      const autoInstallOnlyEnv = {
        [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
        [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
          v: 1,
          mode: "cloud",
          catalogVersion: "1",
          features: {},
          plugins: {
            autoInstall: ["account"],
          },
        }),
      };
      const db = createFakeDb({
        companyIds: [enabledCompanyId, disabledCompanyId],
        plugins: basePlugins,
        pluginCompanySettings: [
          { pluginId: "plugin-account-id", companyId: disabledCompanyId, enabled: false },
        ],
      });

      await expect(
        findAvailabilityNotifierPlugin(db, enabledCompanyId, wm.manager, autoInstallOnlyEnv),
      ).resolves.toEqual({
        id: "plugin-account-id",
        pluginKey: "paperclip-cloud.plugin-account",
      });
      await expect(
        findAvailabilityNotifierPlugin(db, disabledCompanyId, wm.manager, autoInstallOnlyEnv),
      ).resolves.toBeNull();

      // 2) autoInstall WITH narrower enabledCompanies: restricts to listed companies only,
      //    still honoring pluginCompanySettings.enabled = false.
      const restrictedEnv = {
        [BUNDLED_CATALOG_ROOT_ENV_VAR]: root,
        [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
          v: 1,
          mode: "cloud",
          catalogVersion: "1",
          features: {},
          plugins: {
            autoInstall: ["account"],
            enabledCompanies: { account: [enabledCompanyId, disabledCompanyId] },
          },
        }),
      };

      await expect(
        findAvailabilityNotifierPlugin(db, enabledCompanyId, wm.manager, restrictedEnv),
      ).resolves.toEqual({
        id: "plugin-account-id",
        pluginKey: "paperclip-cloud.plugin-account",
      });
      await expect(
        findAvailabilityNotifierPlugin(db, disabledCompanyId, wm.manager, restrictedEnv),
      ).resolves.toBeNull();
      await expect(
        findAvailabilityNotifierPlugin(db, unlistedCompanyId, wm.manager, restrictedEnv),
      ).resolves.toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

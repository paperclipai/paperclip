import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mcpOauthClientChanges as mirrorChanges,
  mcpOauthClientMirrorState as mirrorState,
  mcpOauthClients as mirrorClients,
  mcpOauthDeviceRequests as mirrorDevices,
  mcpOauthGrants as oauthGrants,
  mcpOauthTokens as oauthTokens,
  pluginCompanySettings as pluginCompanySettingsTable,
  plugins as pluginsTable,
  type Db,
} from "@paperclipai/db";
import { installDatabaseWorkSignals } from "@paperclipai/db/work-signals";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "./bundled-plugins.js";
import { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { distributionBundleDigest } from "./distribution-plugin-catalog.js";
import { MANAGED_CONFIG_ENV_KEY } from "./managed-config.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import {
  registerDbPluginWorkerManager,
  unregisterDbPluginWorkerManager,
} from "./plugin-worker-registry.js";
import { mcpClientMirrorGeneration, type McpClientMirrorReceipt, type McpClientMirrorRequest } from "./public-mcp/client-mirror-contract.js";
import { prepareMcpClientMutation } from "./public-mcp/client-mirror-mutations.js";
import { startMcpClientMirrorSync } from "./public-mcp/client-mirror-sync.js";
import type { McpRevocationIndexReceipt, McpRevocationIndexRequest } from "./public-mcp/revocation-index-contract.js";
import { startMcpRevocationIndexSync } from "./public-mcp/revocation-index-sync.js";

const runtimeState = vi.hoisted(() => ({
  identity: null as { stackId: string; claimId: string; canonicalOrigin: string } | null,
}));

vi.mock("./cloud-runtime-identity.js", () => ({
  getCloudRuntimeIdentity: () => runtimeState.identity,
  onCloudRuntimeIdentityChange: () => () => {},
}));

vi.mock("./cloud-stack-jws.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cloud-stack-jws.js")>();
  return {
    ...actual,
    cloudStackAuthConfigFromEnv: () => undefined,
    createCloudStackJwsClient: vi.fn(),
  };
});

vi.mock("./instance-settings.js", () => ({
  instanceSettingsService: () => ({
    getExperimentalReadOnly: async () => ({ enableOpenAiDot: false }),
  }),
}));

const MANAGED_CATALOG_KEY = "cloud-mcp-broker";
const MANAGED_PLUGIN_KEY = "paperclip.cloud-mcp-broker";
const ORIGIN = "https://tenant.example.test";
const STACK_ID = "stack-sync-ready-1";
const CLAIM_ID = "claim-sync-ready-1";
const COMPANY_ID = "11111111-1111-4111-8111-111111111111";

type GrantRow = {
  id: string;
  companyId: string;
  userId: string;
  clientId: string;
  resource: string;
  revokedAt: Date | null;
  revocationRevision: number;
  revocationIndexReceipt: McpRevocationIndexReceipt | null;
};

type MirrorRow = {
  id: string;
  revision: number;
  enabled: boolean;
  remoteResponsibility: boolean;
  receipt: McpClientMirrorReceipt | null;
  deviceCutoverStackId: string | null;
  deviceCutoverAt: Date | null;
};

function createSyncHarness() {
  let xid = 0;
  let queryCount = 0;
  let pluginRows: Array<{ id: string; pluginKey: string; manifestJson: { capabilities?: string[] } }> = [];
  let mirrorRow: MirrorRow | null = null;
  const grantRows: GrantRow[] = [
    {
      id: "grant-1",
      companyId: COMPANY_ID,
      userId: "operator-1",
      clientId: "client-1",
      resource: `${ORIGIN}/mcp/paperclip`,
      revokedAt: null,
      revocationRevision: 0,
      revocationIndexReceipt: null,
    },
  ];

  const db: Record<string, unknown> = {
    execute: async () => [{ xid: String(++xid) }],
    transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({ ...db }),
    insert: (table: unknown) => ({
      values: (value: { id?: string; revision?: number }) => ({
        onConflictDoNothing: async () => {
          queryCount++;
          if (table === mirrorState && !mirrorRow) {
            mirrorRow = {
              id: value.id ?? "public",
              revision: value.revision ?? 0,
              enabled: true,
              remoteResponsibility: false,
              receipt: null,
              deviceCutoverStackId: null,
              deviceCutoverAt: null,
            };
          }
          return [];
        },
      }),
    }),
    select: (fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        if (table === pluginsTable) {
          return {
            where: () => ({
              orderBy: async () => {
                queryCount++;
                return pluginRows;
              },
            }),
          };
        }
        if (table === pluginCompanySettingsTable) {
          return {
            where: async () => {
              queryCount++;
              return [];
            },
          };
        }
        if (table === mirrorClients) {
          return Object.assign(Promise.resolve([{ total: 0 }]), {
            where: () => ({ orderBy: () => ({ limit: async () => { queryCount++; return []; } }) }),
          });
        }
        if (table === mirrorChanges) {
          return {
            where: () =>
              Object.assign(Promise.resolve([{ total: 0 }]), {
                orderBy: () => ({ limit: async () => { queryCount++; return []; } }),
              }),
            leftJoin: () => ({
              where: () => ({ orderBy: () => ({ limit: async () => { queryCount++; return []; } }) }),
            }),
          };
        }
        if (table === mirrorDevices) {
          return { where: () => ({ orderBy: () => ({ limit: async () => { queryCount++; return []; } }) }) };
        }
        if (table === oauthGrants) {
          return {
            where: () => ({
              limit: async () => {
                queryCount++;
                return grantRows.some((row) => row.revokedAt === null) ? [{ id: grantRows[0]!.id }] : [];
              },
              orderBy: () => ({
                limit: async () => {
                  queryCount++;
                  return grantRows
                    .filter((row) => row.revokedAt === null && row.revocationIndexReceipt?.revision !== row.revocationRevision)
                    .map((grant) => ({ grant: structuredClone(grant) }));
                },
              }),
            }),
          };
        }
        if (table === oauthTokens) {
          return { where: () => ({ orderBy: () => ({ limit: async () => { queryCount++; return []; } }) }) };
        }
        return {
          where: () => {
            const runSelect = async () => {
              queryCount++;
              if (!mirrorRow) return [];
              if (fields && "revision" in fields) return [{ revision: mirrorRow.revision }];
              return [structuredClone(mirrorRow)];
            };
            return {
              then: (onFulfilled?: (v: unknown[]) => unknown, onRejected?: (r: unknown) => unknown) =>
                runSelect().then(onFulfilled, onRejected),
              for: () => runSelect(),
            };
          },
          leftJoin: () => ({
            where: () => ({ orderBy: () => ({ limit: async () => { queryCount++; return []; } }) }),
          }),
        };
      },
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: () => {
          const runUpdate = async () => {
            queryCount++;
            if (table === mirrorState && mirrorRow) {
              if ("revision" in values) mirrorRow.revision += 1;
              if ("enabled" in values && typeof values.enabled === "boolean") mirrorRow.enabled = values.enabled;
              if ("remoteResponsibility" in values && typeof values.remoteResponsibility === "boolean") {
                mirrorRow.remoteResponsibility = values.remoteResponsibility;
              }
              if ("receipt" in values) mirrorRow.receipt = (values.receipt ?? null) as McpClientMirrorReceipt | null;
              if ("deviceCutoverStackId" in values) mirrorRow.deviceCutoverStackId = (values.deviceCutoverStackId ?? null) as string | null;
              if ("deviceCutoverAt" in values) mirrorRow.deviceCutoverAt = values.deviceCutoverAt instanceof Date ? values.deviceCutoverAt : new Date();
              return [{ id: mirrorRow.id, revision: mirrorRow.revision }];
            }
            if (table === oauthGrants && values.revocationIndexReceipt) {
              const receipt = values.revocationIndexReceipt as McpRevocationIndexReceipt;
              const target = grantRows.find((row) =>
                row.revocationRevision === receipt.revision
                && row.revocationIndexReceipt?.revision !== row.revocationRevision,
              );
              if (target) target.revocationIndexReceipt = receipt;
            }
            return [];
          };
          return {
            then: (onFulfilled?: (v: unknown[]) => unknown, onRejected?: (r: unknown) => unknown) =>
              runUpdate().then(onFulfilled, onRejected),
            returning: () => runUpdate(),
          };
        },
      }),
    }),
    delete: () => ({ where: async () => { queryCount++; return []; } }),
  };

  installDatabaseWorkSignals(
    db as unknown as { transaction: (...args: unknown[]) => Promise<unknown>; execute: (...args: unknown[]) => Promise<unknown> },
  );

  return {
    db: db as unknown as Db,
    grantRows,
    setPluginRows(rows: typeof pluginRows) {
      pluginRows = rows;
    },
    getMirrorRow: () => (mirrorRow ? structuredClone(mirrorRow) : null),
    getQueryCount: () => queryCount,
    addGrant(id: string) {
      grantRows.push({
        id,
        companyId: COMPANY_ID,
        userId: "operator-1",
        clientId: "client-1",
        resource: `${ORIGIN}/mcp/paperclip`,
        revokedAt: null,
        revocationRevision: 0,
        revocationIndexReceipt: null,
      });
    },
  };
}

function createInteractiveWorkerManager(
  callImpl: (pluginId: string, method: string, params: unknown) => Promise<unknown>,
) {
  const workers = new Map<
    string,
    { pluginId: string; processToken: symbol; supportedMethods: string[]; manifest: { id: string; capabilities: string[] } }
  >();
  const workerReadyListeners = new Set<(pluginId: string) => void>();
  const configAppliedListeners = new Set<() => void>();
  const call = vi.fn(callImpl);

  const manager = {
    isRunning: (pluginId: string) => workers.has(pluginId),
    getWorker: (pluginId: string) => workers.get(pluginId),
    listRunningWorkers: () => [...workers.values()],
    call,
    onWorkerReady: (listener: (pluginId: string) => void) => {
      workerReadyListeners.add(listener);
      return () => {
        workerReadyListeners.delete(listener);
      };
    },
    onConfigApplied: (listener: () => void) => {
      configAppliedListeners.add(listener);
      return () => {
        configAppliedListeners.delete(listener);
      };
    },
  } as unknown as PluginWorkerManager;

  return {
    manager,
    call,
    workers,
    workerReadyListeners,
    configAppliedListeners,
    emitWorkerReady(pluginId: string) {
      for (const listener of [...workerReadyListeners]) listener(pluginId);
    },
    emitConfigApplied() {
      for (const listener of [...configAppliedListeners]) listener();
    },
  };
}

function mirrorReceiptResponse(serialized: string) {
  const req = JSON.parse(serialized) as McpClientMirrorRequest;
  if (req.operation === "begin") {
    return { mcpClientMirror: { complete: false, nextSequence: 0, receivedRecords: 0, nextDeviceSequence: 0 } };
  }
  const receipt: McpClientMirrorReceipt = {
    version: 1,
    instanceId: req.instanceId,
    origin: req.origin,
    revision: req.revision,
    enabled: true,
    frontDoor: "tenant-personal-v1",
    ...(req.deviceStatus ? { deviceStatus: req.deviceStatus } : {}),
    generation: "",
  };
  receipt.generation = mcpClientMirrorGeneration(receipt);
  return { mcpClientMirror: { complete: true, receipt } };
}

function revocationResponse(serialized: string) {
  const req = JSON.parse(serialized) as McpRevocationIndexRequest;
  if (req.operation !== "complete") {
    return { mcpRevocationIndex: { complete: false, baseRevision: -1 } };
  }
  return {
    mcpRevocationIndex: {
      complete: true,
      receipt: {
        version: 1,
        authorityId: req.authorityId,
        keyId: req.keyId,
        revision: req.revision,
        generation: createHash("sha256").update(`${req.authorityId}:${req.revision}`).digest("hex"),
      },
    },
  };
}

describe("MCP sync workers broker plugin readiness, recovery, and sleep-safe settlement", () => {
  let root: string;

  async function writeManagedDistributionPlugin(key: string, pluginKey: string) {
    const directory = path.join(root, "distribution", key);
    await mkdir(path.join(directory, "dist"), { recursive: true });
    await writeFile(
      path.join(directory, "package.json"),
      JSON.stringify({ version: "1.0.0", paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" } }),
    );
    await writeFile(path.join(directory, "dist/manifest.js"), "export default {};");
    await writeFile(path.join(directory, "dist/worker.js"), "export {};");
    await writeFile(
      path.join(root, "distribution/catalog.json"),
      JSON.stringify({
        schemaVersion: 1,
        plugins: [{ key, pluginKey, version: "1.0.0", directory: key, digest: distributionBundleDigest(directory) }],
      }),
    );
  }

  function stubManagedEnv() {
    vi.stubEnv(BUNDLED_CATALOG_ROOT_ENV_VAR, root);
    vi.stubEnv(
      MANAGED_CONFIG_ENV_KEY,
      JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: { autoInstall: [MANAGED_CATALOG_KEY] },
      }),
    );
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "mcp-broker-sync-ready-"));
    await writeManagedDistributionPlugin(MANAGED_CATALOG_KEY, MANAGED_PLUGIN_KEY);
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", Buffer.alloc(32, 7).toString("base64"));
    runtimeState.identity = { stackId: STACK_ID, claimId: CLAIM_ID, canonicalOrigin: ORIGIN };
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    runtimeState.identity = null;
    await rm(root, { recursive: true, force: true });
  });

  it("defers startup sync until the broker plugin becomes ready, ignores unrelated plugins, and publishes immediately on ready", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    stubManagedEnv();

    const harness = createSyncHarness();
    const mirrorPublishes: McpClientMirrorRequest[] = [];
    const revocationPublishes: McpRevocationIndexRequest[] = [];
    const wm = createInteractiveWorkerManager(async (_pluginId, method, params) => {
      if (method === "getMcpBrokerIdentity") {
        return { configured: true, instanceId: "inst-plugin-boot", environment: "test" };
      }
      if (method === "syncMcpClientMirror") {
        const serialized = (params as { serialized: string }).serialized;
        mirrorPublishes.push(JSON.parse(serialized) as McpClientMirrorRequest);
        return mirrorReceiptResponse(serialized);
      }
      if (method === "syncMcpRevocationIndex") {
        const serialized = (params as { serialized: string }).serialized;
        revocationPublishes.push(JSON.parse(serialized) as McpRevocationIndexRequest);
        return revocationResponse(serialized);
      }
      return null;
    });

    const errors: unknown[] = [];
    registerDbPluginWorkerManager(harness.db, wm.manager);
    const coordinator = createDeliveryWorkCoordinator({
      owner: harness.db,
      canRun: () => true,
      onError: (err) => {
        errors.push(err);
      },
    });
    try {
      const { worker: mirrorWorker } = startMcpClientMirrorSync(harness.db, coordinator, ORIGIN);
      const revocationWorker = startMcpRevocationIndexSync(harness.db, coordinator);
      await Promise.all([mirrorWorker.ready, revocationWorker.ready]);

      // Neither sync published yet, and neither busy-loops while waiting for the broker plugin.
      expect(mirrorPublishes).toEqual([]);
      expect(revocationPublishes).toEqual([]);
      expect(coordinator.nextWakeAt()).toBeNull();
      expect(wm.workerReadyListeners.size).toBe(2);
      expect(wm.configAppliedListeners.size).toBe(2);

      const queriesWhileWaiting = harness.getQueryCount();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(harness.getQueryCount()).toBe(queriesWhileWaiting);
      expect(coordinator.nextWakeAt()).toBeNull();

      // An untrusted or unrelated plugin becoming ready must not wake MCP sync workers.
      wm.workers.set("plugin-unrelated", {
        pluginId: "plugin-unrelated",
        processToken: Symbol("other"),
        supportedMethods: ["health"],
        manifest: { id: "thirdparty.unrelated", capabilities: [] },
      });
      wm.emitWorkerReady("plugin-unrelated");
      await vi.advanceTimersByTimeAsync(0);
      expect(harness.getQueryCount()).toBe(queriesWhileWaiting);

      // Now the operator-trusted broker plugin finishes starting and emits onWorkerReady.
      harness.setPluginRows([
        {
          id: "plugin-managed",
          pluginKey: MANAGED_PLUGIN_KEY,
          manifestJson: { capabilities: ["mcp.broker.provide"] },
        },
      ]);
      wm.workers.set("plugin-managed", {
        pluginId: "plugin-managed",
        processToken: Symbol("broker-1"),
        supportedMethods: ["getMcpBrokerIdentity", "syncMcpClientMirror", "syncMcpRevocationIndex"],
        manifest: { id: MANAGED_PLUGIN_KEY, capabilities: ["mcp.broker.provide"] },
      });
      wm.emitWorkerReady("plugin-managed");
      await vi.advanceTimersByTimeAsync(0);

      expect(harness.getMirrorRow()?.receipt?.instanceId).toBe("inst-plugin-boot");
      expect(harness.grantRows[0]!.revocationIndexReceipt?.revision).toBe(0);
      expect(mirrorPublishes.some((r) => r.operation === "complete")).toBe(true);
      expect(revocationPublishes.some((r) => r.operation === "complete")).toBe(true);
      expect(coordinator.nextWakeAt()).toBeNull();

      // Settled and quiet after initial sync completes.
      const queriesAfterPublish = harness.getQueryCount();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(harness.getQueryCount()).toBe(queriesAfterPublish);
      expect(errors).toEqual([]);
    } finally {
      await coordinator.stop();
      unregisterDbPluginWorkerManager(harness.db);
    }
    expect(wm.workerReadyListeners.size).toBe(0);
    expect(wm.configAppliedListeners.size).toBe(0);
  });

  it("wakes and publishes pending mutations after plugin crash/restart and config-applied transitions", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    stubManagedEnv();

    const harness = createSyncHarness();
    harness.setPluginRows([
      {
        id: "plugin-managed",
        pluginKey: MANAGED_PLUGIN_KEY,
        manifestJson: { capabilities: ["mcp.broker.provide"] },
      },
    ]);

    let configured = false;
    const wm = createInteractiveWorkerManager(async (_pluginId, method, params) => {
      if (method === "getMcpBrokerIdentity") {
        return configured
          ? { configured: true, instanceId: "inst-plugin-rec", environment: "test" }
          : { configured: false };
      }
      if (method === "syncMcpClientMirror") {
        return mirrorReceiptResponse((params as { serialized: string }).serialized);
      }
      if (method === "syncMcpRevocationIndex") {
        return revocationResponse((params as { serialized: string }).serialized);
      }
      return null;
    });
    wm.workers.set("plugin-managed", {
      pluginId: "plugin-managed",
      processToken: Symbol("broker-v1"),
      supportedMethods: ["getMcpBrokerIdentity", "syncMcpClientMirror", "syncMcpRevocationIndex"],
      manifest: { id: MANAGED_PLUGIN_KEY, capabilities: ["mcp.broker.provide"] },
    });

    const errors: unknown[] = [];
    registerDbPluginWorkerManager(harness.db, wm.manager);
    const coordinator = createDeliveryWorkCoordinator({
      owner: harness.db,
      canRun: () => true,
      onError: (err) => {
        errors.push(err);
      },
    });
    try {
      const { worker: mirrorWorker } = startMcpClientMirrorSync(harness.db, coordinator, ORIGIN);
      const revocationWorker = startMcpRevocationIndexSync(harness.db, coordinator);
      await Promise.all([mirrorWorker.ready, revocationWorker.ready]);

      // Initially unconfigured: settles quietly with cached configured=false.
      expect(harness.getMirrorRow()).toBeNull();
      expect(harness.grantRows[0]!.revocationIndexReceipt).toBeNull();
      expect(coordinator.nextWakeAt()).toBeNull();

      // Config is saved -> onConfigApplied invalidates the cached configured=false and wakes both workers.
      configured = true;
      wm.emitConfigApplied();
      await vi.advanceTimersByTimeAsync(0);
      expect(harness.getMirrorRow()?.receipt?.revision).toBe(0);
      expect(harness.grantRows[0]!.revocationIndexReceipt?.revision).toBe(0);
      expect(coordinator.nextWakeAt()).toBeNull();

      // Broker worker crashes / restarts: mutations arrive while worker is down.
      wm.workers.delete("plugin-managed");
      await harness.db.transaction(async (tx) => {
        await prepareMcpClientMutation(tx as unknown as Db);
      });
      harness.addGrant("grant-2");
      await harness.db.transaction(async (tx) => {
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.mcpRevocationIndex, "grant-2");
      });
      await vi.advanceTimersByTimeAsync(0);

      // Mutations are deferred without busy-looping while broker is stopped.
      expect(harness.getMirrorRow()?.revision).toBe(1);
      expect(harness.getMirrorRow()?.receipt?.revision).toBe(0);
      expect(harness.grantRows[1]!.revocationIndexReceipt).toBeNull();
      expect(coordinator.nextWakeAt()).toBeNull();

      // Broker worker recovers with a new processToken and emits onWorkerReady.
      wm.workers.set("plugin-managed", {
        pluginId: "plugin-managed",
        processToken: Symbol("broker-v2"),
        supportedMethods: ["getMcpBrokerIdentity", "syncMcpClientMirror", "syncMcpRevocationIndex"],
        manifest: { id: MANAGED_PLUGIN_KEY, capabilities: ["mcp.broker.provide"] },
      });
      wm.emitWorkerReady("plugin-managed");
      await vi.advanceTimersByTimeAsync(0);

      expect(harness.getMirrorRow()?.receipt?.revision).toBe(1);
      expect(harness.grantRows[1]!.revocationIndexReceipt?.revision).toBe(0);
      expect(coordinator.nextWakeAt()).toBeNull();
      expect(errors).toEqual([]);
    } finally {
      await coordinator.stop();
      unregisterDbPluginWorkerManager(harness.db);
    }
    expect(wm.workerReadyListeners.size).toBe(0);
    expect(wm.configAppliedListeners.size).toBe(0);
  });

  it("settles cleanly without busy-looping on self-hosted or unconfigured instances with no connector and no broker plugin", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    // 1. Self-hosted (no cloud runtime identity): zero DB queries, zero timers.
    runtimeState.identity = null;
    const selfHosted = createSyncHarness();
    const selfHostedCoordinator = createDeliveryWorkCoordinator({
      owner: selfHosted.db,
      canRun: () => true,
      onError: (err) => {
        throw err;
      },
    });
    try {
      const { worker: mirrorWorker } = startMcpClientMirrorSync(selfHosted.db, selfHostedCoordinator, ORIGIN);
      const revocationWorker = startMcpRevocationIndexSync(selfHosted.db, selfHostedCoordinator);
      await Promise.all([mirrorWorker.ready, revocationWorker.ready]);
      expect(selfHosted.getQueryCount()).toBe(0);
      expect(selfHostedCoordinator.nextWakeAt()).toBeNull();
      await vi.advanceTimersByTimeAsync(1_800_000);
      expect(selfHosted.getQueryCount()).toBe(0);
      expect(selfHostedCoordinator.nextWakeAt()).toBeNull();
    } finally {
      await selfHostedCoordinator.stop();
    }

    // 2. Managed runtime identity present, but neither legacy env connector nor broker plugin exists.
    runtimeState.identity = { stackId: STACK_ID, claimId: CLAIM_ID, canonicalOrigin: ORIGIN };
    const unconfigured = createSyncHarness();
    const unconfiguredCoordinator = createDeliveryWorkCoordinator({
      owner: unconfigured.db,
      canRun: () => true,
      onError: (err) => {
        throw err;
      },
    });
    try {
      const { worker: mirrorWorker } = startMcpClientMirrorSync(unconfigured.db, unconfiguredCoordinator, ORIGIN);
      const revocationWorker = startMcpRevocationIndexSync(unconfigured.db, unconfiguredCoordinator);
      await Promise.all([mirrorWorker.ready, revocationWorker.ready]);
      expect(unconfiguredCoordinator.nextWakeAt()).toBeNull();
      const queriesAfterBoot = unconfigured.getQueryCount();
      await vi.advanceTimersByTimeAsync(1_800_000);
      expect(unconfigured.getQueryCount()).toBe(queriesAfterBoot);
      expect(unconfiguredCoordinator.nextWakeAt()).toBeNull();
    } finally {
      await unconfiguredCoordinator.stop();
    }
  });
});
